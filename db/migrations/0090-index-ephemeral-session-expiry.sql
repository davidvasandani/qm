CREATE INDEX CONCURRENTLY IF NOT EXISTS sessions_ephemeral_expiry
ON public.sessions (COALESCE(last_activity, created_at), id)
WHERE ephemeral = true;
