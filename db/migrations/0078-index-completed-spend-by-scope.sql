CREATE TABLE public.session_scope_spend_days (
    tenant_id uuid NOT NULL DEFAULT public.qm_bound_tenant(),
    scope_id text NOT NULL,
    day bigint NOT NULL,
    cost_usd double precision NOT NULL,
    PRIMARY KEY (tenant_id, scope_id, day)
);

CREATE INDEX session_scope_spend_days_by_tenant_day ON public.session_scope_spend_days (tenant_id, day);

ALTER TABLE public.session_scope_spend_days ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.session_scope_spend_days
USING (tenant_id = public.qm_bound_tenant()) WITH CHECK (tenant_id = public.qm_bound_tenant());

INSERT INTO public.session_scope_spend_days (tenant_id, scope_id, day, cost_usd)
SELECT s.tenant_id, r.value->>'scope_id', s.day, COALESCE(sum((r.value->>'cost_usd')::double precision), 0)
FROM public.session_spend_days s CROSS JOIN LATERAL jsonb_array_elements(s.rows) r
WHERE r.value->>'scope_id' IS NOT NULL
GROUP BY s.tenant_id, r.value->>'scope_id', s.day;
