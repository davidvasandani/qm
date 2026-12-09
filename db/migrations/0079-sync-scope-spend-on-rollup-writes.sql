SET LOCAL lock_timeout = '5s';

CREATE FUNCTION public.sync_session_scope_spend_day() RETURNS trigger
LANGUAGE plpgsql SET search_path TO 'public', 'pg_temp'
AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    DELETE FROM session_scope_spend_days WHERE tenant_id = OLD.tenant_id AND day = OLD.day;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    INSERT INTO session_scope_spend_days (tenant_id, scope_id, day, cost_usd)
    SELECT NEW.tenant_id, r.scope_id, NEW.day, COALESCE(sum(r.cost_usd), 0)
    FROM jsonb_to_recordset(NEW.rows) AS r(scope_id text, cost_usd double precision)
    WHERE r.scope_id IS NOT NULL
    GROUP BY r.scope_id;
  END IF;
  RETURN NULL;
END
$$;

CREATE TRIGGER session_scope_spend_sync
AFTER INSERT OR UPDATE OF rows, tenant_id, day OR DELETE ON public.session_spend_days
FOR EACH ROW EXECUTE FUNCTION public.sync_session_scope_spend_day();

DELETE FROM public.session_scope_spend_days;

INSERT INTO public.session_scope_spend_days (tenant_id, scope_id, day, cost_usd)
SELECT s.tenant_id, r.scope_id, s.day, COALESCE(sum(r.cost_usd), 0)
FROM public.session_spend_days s
CROSS JOIN LATERAL jsonb_to_recordset(s.rows) AS r(scope_id text, cost_usd double precision)
WHERE r.scope_id IS NOT NULL
GROUP BY s.tenant_id, r.scope_id, s.day;
