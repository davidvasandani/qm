CREATE INDEX CONCURRENTLY IF NOT EXISTS run_signals_by_tenant_run
ON public.run_signals (tenant_id, run_id);
