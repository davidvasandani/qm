WITH needs_reconciliation AS MATERIALIZED (
  SELECT 1 WHERE NOT EXISTS (
    SELECT 1 FROM public.qm_schema_migrations
    WHERE id = 'migrations/0079-sync-scope-spend-on-rollup-writes'
  )
), expected AS (
  SELECT s.tenant_id, s.day, r.scope_id, COALESCE(sum(r.cost_usd), 0) AS cost_usd
  FROM needs_reconciliation CROSS JOIN public.session_spend_days s
  CROSS JOIN LATERAL jsonb_to_recordset(s.rows) AS r(scope_id text, cost_usd double precision)
  WHERE r.scope_id IS NOT NULL
  GROUP BY s.tenant_id, s.day, r.scope_id
), stored AS (
  SELECT p.tenant_id, p.day, p.scope_id, p.cost_usd
  FROM needs_reconciliation CROSS JOIN public.session_scope_spend_days p
)
INSERT INTO public.session_spend_dirty (tenant_id, day)
SELECT DISTINCT tenant_id, day
FROM expected FULL JOIN stored USING (tenant_id, day, scope_id)
WHERE expected.cost_usd IS DISTINCT FROM stored.cost_usd
ON CONFLICT DO NOTHING;
