CREATE FUNCTION public.qm_run_uses_claude_code(request text) RETURNS boolean
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$
      SELECT COALESCE(request::jsonb->>'model' IN ('claude-code','claude-code:auto'), false)
        AND request::jsonb#>>'{approval,approved}' IS DISTINCT FROM 'false'
        AND request::jsonb->>'claudeCodeReplySaved' IS DISTINCT FROM 'true'
    $$;
