SET LOCAL lock_timeout = '5s';

ALTER TABLE public.runs ADD COLUMN claude_code_decline boolean NOT NULL DEFAULT false;

UPDATE public.runs SET claude_code_decline = true
WHERE status IN ('pending', 'running') AND public.qm_run_declines_claude_code(request);

CREATE OR REPLACE FUNCTION public.qm_run_blockers(candidate public.runs, now bigint, behind_running boolean)
    RETURNS SETOF integer LANGUAGE sql STABLE
    AS $$
    SELECT 1 FROM public.runs sibling WHERE sibling.tenant_id=($1).tenant_id AND sibling.session_id=($1).session_id
      AND ((NOT $3 AND sibling.status='running') OR (sibling.status='pending' AND CASE
        WHEN ($1).claude_code_decline THEN
          sibling.claude_code_decline
          AND (sibling.created_at, sibling.seq) < (($1).created_at, ($1).seq)
        WHEN sibling.claude_code_decline THEN sibling.retry_after <= $2
        ELSE (sibling.retry_after > $2 OR (CASE
          WHEN NOT public.qm_run_is_parked(sibling) AND NOT public.qm_run_is_parked($1)
            THEN (sibling.created_at, sibling.seq) < (($1).created_at, ($1).seq)
          ELSE ((SELECT rank FROM public.qm_run_order_rank(sibling)), sibling.created_at, sibling.seq)
             < ((SELECT rank FROM public.qm_run_order_rank($1)), ($1).created_at, ($1).seq)
        END))
      END))
    OFFSET 0
    $$;
