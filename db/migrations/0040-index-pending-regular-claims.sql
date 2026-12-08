CREATE INDEX CONCURRENTLY IF NOT EXISTS runs_pending_regular_claim
ON public.runs (claim_priority, created_at, seq) WHERE status = 'pending' AND NOT qm_run_uses_claude_code(request);
