CREATE OR REPLACE FUNCTION public.qm_run_uses_claude_code(request text) RETURNS boolean
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$
      SELECT CASE WHEN pg_input_is_valid(request, 'jsonb') THEN COALESCE(request::jsonb->>'model' IN ('claude-code','claude-code:auto'), false)
        AND request::jsonb#>>'{approval,approved}' IS DISTINCT FROM 'false'
        AND request::jsonb->>'claudeCodeReplySaved' IS DISTINCT FROM 'true' ELSE false END
    $$;

CREATE OR REPLACE FUNCTION public.qm_run_declines_claude_code(request text)
    RETURNS boolean LANGUAGE sql IMMUTABLE
    AS $$
      SELECT CASE WHEN pg_input_is_valid(request, 'jsonb') THEN COALESCE($1::jsonb->>'model' IN ('claude-code','claude-code:auto')
        AND $1::jsonb#>>'{approval,approved}' = 'false', false) ELSE false END
    $$;
