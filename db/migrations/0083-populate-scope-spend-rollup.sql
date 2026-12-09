SET LOCAL lock_timeout = '5s';

DO $$
DECLARE
  preview_rollup boolean;
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.qm_schema_migrations
    WHERE id IN (
      'migrations/0079-sync-scope-spend-on-rollup-writes',
      'migrations/0083-refresh-completed-scope-spend-after-trigger',
      'migrations/0083-reconcile-scope-spend-rollup-gap'
    )
  ) THEN
    RETURN;
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.qm_schema_migrations
    WHERE id = 'migrations/0078-index-completed-spend-by-scope'
  ) INTO preview_rollup;

  IF NOT preview_rollup THEN
    LOCK TABLE public.session_spend_days IN SHARE ROW EXCLUSIVE MODE;
  END IF;

  WITH expected AS MATERIALIZED (
    SELECT s.tenant_id, s.day, r.scope_id, COALESCE(sum(r.cost_usd), 0) AS cost_usd
    FROM public.session_spend_days s
    CROSS JOIN LATERAL jsonb_to_recordset(s.rows) AS r(scope_id text, cost_usd double precision)
    WHERE r.scope_id IS NOT NULL
    GROUP BY s.tenant_id, s.day, r.scope_id
  ), populated AS (
    INSERT INTO public.session_scope_spend_days (tenant_id, day, scope_id, cost_usd)
    SELECT tenant_id, day, scope_id, cost_usd FROM expected WHERE NOT preview_rollup
    ON CONFLICT (tenant_id, scope_id, day) DO UPDATE SET cost_usd = EXCLUDED.cost_usd
  ), stored AS (
    SELECT p.tenant_id, p.day, p.scope_id, p.cost_usd
    FROM public.session_scope_spend_days p WHERE preview_rollup
  )
  INSERT INTO public.session_spend_dirty (tenant_id, day)
  SELECT DISTINCT tenant_id, day
  FROM (SELECT * FROM expected WHERE preview_rollup) stale
  FULL JOIN stored USING (tenant_id, day, scope_id)
  WHERE stale.cost_usd IS DISTINCT FROM stored.cost_usd
  ON CONFLICT DO NOTHING;
END
$$;
