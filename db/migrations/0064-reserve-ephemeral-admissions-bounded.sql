SET LOCAL lock_timeout = '5s';

DELETE FROM public.ephemeral_chat_discards WHERE unstarted_owner IS NOT NULL;
ALTER TABLE public.ephemeral_chat_discards DROP COLUMN unstarted_owner;

CREATE TABLE public.ephemeral_chat_admissions (
    tenant_id uuid NOT NULL DEFAULT public.qm_bound_tenant(),
    thread_ref text NOT NULL,
    principal_id text NOT NULL,
    expires_at bigint NOT NULL,
    PRIMARY KEY (tenant_id, thread_ref)
);

CREATE INDEX ephemeral_chat_admissions_by_principal
ON public.ephemeral_chat_admissions (tenant_id, principal_id, expires_at);

ALTER TABLE public.ephemeral_chat_admissions ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.ephemeral_chat_admissions
USING (tenant_id = public.qm_bound_tenant()) WITH CHECK (tenant_id = public.qm_bound_tenant());
