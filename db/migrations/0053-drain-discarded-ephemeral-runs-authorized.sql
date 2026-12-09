CREATE FUNCTION public.reap_discarded_ephemeral_runs(lim integer)
    RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
    AS $$
        WITH requester AS (
            SELECT COALESCE(NULLIF(current_setting('role', true), 'none'), session_user::text) AS name
        ), expired_runs AS (
            SELECT r.tenant_id, r.id FROM ephemeral_chat_discards d
            JOIN runs r ON r.tenant_id = d.tenant_id AND r.session_id = d.thread_ref
            WHERE r.status IN ('done', 'failed') AND r.request::jsonb->>'ephemeral' = 'true'
              AND (SELECT has_table_privilege(name, 'public.runs', 'DELETE')
                       AND has_table_privilege(name, 'public.run_activity', 'DELETE') FROM requester)
            ORDER BY d.discarded_at, r.id LIMIT $1 FOR UPDATE OF r SKIP LOCKED
        ), removed_runs AS (
            DELETE FROM runs r USING expired_runs e
            WHERE r.tenant_id = e.tenant_id AND r.id = e.id
            RETURNING r.tenant_id, r.id
        ), removed_activity AS (
            DELETE FROM run_activity a USING removed_runs r
            WHERE a.tenant_id = r.tenant_id AND a.run_id = r.id
        )
        SELECT removed_runs.tenant_id, removed_runs.id FROM removed_runs
    $$;

REVOKE ALL ON FUNCTION public.reap_discarded_ephemeral_runs(integer) FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.claim_expired_ephemeral_sessions(cutoff bigint, lim integer, after_id text DEFAULT ''::text)
    RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
    AS $$
        WITH requester AS (
            SELECT COALESCE(NULLIF(current_setting('role', true), 'none'), session_user::text) AS name
        ), stale AS (
            SELECT d.tenant_id, d.thread_ref FROM ephemeral_chat_discards d
            WHERE $3 = ''
              AND d.discarded_at < LEAST($1, EXTRACT(EPOCH FROM statement_timestamp()) * 1000 - 86400000)
              AND (SELECT has_table_privilege(name, 'public.ephemeral_chat_discards', 'DELETE') FROM requester)
              AND NOT EXISTS (
                SELECT 1 FROM sessions s
                WHERE s.tenant_id = d.tenant_id AND s.thread_ref = d.thread_ref AND s.ephemeral = true
              )
              AND NOT EXISTS (
                SELECT 1 FROM runs r
                WHERE r.tenant_id = d.tenant_id AND r.session_id = d.thread_ref AND r.request::jsonb->>'ephemeral' = 'true'
              )
            ORDER BY d.discarded_at LIMIT $2 FOR UPDATE OF d SKIP LOCKED
        ), pruned AS (
            DELETE FROM ephemeral_chat_discards discarded USING stale
            WHERE discarded.tenant_id = stale.tenant_id AND discarded.thread_ref = stale.thread_ref
        )
        SELECT sessions.tenant_id, sessions.id FROM sessions
        WHERE ephemeral = true AND sessions.id > $3
          AND (COALESCE(last_activity, created_at) < $1 OR EXISTS (
            SELECT 1 FROM ephemeral_chat_discards d
            WHERE d.tenant_id = sessions.tenant_id AND d.thread_ref = sessions.thread_ref
          ))
        ORDER BY sessions.id LIMIT $2
    $$;
