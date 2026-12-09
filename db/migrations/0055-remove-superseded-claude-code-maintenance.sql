-- Current workers discover candidates and perform mutations in tenant transactions.
DROP FUNCTION IF EXISTS public.expire_unclaimed_claude_code_runs(bigint, bigint);
DROP FUNCTION IF EXISTS public.reap_discarded_ephemeral_runs(integer);
