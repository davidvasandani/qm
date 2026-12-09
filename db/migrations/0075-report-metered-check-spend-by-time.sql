SET LOCAL lock_timeout = '5s';

ALTER TABLE public.scope_metered_check_spend RENAME COLUMN day TO recorded_at;

UPDATE public.scope_metered_check_spend SET recorded_at = recorded_at * 86400000;

CREATE INDEX scope_metered_check_spend_by_scope_time
ON public.scope_metered_check_spend (tenant_id, scope_id, recorded_at);
