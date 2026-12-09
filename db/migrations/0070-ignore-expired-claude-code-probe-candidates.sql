CREATE FUNCTION public.claim_waiting_runs(created_before bigint, now bigint, claude_tenant uuid, claude_created_after bigint) RETURNS TABLE(tenant_id uuid, id text)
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
        AND ($4 IS NULL OR candidate.created_at > $4)
        AND (SELECT qm_claude_code_slot_available($3, true)) LIMIT 1)
    LIMIT 1 $_$;


CREATE FUNCTION public.claim_available_runs(now bigint, claude_tenant uuid, claude_created_after bigint) RETURNS TABLE(tenant_id uuid, id text)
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
          AND ($3 IS NULL OR candidate.created_at > $3)
          AND (SELECT qm_claude_code_slot_available($2, true)) LIMIT 1)
      LIMIT 1
    $$;

CREATE OR REPLACE FUNCTION public.claim_waiting_runs(created_before bigint, now bigint, claude_tenant uuid)
    RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql
    SET search_path TO 'public', 'pg_temp'
    AS $$
      SELECT * FROM public.claim_waiting_runs($1, $2, $3, NULL::bigint)
    $$;

CREATE OR REPLACE FUNCTION public.claim_available_runs(now bigint, claude_tenant uuid)
    RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql
    SET search_path TO 'public', 'pg_temp'
    AS $$
      SELECT * FROM public.claim_available_runs($1, $2, NULL::bigint)
    $$;
