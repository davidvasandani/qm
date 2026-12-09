CREATE FUNCTION public.claim_runs(lease_until bigint, worker text, now bigint, lim integer, claude_tenant uuid, claude_created_after bigint) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
    DECLARE
      cli record;
      claimed integer;
      remaining integer := $4;
      serving_ids uuid[];
    BEGIN
      IF NOT has_table_privilege(
        COALESCE(NULLIF(current_setting('role', true), 'none'), session_user::text), 'public.runs', 'UPDATE'
      ) THEN
        RAISE insufficient_privilege USING MESSAGE = 'run claims require update authority';
      END IF;
      IF remaining <= 0 THEN RETURN; END IF;
      serving_ids := ARRAY(SELECT qm_serving_tenants());
      FOR cli IN
        SELECT pending.tenant_id, pending.id, pending.claim_priority, pending.created_at, pending.seq
        FROM runs pending
        WHERE pending.tenant_id=$5 AND $5=ANY(serving_ids)
          AND pending.status='pending' AND qm_run_uses_claude_code(pending.request)
          AND ($6 IS NULL OR pending.created_at > $6)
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
              AND ($6 IS NULL OR candidate.created_at > $6)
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

CREATE OR REPLACE FUNCTION public.claim_runs(lease_until bigint, worker text, now bigint, lim integer, claude_tenant uuid)
    RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql
    SET search_path TO 'public', 'pg_temp'
    AS $$
      SELECT * FROM public.claim_runs($1, $2, $3, $4, $5, NULL::bigint)
    $$;
