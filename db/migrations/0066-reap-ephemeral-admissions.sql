CREATE FUNCTION public.claim_expired_ephemeral_admissions(cutoff bigint, lim integer)
RETURNS TABLE(tenant_id uuid, id text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
  SELECT a.tenant_id, a.thread_ref FROM ephemeral_chat_admissions a
  WHERE a.expires_at <= $1 AND a.tenant_id IN (SELECT qm_serving_tenants())
    AND (SELECT has_table_privilege(
      COALESCE(NULLIF(current_setting('role', true), 'none'), session_user::text),
      'public.ephemeral_chat_admissions', 'SELECT'
    ))
  ORDER BY a.expires_at, a.tenant_id, a.thread_ref LIMIT $2
$$;
