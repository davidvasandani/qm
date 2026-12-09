INSERT INTO public.session_spend_dirty (tenant_id, day)
SELECT tenant_id, day FROM public.session_spend_days
WHERE NOT EXISTS (
  SELECT 1 FROM public.qm_schema_migrations
  WHERE id = 'migrations/0079-sync-scope-spend-on-rollup-writes'
)
ON CONFLICT DO NOTHING;
