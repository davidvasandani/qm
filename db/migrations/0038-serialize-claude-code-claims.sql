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

CREATE FUNCTION public.qm_tenant_is_serving(settings jsonb, boot_tenant uuid) RETURNS boolean
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$ SELECT settings->>'serving' IS DISTINCT FROM 'false' OR boot_tenant IS NOT NULL $$;

CREATE OR REPLACE FUNCTION public.qm_serving_tenants() RETURNS SETOF uuid
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
      BEGIN
        RETURN QUERY SELECT id FROM tenants WHERE qm_tenant_is_serving(settings, qm_boot_tenant());
      END $$;

CREATE OR REPLACE FUNCTION public.claim_runs(lease_until bigint, worker text, now bigint, lim integer) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$ WITH RECURSIVE serving AS MATERIALIZED (
         SELECT id FROM qm_serving_tenants() AS tenants(id)
       ), queue_probes(tenant_id) AS (
         (SELECT pending.tenant_id FROM runs pending
          WHERE pending.status='pending' AND qm_run_uses_claude_code(pending.request)
          ORDER BY pending.tenant_id LIMIT 1)
         UNION ALL
         SELECT pending.tenant_id FROM queue_probes probe
         CROSS JOIN LATERAL (
           SELECT tenant.id FROM tenants tenant
           WHERE tenant.id > probe.tenant_id AND qm_tenant_is_serving(tenant.settings, qm_boot_tenant())
           ORDER BY tenant.id LIMIT 1
         ) next_serving
         CROSS JOIN LATERAL (
           SELECT queued.tenant_id FROM runs queued
           WHERE queued.status='pending' AND qm_run_uses_claude_code(queued.request)
             AND queued.tenant_id >= next_serving.id
           ORDER BY queued.tenant_id LIMIT 1
         ) pending
       ), queued_claude_tenants AS MATERIALIZED (
         SELECT tenant_id FROM queue_probes WHERE tenant_id IN (SELECT id FROM serving)
       ), eligible AS NOT MATERIALIZED (
         SELECT candidate.* FROM runs candidate WHERE candidate.status='pending' AND candidate.retry_after <= $3
           AND NOT EXISTS (SELECT 1 FROM qm_run_blockers(candidate, $3, false))
       ), available_tenants AS MATERIALIZED (
         SELECT queued.tenant_id FROM queued_claude_tenants queued
         WHERE qm_claude_code_slot_available(queued.tenant_id, true)
       ), waiting_claude AS MATERIALIZED (
         SELECT head.tenant_id, head.id
         FROM available_tenants tenants
         CROSS JOIN LATERAL (
           SELECT waiting.tenant_id, waiting.id FROM eligible waiting
           WHERE waiting.tenant_id=tenants.tenant_id
             AND qm_run_uses_claude_code(waiting.request)
           ORDER BY waiting.claim_priority, waiting.created_at, waiting.seq LIMIT 1
         ) head
       ), regular_candidates AS MATERIALIZED (
         SELECT candidate.tenant_id, candidate.id, candidate.claim_priority, candidate.created_at, candidate.seq,
           false AS uses_claude_code
         FROM runs candidate WHERE candidate.status='pending' AND candidate.retry_after <= $3
           AND NOT qm_run_uses_claude_code(candidate.request)
           AND NOT EXISTS (SELECT 1 FROM qm_run_blockers(candidate, $3, false))
           AND candidate.tenant_id IN (SELECT id FROM serving)
         ORDER BY candidate.claim_priority, candidate.created_at, candidate.seq
         LIMIT $4
       ), claude_candidates AS MATERIALIZED (
         SELECT candidate.tenant_id, candidate.id, candidate.claim_priority, candidate.created_at, candidate.seq,
           true AS uses_claude_code
         FROM waiting_claude waiting JOIN runs candidate USING (tenant_id, id)
         WHERE candidate.status='pending'
       ), ordered_candidates AS (
         SELECT * FROM regular_candidates
         UNION ALL
         SELECT * FROM claude_candidates
       ), candidates AS MATERIALIZED (
         SELECT candidate.tenant_id, candidate.id, ordered.uses_claude_code
         FROM ordered_candidates ordered JOIN runs candidate USING (tenant_id, id)
         WHERE candidate.status='pending'
         ORDER BY ordered.claim_priority, ordered.created_at, ordered.seq
         FOR UPDATE OF candidate SKIP LOCKED LIMIT $4
       ), picked AS (
         SELECT c.tenant_id, c.id FROM candidates c
         WHERE CASE WHEN c.uses_claude_code
           THEN qm_try_claude_code_slot(c.tenant_id) ELSE true END
       )
       UPDATE runs SET status='running', lease_token=gen_random_uuid()::text, lease_expires_at=$1, worker_id=$2,
         attempts=attempts+1, started_at=COALESCE(started_at,$3)
       FROM picked WHERE runs.tenant_id = picked.tenant_id AND runs.id = picked.id RETURNING runs.tenant_id, runs.id $_$;

CREATE OR REPLACE FUNCTION public.claim_waiting_runs(created_before bigint, now bigint) RETURNS TABLE(tenant_id uuid, id text)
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
      WHERE qm_run_uses_claude_code(candidate.request)
        AND qm_claude_code_slot_available(candidate.tenant_id, true) LIMIT 1)
    LIMIT 1 $_$;
