ALTER FUNCTION public.expire_unclaimed_claude_code_runs(bigint, bigint) SECURITY INVOKER;
REVOKE ALL ON FUNCTION public.expire_unclaimed_claude_code_runs(bigint, bigint) FROM PUBLIC;

CREATE FUNCTION public.claim_claude_code_expiry_candidates(created_before bigint)
    RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
      SELECT r.tenant_id, r.id FROM runs r
      WHERE (SELECT has_table_privilege(
        COALESCE(NULLIF(current_setting('role', true), 'none'), session_user::text), 'public.runs', 'SELECT'
      )) AND r.status = 'pending' AND qm_run_uses_claude_code(r.request) AND r.created_at <= $1
        AND r.tenant_id IN (SELECT qm_serving_tenants())
      ORDER BY r.tenant_id, r.claim_priority, r.created_at, r.seq LIMIT 100
    $$;

ALTER FUNCTION public.reap_discarded_ephemeral_runs(integer) SECURITY INVOKER;
REVOKE ALL ON FUNCTION public.reap_discarded_ephemeral_runs(integer) FROM PUBLIC;

CREATE FUNCTION public.claim_discarded_ephemeral_run_candidates(lim integer)
    RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
      SELECT r.tenant_id, r.id FROM ephemeral_chat_discards d
      JOIN runs r ON r.tenant_id = d.tenant_id AND r.session_id = d.thread_ref
      WHERE (SELECT has_table_privilege(
        COALESCE(NULLIF(current_setting('role', true), 'none'), session_user::text), 'public.runs', 'SELECT'
      )) AND r.status IN ('done', 'failed') AND r.request::jsonb->>'ephemeral' = 'true'
      ORDER BY d.discarded_at, r.id LIMIT $1
    $$;
