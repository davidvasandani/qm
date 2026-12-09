CREATE TABLE public.ephemeral_chat_discards (
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    thread_ref text NOT NULL,
    discarded_at bigint NOT NULL,
    PRIMARY KEY (tenant_id, thread_ref)
);

ALTER TABLE public.ephemeral_chat_discards ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.ephemeral_chat_discards
    USING (tenant_id = public.qm_bound_tenant())
    WITH CHECK (tenant_id = public.qm_bound_tenant());

CREATE INDEX ephemeral_chat_discards_by_age ON public.ephemeral_chat_discards (discarded_at);

CREATE OR REPLACE FUNCTION public.claim_expired_ephemeral_sessions(cutoff bigint, lim integer, after_id text DEFAULT ''::text)
    RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
    AS $$
        WITH pruned AS (
            DELETE FROM ephemeral_chat_discards discarded
            WHERE $3 = ''
              AND discarded.discarded_at < LEAST($1, EXTRACT(EPOCH FROM statement_timestamp()) * 1000 - 86400000)
              AND (SELECT has_table_privilege(
                COALESCE(NULLIF(current_setting('role', true), 'none'), session_user::text),
                'public.ephemeral_chat_discards',
                'DELETE'
              ))
        )
        SELECT sessions.tenant_id, sessions.id FROM sessions
        WHERE ephemeral = true AND COALESCE(last_activity, created_at) < $1 AND sessions.id > $3
        ORDER BY sessions.id LIMIT $2
    $$;
