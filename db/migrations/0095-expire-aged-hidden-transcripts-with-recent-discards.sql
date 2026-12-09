CREATE OR REPLACE FUNCTION public.claim_expired_ephemeral_sessions(cutoff bigint, lim integer, after_id text DEFAULT ''::text)
RETURNS TABLE(tenant_id uuid, id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp'
AS $$
  WITH serving AS MATERIALIZED (SELECT qm_serving_tenants() AS tenant_id),
  aged AS (
    SELECT s.tenant_id, s.id
    FROM sessions s
    WHERE s.ephemeral = true AND s.id > $3 AND COALESCE(s.last_activity, s.created_at) < $1
      AND (
        s.last_activity IS DISTINCT FROM 0 OR (s.created_at > 0 AND s.created_at < $1)
        OR (s.created_at = 0 AND NOT EXISTS (
          SELECT 1 FROM ephemeral_chat_discards d WHERE d.tenant_id = s.tenant_id AND d.thread_ref = s.thread_ref
        ))
      )
    ORDER BY s.id LIMIT $2
  ), discarded AS (
    SELECT s.tenant_id, s.id
    FROM ephemeral_chat_discards d
    JOIN sessions s ON s.tenant_id = d.tenant_id AND s.thread_ref = d.thread_ref
    WHERE s.ephemeral = true AND s.id > $3
      AND (COALESCE(NULLIF(s.last_activity, 0), s.created_at) >= $1 OR (s.last_activity = 0 AND s.created_at = 0))
      AND (d.discarded_at < $1 OR d.tenant_id IN (SELECT tenant_id FROM serving))
    ORDER BY s.id LIMIT $2
  )
  SELECT * FROM aged
  UNION ALL
  SELECT * FROM discarded
  ORDER BY id LIMIT $2
$$;
