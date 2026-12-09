CREATE OR REPLACE FUNCTION public.claim_expired_ephemeral_sessions(cutoff bigint, lim integer, after_id text DEFAULT ''::text)
    RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
    AS $$
        SELECT sessions.tenant_id, sessions.id FROM sessions
        WHERE ephemeral = true AND sessions.id > $3
          AND (COALESCE(last_activity, created_at) < $1 OR EXISTS (
            SELECT 1 FROM ephemeral_chat_discards d
            WHERE d.tenant_id = sessions.tenant_id AND d.thread_ref = sessions.thread_ref
          ))
        ORDER BY sessions.id LIMIT $2
    $$;


CREATE FUNCTION public.claim_ephemeral_discard_prune_candidates(cutoff bigint, lim integer)
    RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
    AS $$
        SELECT d.tenant_id, d.thread_ref FROM ephemeral_chat_discards d
        WHERE d.discarded_at < $1
          AND d.tenant_id IN (SELECT qm_serving_tenants())
          AND (SELECT has_table_privilege(
            COALESCE(NULLIF(current_setting('role', true), 'none'), session_user::text),
            'public.ephemeral_chat_discards', 'SELECT'
          ))
          AND NOT EXISTS (
            SELECT 1 FROM sessions s WHERE s.tenant_id = d.tenant_id AND s.thread_ref = d.thread_ref AND s.ephemeral
          )
          AND NOT EXISTS (
            SELECT 1 FROM runs r WHERE r.tenant_id = d.tenant_id AND r.session_id = d.thread_ref
              AND r.request::jsonb->>'ephemeral' = 'true'
          )
        ORDER BY d.discarded_at, d.thread_ref LIMIT $2
    $$;
