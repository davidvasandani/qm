SET LOCAL lock_timeout = '5s';

UPDATE public.sessions s
SET claude_code_chat = false
WHERE s.claude_code_chat IS NULL AND s.surface = 'web' AND s.type = 'dm'
  AND (
    EXISTS (
      SELECT 1 FROM public.items i
      WHERE i.tenant_id = s.tenant_id AND i.session_id = s.id AND i.variant IS NULL
        AND i.kind IN ('UserMessage', 'SteeringMessage', 'AgentMessage')
    )
    OR EXISTS (
      SELECT 1 FROM public.approvals a
      WHERE a.tenant_id = s.tenant_id AND lower(a.json->>'sessionId') = lower(s.id)
        AND a.json->>'kind' = 'input'
        AND COALESCE(a.json#>>'{request,model}', '') NOT IN ('claude-code', 'claude-code:auto')
    )
  );
