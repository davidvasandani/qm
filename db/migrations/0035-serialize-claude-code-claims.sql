CREATE UNIQUE INDEX runs_single_claude_code_claim ON public.runs ((1))
WHERE status = 'running' AND request::jsonb->>'model' IN ('claude-code','claude-code:auto');

CREATE OR REPLACE FUNCTION public.claim_runs(lease_until bigint, worker text, now bigint, lim integer) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$ WITH picked AS (
         SELECT candidate.tenant_id, candidate.id FROM runs candidate WHERE candidate.status='pending' AND candidate.retry_after <= $3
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
         AND (
           COALESCE(candidate.request::jsonb->>'model','') NOT IN ('claude-code','claude-code:auto')
           OR (
             NOT EXISTS (
               SELECT 1 FROM runs active WHERE active.status='running'
                 AND active.request::jsonb->>'model' IN ('claude-code','claude-code:auto')
             )
             AND (candidate.tenant_id,candidate.id) = (
               SELECT waiting.tenant_id, waiting.id FROM runs waiting
               WHERE waiting.status='pending' AND waiting.retry_after <= $3
                 AND waiting.request::jsonb->>'model' IN ('claude-code','claude-code:auto')
                 AND waiting.tenant_id IN (SELECT qm_serving_tenants())
               ORDER BY waiting.claim_priority, waiting.created_at, waiting.seq LIMIT 1
             )
           )
         )
         ORDER BY candidate.claim_priority ASC, candidate.created_at ASC, candidate.seq ASC FOR UPDATE SKIP LOCKED LIMIT $4
       )
       UPDATE runs SET status='running', lease_token=gen_random_uuid()::text, lease_expires_at=$1, worker_id=$2,
         attempts=attempts+1, started_at=COALESCE(started_at,$3)
       FROM picked WHERE runs.tenant_id = picked.tenant_id AND runs.id = picked.id RETURNING runs.tenant_id, runs.id $_$;
