CREATE FUNCTION public.qm_run_declines_claude_code(request text)
    RETURNS boolean LANGUAGE sql IMMUTABLE
    AS $$
      SELECT CASE WHEN pg_input_is_valid($1, 'jsonb') THEN COALESCE($1::jsonb->>'model' IN ('claude-code','claude-code:auto')
        AND $1::jsonb#>>'{approval,approved}' = 'false', false) ELSE false END
    $$;

CREATE OR REPLACE FUNCTION public.qm_run_blockers(candidate public.runs, now bigint, behind_running boolean)
    RETURNS SETOF integer LANGUAGE sql STABLE
    AS $$
    SELECT 1 FROM public.runs sibling WHERE sibling.tenant_id=($1).tenant_id AND sibling.session_id=($1).session_id
      AND ((NOT $3 AND sibling.status='running') OR (sibling.status='pending' AND CASE
        WHEN public.qm_run_declines_claude_code(($1).request) THEN
          public.qm_run_declines_claude_code(sibling.request)
          AND (sibling.created_at, sibling.seq) < (($1).created_at, ($1).seq)
        WHEN public.qm_run_declines_claude_code(sibling.request) THEN sibling.retry_after <= $2
        ELSE (sibling.retry_after > $2 OR (CASE
          WHEN NOT public.qm_run_is_parked(sibling) AND NOT public.qm_run_is_parked($1)
            THEN (sibling.created_at, sibling.seq) < (($1).created_at, ($1).seq)
          ELSE ((SELECT rank FROM public.qm_run_order_rank(sibling)), sibling.created_at, sibling.seq)
             < ((SELECT rank FROM public.qm_run_order_rank($1)), ($1).created_at, ($1).seq)
        END))
      END))
    OFFSET 0
    $$;

CREATE OR REPLACE FUNCTION public.claim_waiting_runs(created_before bigint, now bigint, claude_tenant uuid) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$ WITH eligible AS NOT MATERIALIZED (
      SELECT candidate.* FROM runs candidate WHERE candidate.status='pending' AND candidate.retry_after <= $2
         AND NOT EXISTS (SELECT 1 FROM qm_run_blockers(candidate, $2, false))
         AND candidate.tenant_id IN (SELECT qm_serving_tenants())
         AND candidate.claim_priority=0 AND candidate.created_at <= $1
    )
    (SELECT candidate.tenant_id, candidate.id FROM eligible candidate
      WHERE NOT qm_run_uses_claude_code(candidate.request) LIMIT 1)
    UNION ALL
    (SELECT candidate.tenant_id, candidate.id FROM eligible candidate
      WHERE candidate.tenant_id=$3 AND qm_run_uses_claude_code(candidate.request)
        AND (SELECT qm_claude_code_slot_available($3, true)) LIMIT 1)
    LIMIT 1 $_$;


CREATE OR REPLACE FUNCTION public.claim_available_runs(now bigint, claude_tenant uuid) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
      WITH eligible AS NOT MATERIALIZED (
        SELECT candidate.* FROM runs candidate
        WHERE candidate.status='pending' AND candidate.retry_after <= $1
          AND candidate.tenant_id IN (SELECT qm_serving_tenants())
          AND NOT EXISTS (SELECT 1 FROM qm_run_blockers(candidate, $1, false))
      )
      (SELECT candidate.tenant_id, candidate.id FROM eligible candidate
        WHERE NOT qm_run_uses_claude_code(candidate.request) LIMIT 1)
      UNION ALL
      (SELECT candidate.tenant_id, candidate.id FROM eligible candidate
        WHERE candidate.tenant_id=$2 AND qm_run_uses_claude_code(candidate.request)
          AND (SELECT qm_claude_code_slot_available($2, true)) LIMIT 1)
      LIMIT 1
    $$;

CREATE OR REPLACE FUNCTION public.expire_unclaimed_claude_code_runs(created_before bigint, now bigint)
    RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
      WITH expired AS (
        SELECT pending.tenant_id, pending.id FROM runs pending
        WHERE pending.status='pending' AND qm_run_uses_claude_code(pending.request)
          AND pending.created_at <= $1 AND pending.tenant_id IN (SELECT qm_serving_tenants())
        ORDER BY pending.tenant_id, pending.claim_priority, pending.created_at, pending.seq
        FOR UPDATE SKIP LOCKED LIMIT 100
      ), settled AS (
        UPDATE runs SET status='done', finished_at=$2,
          result=jsonb_build_object('status','refused','refusalKind','claude_code_expired','reason','Claude Code was unavailable before this queued turn expired.')::text
        FROM expired WHERE runs.tenant_id=expired.tenant_id AND runs.id=expired.id
        RETURNING runs.tenant_id, runs.id,
          pg_notify('qm_run_available', to_json(encode(sha256(convert_to(runs.session_id, 'UTF8')), 'hex'))::text)
      )
      SELECT settled.tenant_id, settled.id FROM settled
    $$;
