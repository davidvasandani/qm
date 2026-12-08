SET LOCAL lock_timeout = '5s';

UPDATE public.sessions s
SET claude_code_chat = false
WHERE s.claude_code_chat IS NULL AND s.surface = 'web' AND s.type = 'dm'
  AND EXISTS (
    SELECT 1 FROM public.items i
    WHERE i.tenant_id = s.tenant_id AND i.session_id = s.id AND i.variant IS NULL
      AND i.kind IN ('UserMessage', 'SteeringMessage', 'AgentMessage')
  );
