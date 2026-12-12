CREATE INDEX CONCURRENTLY IF NOT EXISTS sessions_pinned_claude_code
ON public.sessions (tenant_id, scope_id) WHERE type = 'dm' AND claude_code_chat IS TRUE;
