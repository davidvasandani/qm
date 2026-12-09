SET LOCAL lock_timeout = '5s';

CREATE TABLE public.scope_metered_check_spend_days (
    tenant_id uuid NOT NULL DEFAULT public.qm_bound_tenant(),
    scope_id text NOT NULL,
    day bigint NOT NULL,
    calls bigint NOT NULL,
    input_tokens bigint NOT NULL,
    output_tokens bigint NOT NULL,
    cost_usd double precision NOT NULL,
    PRIMARY KEY (tenant_id, scope_id, day)
);

CREATE INDEX scope_metered_check_spend_days_by_tenant_day
ON public.scope_metered_check_spend_days (tenant_id, day);

ALTER TABLE public.scope_metered_check_spend_days ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.scope_metered_check_spend_days
USING (tenant_id = public.qm_bound_tenant()) WITH CHECK (tenant_id = public.qm_bound_tenant());

CREATE FUNCTION public.sync_metered_check_spend_day() RETURNS trigger
LANGUAGE plpgsql SET search_path TO 'public', 'pg_temp'
AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    UPDATE scope_metered_check_spend_days SET
      calls = calls - OLD.calls,
      input_tokens = input_tokens - OLD.input_tokens,
      output_tokens = output_tokens - OLD.output_tokens,
      cost_usd = cost_usd - OLD.cost_usd
    WHERE tenant_id = OLD.tenant_id AND scope_id = OLD.scope_id AND day = OLD.recorded_at / 86400000;
    DELETE FROM scope_metered_check_spend_days
    WHERE tenant_id = OLD.tenant_id AND scope_id = OLD.scope_id AND day = OLD.recorded_at / 86400000 AND calls = 0;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    INSERT INTO scope_metered_check_spend_days (tenant_id, scope_id, day, calls, input_tokens, output_tokens, cost_usd)
    VALUES (NEW.tenant_id, NEW.scope_id, NEW.recorded_at / 86400000, NEW.calls, NEW.input_tokens, NEW.output_tokens, NEW.cost_usd)
    ON CONFLICT (tenant_id, scope_id, day) DO UPDATE SET
      calls = scope_metered_check_spend_days.calls + EXCLUDED.calls,
      input_tokens = scope_metered_check_spend_days.input_tokens + EXCLUDED.input_tokens,
      output_tokens = scope_metered_check_spend_days.output_tokens + EXCLUDED.output_tokens,
      cost_usd = scope_metered_check_spend_days.cost_usd + EXCLUDED.cost_usd;
  END IF;
  RETURN NULL;
END
$$;

CREATE TRIGGER scope_metered_check_spend_sync
AFTER INSERT OR UPDATE OR DELETE ON public.scope_metered_check_spend
FOR EACH ROW EXECUTE FUNCTION public.sync_metered_check_spend_day();

INSERT INTO public.scope_metered_check_spend_days (tenant_id, scope_id, day, calls, input_tokens, output_tokens, cost_usd)
SELECT tenant_id, scope_id, recorded_at / 86400000, sum(calls), sum(input_tokens), sum(output_tokens), sum(cost_usd)
FROM public.scope_metered_check_spend
GROUP BY tenant_id, scope_id, recorded_at / 86400000;
