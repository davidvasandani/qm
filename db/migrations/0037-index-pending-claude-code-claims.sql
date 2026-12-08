CREATE INDEX CONCURRENTLY IF NOT EXISTS runs_pending_claude_code_claim ON public.runs (tenant_id, claim_priority, created_at, seq)
WHERE status = 'pending' AND qm_run_uses_claude_code(request);
