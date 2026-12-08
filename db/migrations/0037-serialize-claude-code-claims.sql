CREATE FUNCTION public.qm_claude_code_slot_available(tenant uuid, request_model text) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'public', 'pg_temp'
    AS $$
      SELECT COALESCE(request_model,'') NOT IN ('claude-code','claude-code:auto')
        OR NOT EXISTS (
          SELECT 1 FROM runs active WHERE active.tenant_id=tenant AND active.status='running'
            AND active.request::jsonb->>'model' IN ('claude-code','claude-code:auto')
        )
    $$;

CREATE FUNCTION public.qm_try_claude_code_slot(claim_tenant uuid) RETURNS boolean
    LANGUAGE plpgsql VOLATILE
    SET search_path TO 'public', 'pg_temp'
    AS $$
    BEGIN
      IF NOT pg_try_advisory_xact_lock(hashtextextended('qm:claude-code-claim:' || claim_tenant::text, 0)) THEN
        RETURN false;
      END IF;
      RETURN qm_claude_code_slot_available(claim_tenant, 'claude-code');
    END
    $$;

CREATE OR REPLACE FUNCTION public.claim_runs(lease_until bigint, worker text, now bigint, lim integer) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$ WITH RECURSIVE queued_claude_tenants(tenant_id) AS (
         (SELECT pending.tenant_id FROM runs pending
          WHERE pending.status='pending' AND pending.request::jsonb->>'model' IN ('claude-code','claude-code:auto')
          ORDER BY pending.tenant_id LIMIT 1)
         UNION ALL
         SELECT next_tenant.tenant_id
         FROM queued_claude_tenants queued
         CROSS JOIN LATERAL (
           SELECT pending.tenant_id FROM runs pending
           WHERE pending.status='pending' AND pending.request::jsonb->>'model' IN ('claude-code','claude-code:auto')
             AND pending.tenant_id > queued.tenant_id
           ORDER BY pending.tenant_id LIMIT 1
         ) next_tenant
       ), eligible AS NOT MATERIALIZED (
         SELECT candidate.* FROM runs candidate WHERE candidate.status='pending' AND candidate.retry_after <= $3
  AND NOT EXISTS (
    SELECT 1 FROM runs sibling WHERE sibling.tenant_id=candidate.tenant_id AND sibling.session_id=candidate.session_id
      AND (sibling.status='running' OR (sibling.status='pending'
        AND (sibling.retry_after > $3 OR (CASE
    WHEN (sibling.claim_priority > 0 AND sibling.last_stop::jsonb->>'kind' = 'parked') IS NOT TRUE AND (candidate.claim_priority > 0 AND candidate.last_stop::jsonb->>'kind' = 'parked') IS NOT TRUE
      THEN (sibling.created_at, sibling.seq) < (candidate.created_at, candidate.seq)
    ELSE ((CASE WHEN sibling.claim_priority <> 0 THEN 1
    WHEN EXISTS (
      SELECT 1 FROM runs ahead WHERE ahead.tenant_id=sibling.tenant_id AND ahead.session_id=sibling.session_id AND ahead.status='pending'
        AND ahead.claim_priority > 0 AND (ahead.claim_priority > 0 AND ahead.last_stop::jsonb->>'kind' = 'parked') IS NOT TRUE
        AND (ahead.created_at, ahead.seq) < (sibling.created_at, sibling.seq)
    ) THEN 1 ELSE 0 END), sibling.created_at, sibling.seq) < ((CASE WHEN candidate.claim_priority <> 0 THEN 1
    WHEN EXISTS (
      SELECT 1 FROM runs ahead WHERE ahead.tenant_id=candidate.tenant_id AND ahead.session_id=candidate.session_id AND ahead.status='pending'
        AND ahead.claim_priority > 0 AND (ahead.claim_priority > 0 AND ahead.last_stop::jsonb->>'kind' = 'parked') IS NOT TRUE
        AND (ahead.created_at, ahead.seq) < (candidate.created_at, candidate.seq)
    ) THEN 1 ELSE 0 END), candidate.created_at, candidate.seq) END))))
    OFFSET 0
  ) AND candidate.tenant_id IN (SELECT qm_serving_tenants())
       ), occupied_claude AS MATERIALIZED (
         SELECT active.tenant_id FROM runs active WHERE active.status='running'
           AND active.request::jsonb->>'model' IN ('claude-code','claude-code:auto')
       ), available_tenants AS MATERIALIZED (
         SELECT queued.tenant_id FROM queued_claude_tenants queued
         WHERE queued.tenant_id IN (SELECT qm_serving_tenants())
           AND queued.tenant_id NOT IN (SELECT occupied.tenant_id FROM occupied_claude occupied)
       ), waiting_claude AS MATERIALIZED (
         SELECT head.tenant_id, head.id
         FROM available_tenants tenants
         CROSS JOIN LATERAL (
           SELECT waiting.tenant_id, waiting.id FROM eligible waiting
           WHERE waiting.tenant_id=tenants.tenant_id
             AND waiting.request::jsonb->>'model' IN ('claude-code','claude-code:auto')
           ORDER BY waiting.claim_priority, waiting.created_at, waiting.seq LIMIT 1
         ) head
       ), candidates AS MATERIALIZED (
         SELECT candidate.tenant_id, candidate.id, candidate.request::jsonb->>'model' AS model
         FROM runs candidate WHERE candidate.status='pending' AND candidate.retry_after <= $3
  AND NOT EXISTS (
    SELECT 1 FROM runs sibling WHERE sibling.tenant_id=candidate.tenant_id AND sibling.session_id=candidate.session_id
      AND (sibling.status='running' OR (sibling.status='pending'
        AND (sibling.retry_after > $3 OR (CASE
    WHEN (sibling.claim_priority > 0 AND sibling.last_stop::jsonb->>'kind' = 'parked') IS NOT TRUE AND (candidate.claim_priority > 0 AND candidate.last_stop::jsonb->>'kind' = 'parked') IS NOT TRUE
      THEN (sibling.created_at, sibling.seq) < (candidate.created_at, candidate.seq)
    ELSE ((CASE WHEN sibling.claim_priority <> 0 THEN 1
    WHEN EXISTS (
      SELECT 1 FROM runs ahead WHERE ahead.tenant_id=sibling.tenant_id AND ahead.session_id=sibling.session_id AND ahead.status='pending'
        AND ahead.claim_priority > 0 AND (ahead.claim_priority > 0 AND ahead.last_stop::jsonb->>'kind' = 'parked') IS NOT TRUE
        AND (ahead.created_at, ahead.seq) < (sibling.created_at, sibling.seq)
    ) THEN 1 ELSE 0 END), sibling.created_at, sibling.seq) < ((CASE WHEN candidate.claim_priority <> 0 THEN 1
    WHEN EXISTS (
      SELECT 1 FROM runs ahead WHERE ahead.tenant_id=candidate.tenant_id AND ahead.session_id=candidate.session_id AND ahead.status='pending'
        AND ahead.claim_priority > 0 AND (ahead.claim_priority > 0 AND ahead.last_stop::jsonb->>'kind' = 'parked') IS NOT TRUE
        AND (ahead.created_at, ahead.seq) < (candidate.created_at, candidate.seq)
    ) THEN 1 ELSE 0 END), candidate.created_at, candidate.seq) END))))
    OFFSET 0
  ) AND candidate.tenant_id IN (SELECT qm_serving_tenants())
           AND CASE WHEN NOT EXISTS (SELECT 1 FROM queued_claude_tenants) THEN true
             ELSE COALESCE(candidate.request::jsonb->>'model','') NOT IN ('claude-code','claude-code:auto')
               OR (candidate.tenant_id,candidate.id) IN (SELECT waiting.tenant_id, waiting.id FROM waiting_claude waiting)
           END
         ORDER BY candidate.claim_priority, candidate.created_at, candidate.seq
         FOR UPDATE SKIP LOCKED LIMIT $4
       ), picked AS (
         SELECT c.tenant_id, c.id FROM candidates c
         WHERE CASE WHEN c.model IN ('claude-code','claude-code:auto')
           THEN qm_try_claude_code_slot(c.tenant_id) ELSE true END
       )
       UPDATE runs SET status='running', lease_token=gen_random_uuid()::text, lease_expires_at=$1, worker_id=$2,
         attempts=attempts+1, started_at=COALESCE(started_at,$3)
       FROM picked WHERE runs.tenant_id = picked.tenant_id AND runs.id = picked.id RETURNING runs.tenant_id, runs.id $_$;

CREATE OR REPLACE FUNCTION public.claim_waiting_runs(created_before bigint, now bigint) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$ SELECT candidate.tenant_id, candidate.id FROM runs candidate WHERE candidate.status='pending' AND candidate.retry_after <= $2
  AND NOT EXISTS (
    SELECT 1 FROM runs sibling WHERE sibling.tenant_id=candidate.tenant_id AND sibling.session_id=candidate.session_id
      AND (sibling.status='running' OR (sibling.status='pending'
        AND (sibling.retry_after > $2 OR (CASE
    WHEN (sibling.claim_priority > 0 AND sibling.last_stop::jsonb->>'kind' = 'parked') IS NOT TRUE AND (candidate.claim_priority > 0 AND candidate.last_stop::jsonb->>'kind' = 'parked') IS NOT TRUE
      THEN (sibling.created_at, sibling.seq) < (candidate.created_at, candidate.seq)
    ELSE ((CASE WHEN sibling.claim_priority <> 0 THEN 1
    WHEN EXISTS (
      SELECT 1 FROM runs ahead WHERE ahead.tenant_id=sibling.tenant_id AND ahead.session_id=sibling.session_id AND ahead.status='pending'
        AND ahead.claim_priority > 0 AND (ahead.claim_priority > 0 AND ahead.last_stop::jsonb->>'kind' = 'parked') IS NOT TRUE
        AND (ahead.created_at, ahead.seq) < (sibling.created_at, sibling.seq)
    ) THEN 1 ELSE 0 END), sibling.created_at, sibling.seq) < ((CASE WHEN candidate.claim_priority <> 0 THEN 1
    WHEN EXISTS (
      SELECT 1 FROM runs ahead WHERE ahead.tenant_id=candidate.tenant_id AND ahead.session_id=candidate.session_id AND ahead.status='pending'
        AND ahead.claim_priority > 0 AND (ahead.claim_priority > 0 AND ahead.last_stop::jsonb->>'kind' = 'parked') IS NOT TRUE
        AND (ahead.created_at, ahead.seq) < (candidate.created_at, candidate.seq)
    ) THEN 1 ELSE 0 END), candidate.created_at, candidate.seq) END))))
    OFFSET 0
  ) AND candidate.tenant_id IN (SELECT qm_serving_tenants())
         AND candidate.claim_priority=0 AND candidate.created_at <= $1
         AND qm_claude_code_slot_available(candidate.tenant_id, candidate.request::jsonb->>'model')
         LIMIT 1 $_$;
