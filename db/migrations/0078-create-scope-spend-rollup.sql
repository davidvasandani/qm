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
