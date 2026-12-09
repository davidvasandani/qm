CREATE FUNCTION public.claim_discarded_ephemeral_run_candidates(cutoff bigint, now_ms bigint, lim integer)
RETURNS TABLE(tenant_id uuid, id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$
  SELECT r.tenant_id, r.id
  FROM ephemeral_chat_discards d
  JOIN runs r ON r.tenant_id = d.tenant_id AND r.session_id = d.thread_ref
  WHERE (SELECT has_table_privilege(
    COALESCE(NULLIF(current_setting('role', true), 'none'), session_user::text), 'public.runs', 'SELECT'
  ))
    AND r.request::jsonb->>'ephemeral' = 'true'
    AND (
      (r.status IN ('pending', 'done', 'failed')
        AND (d.discarded_at < $1 OR d.tenant_id IN (SELECT qm_serving_tenants())))
      OR (d.discarded_at < $1 AND r.status = 'running' AND r.lease_expires_at <= $2)
    )
  ORDER BY d.discarded_at, r.id
  LIMIT $3
$$;
