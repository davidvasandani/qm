CREATE OR REPLACE FUNCTION public.invalidate_session_spend() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
   BEGIN
     IF TG_OP = 'UPDATE' AND ROW(OLD.id, OLD.scope_id, OLD.origin, OLD.thread_ref, OLD.parent_session_id)
          IS NOT DISTINCT FROM ROW(NEW.id, NEW.scope_id, NEW.origin, NEW.thread_ref, NEW.parent_session_id) THEN
       RETURN NULL;
     END IF;
     INSERT INTO session_spend_dirty(tenant_id, session_id)
     SELECT DISTINCT tenant, id FROM (VALUES (OLD.tenant_id, OLD.id), (NEW.tenant_id, NEW.id)) changed(tenant, id)
      WHERE id IS NOT NULL;
     IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND OLD.scope_id IS DISTINCT FROM NEW.scope_id) THEN
       INSERT INTO session_spend_dirty(tenant_id, day)
       SELECT r.tenant_id, r.created_at / 86400000 FROM session_llm_requests r
       WHERE r.tenant_id = OLD.tenant_id AND r.session_id = OLD.id AND r.usage_json IS NOT NULL
       ON CONFLICT DO NOTHING;
     END IF;
     RETURN NULL;
   END $$;

INSERT INTO public.session_spend_dirty(tenant_id, day)
SELECT r.tenant_id, r.created_at / 86400000
FROM public.session_spend_dirty d
JOIN public.session_llm_requests r ON r.tenant_id = d.tenant_id AND r.session_id = d.session_id
WHERE r.usage_json IS NOT NULL
ON CONFLICT DO NOTHING;
