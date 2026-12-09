CREATE INDEX CONCURRENTLY IF NOT EXISTS run_signals_by_web_send_key
ON public.run_signals (tenant_id, (payload#>>'{request,idempotencyKey}'))
WHERE kind = 'steer' AND dedupe_key IS NOT NULL;
