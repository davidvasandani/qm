CREATE FUNCTION public.qm_claude_code_slot_available(tenant uuid, uses_claude_code boolean) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'public', 'pg_temp'
    AS $$
      SELECT NOT uses_claude_code
        OR NOT EXISTS (
          SELECT 1 FROM runs active WHERE active.tenant_id=tenant AND active.status='running'
            AND qm_run_uses_claude_code(active.request)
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
      RETURN qm_claude_code_slot_available(claim_tenant, true);
    END
    $$;

CREATE FUNCTION public.qm_run_is_parked(candidate public.runs) RETURNS boolean
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$
      SELECT (($1).claim_priority > 0 AND ($1).last_stop::jsonb->>'kind' = 'parked') IS TRUE
    $$;

CREATE FUNCTION public.qm_run_order_rank(candidate public.runs) RETURNS TABLE(rank integer)
    LANGUAGE sql STABLE
    AS $$
      SELECT CASE WHEN ($1).claim_priority <> 0 THEN 1
        WHEN EXISTS (
          SELECT 1 FROM public.runs ahead
          WHERE ahead.tenant_id=($1).tenant_id AND ahead.session_id=($1).session_id AND ahead.status='pending'
            AND ahead.claim_priority > 0 AND NOT public.qm_run_is_parked(ahead)
            AND (ahead.created_at, ahead.seq) < (($1).created_at, ($1).seq)
        ) THEN 1 ELSE 0 END
    $$;

CREATE FUNCTION public.qm_run_blockers(candidate public.runs, now bigint, behind_running boolean)
    RETURNS SETOF integer LANGUAGE sql STABLE
    AS $$
    SELECT 1 FROM public.runs sibling WHERE sibling.tenant_id=($1).tenant_id AND sibling.session_id=($1).session_id
      AND ((NOT $3 AND sibling.status='running') OR (sibling.status='pending'
        AND (sibling.retry_after > $2 OR (CASE
    WHEN NOT public.qm_run_is_parked(sibling) AND NOT public.qm_run_is_parked($1)
      THEN (sibling.created_at, sibling.seq) < (($1).created_at, ($1).seq)
    ELSE ((SELECT rank FROM public.qm_run_order_rank(sibling)), sibling.created_at, sibling.seq)
       < ((SELECT rank FROM public.qm_run_order_rank($1)), ($1).created_at, ($1).seq) END))))
    OFFSET 0
    $$;

CREATE FUNCTION public.qm_claim_regular_runs(
    lease_until bigint, worker text, now bigint, lim integer, serving_ids uuid[],
    before_priority integer DEFAULT NULL, before_created bigint DEFAULT NULL, before_seq bigint DEFAULT NULL
) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql
    SET search_path TO 'public', 'pg_temp'
    AS $$
      WITH picked AS (
        SELECT candidate.tenant_id, candidate.id FROM runs candidate
        WHERE candidate.status='pending' AND candidate.retry_after <= $3
          AND NOT qm_run_uses_claude_code(candidate.request)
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

REVOKE ALL ON FUNCTION public.qm_claim_regular_runs(bigint, text, bigint, integer, uuid[], integer, bigint, bigint) FROM PUBLIC;

CREATE FUNCTION public.claim_runs(lease_until bigint, worker text, now bigint, lim integer, claude_tenant uuid) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
    DECLARE
      cli record;
      claimed integer;
      remaining integer := $4;
      serving_ids uuid[];
    BEGIN
      IF remaining <= 0 THEN RETURN; END IF;
      serving_ids := ARRAY(SELECT qm_serving_tenants());
      FOR cli IN
        SELECT pending.tenant_id, pending.id, pending.claim_priority, pending.created_at, pending.seq
        FROM runs pending
        WHERE pending.tenant_id=$5 AND $5=ANY(serving_ids)
          AND pending.status='pending' AND qm_run_uses_claude_code(pending.request)
          AND pending.retry_after <= $3 AND NOT EXISTS (SELECT 1 FROM qm_run_blockers(pending, $3, false))
          AND qm_claude_code_slot_available($5, true)
        ORDER BY pending.claim_priority, pending.created_at, pending.seq LIMIT 1
      LOOP
        RETURN QUERY SELECT * FROM qm_claim_regular_runs(
          $1, $2, $3, remaining, serving_ids, cli.claim_priority, cli.created_at, cli.seq
        );
        GET DIAGNOSTICS claimed = ROW_COUNT;
        remaining := remaining - claimed;
        IF remaining <= 0 THEN RETURN; END IF;

        RETURN QUERY
          WITH picked AS (
            SELECT candidate.tenant_id, candidate.id FROM runs candidate
            WHERE candidate.tenant_id=cli.tenant_id AND candidate.id=cli.id AND candidate.status='pending'
              AND candidate.retry_after <= $3 AND qm_run_uses_claude_code(candidate.request)
              AND NOT EXISTS (SELECT 1 FROM qm_run_blockers(candidate, $3, false))
            FOR UPDATE SKIP LOCKED
          )
          UPDATE runs SET status='running', lease_token=gen_random_uuid()::text, lease_expires_at=$1, worker_id=$2,
            attempts=attempts+1, started_at=COALESCE(started_at,$3)
          FROM picked WHERE runs.tenant_id=picked.tenant_id AND runs.id=picked.id
            AND qm_try_claude_code_slot(picked.tenant_id)
          RETURNING runs.tenant_id, runs.id;
        IF FOUND THEN remaining := remaining - 1; END IF;
        IF remaining <= 0 THEN RETURN; END IF;
      END LOOP;

      RETURN QUERY SELECT * FROM qm_claim_regular_runs($1, $2, $3, remaining, serving_ids);
    END
    $$;

CREATE OR REPLACE FUNCTION public.claim_runs(lease_until bigint, worker text, now bigint, lim integer)
    RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT * FROM claim_runs($1, $2, $3, $4, NULL) $$;

CREATE FUNCTION public.claim_waiting_runs(created_before bigint, now bigint, claude_tenant uuid) RETURNS TABLE(tenant_id uuid, id text)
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
        AND qm_claude_code_slot_available(candidate.tenant_id, true) LIMIT 1)
    LIMIT 1 $_$;


CREATE OR REPLACE FUNCTION public.claim_waiting_runs(created_before bigint, now bigint)
    RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT * FROM claim_waiting_runs($1, $2, NULL) $$;


CREATE FUNCTION public.expire_unclaimed_claude_code_runs(created_before bigint, now bigint)
    RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
      WITH expired AS (
        SELECT pending.tenant_id, pending.id FROM runs pending
        WHERE (SELECT has_table_privilege(
          COALESCE(NULLIF(current_setting('role', true), 'none'), session_user::text),
          'public.runs',
          'UPDATE'
        )) AND pending.status='pending' AND qm_run_uses_claude_code(pending.request)
          AND pending.created_at <= $1 AND pending.tenant_id IN (SELECT qm_serving_tenants())
        ORDER BY pending.tenant_id, pending.claim_priority, pending.created_at, pending.seq
        FOR UPDATE SKIP LOCKED LIMIT 100
      ), settled AS (
        UPDATE runs SET status='done', finished_at=$2,
          result=jsonb_build_object('status','refused','reason','Claude Code was unavailable before this queued turn expired.')::text
        FROM expired WHERE runs.tenant_id=expired.tenant_id AND runs.id=expired.id
        RETURNING runs.tenant_id, runs.id,
          pg_notify('qm_run_available', to_json(encode(sha256(convert_to(runs.session_id, 'UTF8')), 'hex'))::text)
      )
      SELECT settled.tenant_id, settled.id FROM settled
    $$;


REVOKE ALL ON FUNCTION public.expire_unclaimed_claude_code_runs(bigint, bigint) FROM PUBLIC;

CREATE FUNCTION public.claim_available_runs(now bigint, claude_tenant uuid) RETURNS TABLE(tenant_id uuid, id text)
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
          AND qm_claude_code_slot_available(candidate.tenant_id, true) LIMIT 1)
      LIMIT 1
    $$;

CREATE OR REPLACE FUNCTION public.claim_available_runs(now bigint)
    RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT * FROM claim_available_runs($1, NULL) $$;
