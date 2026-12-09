CREATE OR REPLACE FUNCTION public.expire_unclaimed_claude_code_runs(created_before bigint, now bigint)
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
          result=CASE WHEN qm_run_saved_chat_input(runs) THEN
            jsonb_build_object('status','refused','reason','Claude Code did not finish before the saved turn expired.')::text
          ELSE
            jsonb_build_object('status','refused','refusalKind','claude_code_expired','reason','Claude Code was unavailable before this queued turn expired.')::text
          END
        FROM expired WHERE runs.tenant_id=expired.tenant_id AND runs.id=expired.id
        RETURNING runs.tenant_id, runs.id,
          pg_notify('qm_run_available', to_json(encode(sha256(convert_to(runs.session_id, 'UTF8')), 'hex'))::text)
      )
      SELECT settled.tenant_id, settled.id FROM settled
    $$;

GRANT EXECUTE ON FUNCTION public.expire_unclaimed_claude_code_runs(bigint, bigint) TO PUBLIC;
