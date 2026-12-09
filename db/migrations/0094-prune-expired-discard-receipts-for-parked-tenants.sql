CREATE OR REPLACE FUNCTION public.claim_ephemeral_discard_prune_candidates(cutoff bigint, lim integer)
    RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
    AS $$
        SELECT d.tenant_id, d.thread_ref FROM ephemeral_chat_discards d
        WHERE d.discarded_at < $1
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
