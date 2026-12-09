CREATE INDEX CONCURRENTLY IF NOT EXISTS runs_original_send_key
ON public.runs (tenant_id, regexp_replace(idempotency_key, ':project-[0-9]+$', ''))
WHERE idempotency_key IS NOT NULL;
