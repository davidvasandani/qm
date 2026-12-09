CREATE PROCEDURE public.qm_backfill_scope_spend()
LANGUAGE plpgsql AS $$
DECLARE
  preview_rollup boolean;
  last_tenant uuid := '00000000-0000-0000-0000-000000000000';
  last_day bigint := '-9223372036854775808';
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.qm_schema_migrations
    WHERE id IN (
      'migrations/0079-sync-scope-spend-on-rollup-writes',
      'migrations/0083-refresh-completed-scope-spend-after-trigger',
      'migrations/0083-reconcile-scope-spend-rollup-gap',
      'migrations/0083-populate-scope-spend-rollup'
    )
  ) THEN
    RETURN;
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.qm_schema_migrations
    WHERE id = 'migrations/0078-index-completed-spend-by-scope'
  ) INTO preview_rollup;

  LOOP
    PERFORM pg_catalog.set_config('lock_timeout', '5s', true);
    WITH source_keys AS (
      SELECT s.tenant_id, s.day FROM public.session_spend_days s
      WHERE (s.tenant_id, s.day) > (last_tenant, last_day)
      ORDER BY s.tenant_id, s.day LIMIT 100
    ), preview_keys AS (
      SELECT DISTINCT p.tenant_id, p.day FROM public.session_scope_spend_days p
      WHERE preview_rollup AND (p.tenant_id, p.day) > (last_tenant, last_day)
      ORDER BY p.tenant_id, p.day LIMIT 100
    ), batch AS MATERIALIZED (
      SELECT * FROM source_keys
      UNION
      SELECT * FROM preview_keys
      ORDER BY tenant_id, day LIMIT 100
    ), locked_days AS MATERIALIZED (
      SELECT s.tenant_id, s.day, s.rows
      FROM batch b JOIN public.session_spend_days s USING (tenant_id, day)
      ORDER BY s.tenant_id, s.day FOR UPDATE OF s
    ), expected AS MATERIALIZED (
      SELECT s.tenant_id, s.day, r.scope_id, COALESCE(sum(r.cost_usd), 0) AS cost_usd
      FROM locked_days s
      CROSS JOIN LATERAL jsonb_to_recordset(s.rows) AS r(scope_id text, cost_usd double precision)
      WHERE r.scope_id IS NOT NULL
      GROUP BY s.tenant_id, s.day, r.scope_id
    ), populated AS (
      INSERT INTO public.session_scope_spend_days (tenant_id, day, scope_id, cost_usd)
      SELECT tenant_id, day, scope_id, cost_usd FROM expected WHERE NOT preview_rollup
      ON CONFLICT DO NOTHING
    ), stored AS (
      SELECT p.tenant_id, p.day, p.scope_id, p.cost_usd
      FROM batch b JOIN public.session_scope_spend_days p USING (tenant_id, day)
      WHERE preview_rollup
    ), dirtied AS (
      INSERT INTO public.session_spend_dirty (tenant_id, day)
      SELECT DISTINCT tenant_id, day
      FROM (SELECT * FROM expected WHERE preview_rollup) stale
      FULL JOIN stored USING (tenant_id, day, scope_id)
      WHERE stale.cost_usd IS DISTINCT FROM stored.cost_usd
      ON CONFLICT DO NOTHING
    )
    SELECT tenant_id, day INTO last_tenant, last_day FROM batch ORDER BY tenant_id DESC, day DESC LIMIT 1;
    EXIT WHEN NOT FOUND;
    COMMIT;
  END LOOP;
END
$$;

REVOKE ALL ON PROCEDURE public.qm_backfill_scope_spend() FROM PUBLIC;
