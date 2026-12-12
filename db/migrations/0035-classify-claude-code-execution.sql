SET LOCAL lock_timeout = '5s';

CREATE FUNCTION public.qm_is_claude_code_model(model text) RETURNS boolean
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$ SELECT ($1 IN ('claude-code', 'claude-code:auto')) IS TRUE $$;

CREATE FUNCTION public.qm_run_uses_claude_code(request text) RETURNS boolean
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'public', 'pg_temp'
    AS $$
      SELECT CASE WHEN pg_input_is_valid(request, 'jsonb') THEN qm_is_claude_code_model(request::jsonb->>'model')
        AND request::jsonb#>>'{approval,approved}' IS DISTINCT FROM 'false'
        AND request::jsonb->>'claudeCodeReplySaved' IS DISTINCT FROM 'true' ELSE false END
    $$;

ALTER TABLE public.runs ADD COLUMN execution_class text NOT NULL DEFAULT 'regular'
    CHECK (execution_class IN ('regular', 'claude-code', 'claude-code-decline'));
