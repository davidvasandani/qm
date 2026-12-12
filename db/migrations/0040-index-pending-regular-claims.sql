CREATE INDEX CONCURRENTLY IF NOT EXISTS runs_pending_regular_claim
ON public.runs (claim_priority, created_at, seq) WHERE status = 'pending' AND execution_class <> 'claude-code';
