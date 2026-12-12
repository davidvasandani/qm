CREATE OR REPLACE FUNCTION public.qm_run_blockers(candidate public.runs, now bigint, behind_running boolean)
    RETURNS SETOF integer LANGUAGE sql STABLE
    AS $$
    SELECT 1 FROM public.runs sibling WHERE sibling.tenant_id=($1).tenant_id AND sibling.session_id=($1).session_id
      AND ((NOT $3 AND sibling.status='running') OR (sibling.status='pending'
        AND NOT (CASE WHEN pg_input_is_valid(($1).request, 'jsonb') THEN COALESCE(($1).request::jsonb->>'model' IN ('claude-code','claude-code:auto'), false)
          AND COALESCE(($1).request::jsonb#>>'{approval,approved}' = 'false', false) AND public.qm_run_uses_claude_code(sibling.request) ELSE false END)
        AND (sibling.retry_after > $2 OR (CASE
    WHEN NOT public.qm_run_is_parked(sibling) AND NOT public.qm_run_is_parked($1)
      THEN (sibling.created_at, sibling.seq) < (($1).created_at, ($1).seq)
    ELSE ((SELECT rank FROM public.qm_run_order_rank(sibling)), sibling.created_at, sibling.seq)
       < ((SELECT rank FROM public.qm_run_order_rank($1)), ($1).created_at, ($1).seq) END))))
    OFFSET 0
    $$;
