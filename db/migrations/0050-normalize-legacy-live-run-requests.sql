WITH candidates AS MATERIALIZED (
    SELECT tenant_id, id, request,
        regexp_replace(request, $pattern$(\\\\)|\\u0000$pattern$, $replacement$\1$replacement$, 'g') AS normalized
    FROM public.runs
    WHERE status IN ('pending', 'running')
        AND pg_input_is_valid(request, 'json') AND NOT pg_input_is_valid(request, 'jsonb')
)
UPDATE public.runs r SET request = candidates.normalized
FROM candidates
WHERE r.tenant_id = candidates.tenant_id AND r.id = candidates.id
    AND r.status IN ('pending', 'running') AND r.request = candidates.request
    AND pg_input_is_valid(candidates.normalized, 'jsonb');
