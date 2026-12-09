CREATE FUNCTION public.qm_run_targets_pinned_claude_code(candidate public.runs) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'public', 'pg_temp'
    AS $$
      SELECT EXISTS (
        SELECT 1 FROM sessions s
        WHERE s.tenant_id=($1).tenant_id AND s.thread_ref=($1).session_id
          AND s.claude_code_chat IS TRUE AND s.surface='web' AND s.type='dm'
      )
    $$;

CREATE FUNCTION public.qm_claim_regular_runs(
    lease_until bigint, worker text, now bigint, lim integer, serving_ids uuid[],
    before_priority integer, before_created bigint, before_seq bigint, allow_pinned boolean
) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql
    SET search_path TO 'public', 'pg_temp'
    AS $$
      WITH picked AS (
        SELECT candidate.tenant_id, candidate.id FROM runs candidate
        WHERE candidate.status='pending' AND candidate.retry_after <= $3
          AND NOT qm_run_uses_claude_code(candidate.request)
          AND ($9 OR NOT qm_run_targets_pinned_claude_code(candidate))
          AND candidate.tenant_id = ANY($5)
          AND ($6 IS NULL OR (candidate.claim_priority, candidate.created_at, candidate.seq) < ($6, $7, $8))
          AND NOT EXISTS (SELECT 1 FROM qm_run_blockers(candidate, $3, false))
        ORDER BY candidate.claim_priority, candidate.created_at, candidate.seq
        FOR UPDATE SKIP LOCKED LIMIT $4
      )
      UPDATE runs SET status='running', lease_token=gen_random_uuid()::text, lease_expires_at=$1, worker_id=$2,
        attempts=attempts+1, started_at=COALESCE(started_at,$3)
      FROM picked WHERE runs.tenant_id=picked.tenant_id AND runs.id=picked.id RETURNING runs.tenant_id, runs.id
    $$;

REVOKE ALL ON FUNCTION public.qm_claim_regular_runs(bigint, text, bigint, integer, uuid[], integer, bigint, bigint, boolean) FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.qm_claim_regular_runs(
    lease_until bigint, worker text, now bigint, lim integer, serving_ids uuid[],
    before_priority integer DEFAULT NULL, before_created bigint DEFAULT NULL, before_seq bigint DEFAULT NULL
) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT * FROM qm_claim_regular_runs($1, $2, $3, $4, $5, $6, $7, $8, true) $$;

CREATE OR REPLACE FUNCTION public.claim_runs(lease_until bigint, worker text, now bigint, lim integer)
    RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
      SELECT * FROM qm_claim_regular_runs($1, $2, $3, $4, ARRAY(SELECT qm_serving_tenants()), NULL, NULL, NULL, false)
    $$;

CREATE OR REPLACE FUNCTION public.claim_waiting_runs(created_before bigint, now bigint)
    RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
      SELECT r.tenant_id, r.id FROM runs r
      WHERE r.status='pending' AND r.retry_after <= $2 AND r.claim_priority=0 AND r.created_at <= $1
        AND r.tenant_id IN (SELECT qm_serving_tenants())
        AND NOT qm_run_uses_claude_code(r.request) AND NOT qm_run_targets_pinned_claude_code(r)
        AND NOT EXISTS (SELECT 1 FROM qm_run_blockers(r, $2, false))
      LIMIT 1
    $$;

CREATE OR REPLACE FUNCTION public.claim_available_runs(now bigint)
    RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
      SELECT r.tenant_id, r.id FROM runs r
      WHERE r.status='pending' AND r.retry_after <= $1 AND r.tenant_id IN (SELECT qm_serving_tenants())
        AND NOT qm_run_uses_claude_code(r.request) AND NOT qm_run_targets_pinned_claude_code(r)
        AND NOT EXISTS (SELECT 1 FROM qm_run_blockers(r, $1, false))
      LIMIT 1
    $$;
