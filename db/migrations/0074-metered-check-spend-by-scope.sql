CREATE TABLE public.scope_metered_check_spend (
    tenant_id uuid NOT NULL DEFAULT public.qm_bound_tenant(),
    day bigint NOT NULL,
    scope_id text NOT NULL,
    calls bigint NOT NULL,
    input_tokens bigint NOT NULL,
    cost_usd double precision NOT NULL,
    PRIMARY KEY (tenant_id, day, scope_id)
);

ALTER TABLE public.scope_metered_check_spend ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.scope_metered_check_spend
USING (tenant_id = public.qm_bound_tenant()) WITH CHECK (tenant_id = public.qm_bound_tenant());
