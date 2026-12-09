SET LOCAL lock_timeout = '5s';

ALTER TABLE public.scope_metered_check_spend ADD COLUMN output_tokens bigint NOT NULL DEFAULT 0;
