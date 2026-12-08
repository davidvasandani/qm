CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS runs_single_claude_code_claim ON public.runs (tenant_id)
WHERE status = 'running' AND qm_run_uses_claude_code(request);
