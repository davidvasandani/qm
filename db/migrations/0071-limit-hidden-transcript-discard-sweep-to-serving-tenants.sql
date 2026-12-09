CREATE OR REPLACE FUNCTION public.claim_expired_ephemeral_sessions(cutoff bigint, lim integer, after_id text DEFAULT ''::text)
    RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
    AS $$
        SELECT sessions.tenant_id, sessions.id FROM sessions
        WHERE ephemeral = true AND sessions.id > $3
          AND CASE WHEN EXISTS (
            SELECT 1 FROM ephemeral_chat_discards d
            WHERE d.tenant_id = sessions.tenant_id AND d.thread_ref = sessions.thread_ref
          ) THEN sessions.tenant_id IN (SELECT qm_serving_tenants())
          ELSE COALESCE(last_activity, created_at) < $1 END
        ORDER BY sessions.id LIMIT $2
    $$;