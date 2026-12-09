CREATE OR REPLACE FUNCTION public.claim_expired_ephemeral_sessions(cutoff bigint, lim integer, after_id text DEFAULT ''::text)
    RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
    AS $$
        WITH stale AS (
            SELECT tenant_id, thread_ref FROM ephemeral_chat_discards
            WHERE $3 = ''
              AND discarded_at < LEAST($1, EXTRACT(EPOCH FROM statement_timestamp()) * 1000 - 86400000)
              AND (SELECT has_table_privilege(
                COALESCE(NULLIF(current_setting('role', true), 'none'), session_user::text),
                'public.ephemeral_chat_discards',
                'DELETE'
              ))
            ORDER BY discarded_at LIMIT $2 FOR UPDATE SKIP LOCKED
        ), pruned AS (
            DELETE FROM ephemeral_chat_discards discarded USING stale
            WHERE discarded.tenant_id = stale.tenant_id AND discarded.thread_ref = stale.thread_ref
        )
        SELECT sessions.tenant_id, sessions.id FROM sessions
        WHERE ephemeral = true AND COALESCE(last_activity, created_at) < $1 AND sessions.id > $3
        ORDER BY sessions.id LIMIT $2
    $$;
