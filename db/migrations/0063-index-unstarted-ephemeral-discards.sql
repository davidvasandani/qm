CREATE INDEX CONCURRENTLY IF NOT EXISTS ephemeral_chat_discards_by_unstarted_owner
ON public.ephemeral_chat_discards (tenant_id, unstarted_owner) WHERE unstarted_owner IS NOT NULL;
