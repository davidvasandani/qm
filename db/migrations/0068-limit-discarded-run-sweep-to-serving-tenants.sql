CREATE OR REPLACE FUNCTION public.claim_discarded_ephemeral_run_candidates(lim integer)
    RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
      SELECT r.tenant_id, r.id FROM ephemeral_chat_discards d
      JOIN runs r ON r.tenant_id = d.tenant_id AND r.session_id = d.thread_ref
      WHERE (SELECT has_table_privilege(
        COALESCE(NULLIF(current_setting('role', true), 'none'), session_user::text), 'public.runs', 'SELECT'
      )) AND r.status IN ('pending', 'done', 'failed') AND r.request::jsonb->>'ephemeral' = 'true'
        AND r.tenant_id IN (SELECT qm_serving_tenants())
      ORDER BY d.discarded_at, r.id LIMIT $1
    $$;
