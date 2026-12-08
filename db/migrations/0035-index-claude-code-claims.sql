CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS runs_single_claude_code_claim ON public.runs (tenant_id)
WHERE status = 'running' AND request::jsonb->>'model' IN ('claude-code','claude-code:auto');
