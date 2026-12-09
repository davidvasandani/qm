CREATE INDEX CONCURRENTLY IF NOT EXISTS runs_stored_browser_send_key
ON public.runs (tenant_id, COALESCE(request::jsonb->>'idempotencyKey', idempotency_key))
WHERE COALESCE(request::jsonb->>'idempotencyKey', idempotency_key) IS NOT NULL;
