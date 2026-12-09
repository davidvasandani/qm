SET LOCAL lock_timeout = '5s';

REVOKE ALL ON FUNCTION public.expire_unclaimed_claude_code_runs(bigint, bigint) FROM PUBLIC;

CREATE FUNCTION public.pin_standard_web_chat_route() RETURNS trigger
    LANGUAGE plpgsql SET search_path TO 'public', 'pg_temp'
    AS $$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM public.items i
        WHERE i.tenant_id = NEW.tenant_id AND i.session_id = NEW.id
          AND i.seq >= COALESCE(OLD.messages, 0) AND i.seq < NEW.messages AND i.variant IS NULL
          AND i.kind IN ('UserMessage', 'SteeringMessage', 'AgentMessage')
      ) THEN
        UPDATE public.sessions SET claude_code_chat = false
          WHERE tenant_id = NEW.tenant_id AND id = NEW.id AND claude_code_chat IS NULL;
      END IF;
      RETURN NULL;
    END;
    $$;

CREATE TRIGGER sessions_pin_standard_web_chat_route
  AFTER UPDATE OF messages ON public.sessions
  FOR EACH ROW
  WHEN (NEW.claude_code_chat IS NULL AND NEW.type = 'dm' AND NEW.surface = 'web'
        AND NEW.messages > COALESCE(OLD.messages, 0))
  EXECUTE FUNCTION public.pin_standard_web_chat_route();

CREATE FUNCTION public.pin_standard_web_chat_approval_route() RETURNS trigger
    LANGUAGE plpgsql SET search_path TO 'public', 'pg_temp'
    AS $$
    BEGIN
      UPDATE public.sessions SET claude_code_chat = false
        WHERE tenant_id = NEW.tenant_id AND id = NEW.json->>'sessionId'
          AND claude_code_chat IS NULL AND surface = 'web' AND type = 'dm';
      RETURN NULL;
    END;
    $$;

CREATE TRIGGER approvals_pin_standard_web_chat_route
  AFTER INSERT OR UPDATE OF json ON public.approvals
  FOR EACH ROW
  WHEN (NEW.json->>'kind' = 'input'
    AND COALESCE(NEW.json#>>'{request,model}', '') NOT IN ('claude-code', 'claude-code:auto'))
  EXECUTE FUNCTION public.pin_standard_web_chat_approval_route();
