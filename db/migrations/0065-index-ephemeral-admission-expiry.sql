CREATE INDEX CONCURRENTLY IF NOT EXISTS ephemeral_chat_admissions_by_expiry
ON public.ephemeral_chat_admissions (expires_at, tenant_id, thread_ref);
