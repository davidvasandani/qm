CREATE PROCEDURE public.qm_backfill_standard_web_chat_routes()
LANGUAGE plpgsql AS $$
DECLARE
  last_tenant uuid := '00000000-0000-0000-0000-000000000000';
  last_id text := '';
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.qm_schema_migrations WHERE id = 'migrations/0044-backfill-standard-web-chat-routes'
  ) THEN
    RETURN;
  END IF;
  LOOP
    PERFORM pg_catalog.set_config('lock_timeout', '5s', true);
    WITH batch AS MATERIALIZED (
      SELECT s.tenant_id, s.id
      FROM public.sessions s
      WHERE (s.tenant_id, s.id) > (last_tenant, last_id)
        AND s.claude_code_chat IS NULL AND s.surface = 'web' AND s.type = 'dm'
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
        )
      ORDER BY s.tenant_id, s.id
      LIMIT 500
    ), pinned AS (
      UPDATE public.sessions s SET claude_code_chat = false
      FROM batch b WHERE s.tenant_id = b.tenant_id AND s.id = b.id AND s.claude_code_chat IS NULL
    )
    SELECT tenant_id, id INTO last_tenant, last_id FROM batch ORDER BY tenant_id DESC, id DESC LIMIT 1;
    EXIT WHEN NOT FOUND;
    COMMIT;
  END LOOP;
END
$$;

REVOKE ALL ON PROCEDURE public.qm_backfill_standard_web_chat_routes() FROM PUBLIC;
