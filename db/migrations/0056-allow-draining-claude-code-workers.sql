-- Workers from earlier fork builds call these before proceeding with regular maintenance.
-- Current workers handle the Claude Code and Hidden Chat mutations in tenant transactions.
CREATE FUNCTION public.expire_unclaimed_claude_code_runs(created_before bigint, now bigint)
    RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $$ SELECT NULL::uuid, NULL::text WHERE false $$;

CREATE FUNCTION public.reap_discarded_ephemeral_runs(lim integer)
    RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $$ SELECT NULL::uuid, NULL::text WHERE false $$;

GRANT EXECUTE ON FUNCTION public.expire_unclaimed_claude_code_runs(bigint, bigint) TO PUBLIC;
GRANT EXECUTE ON FUNCTION public.reap_discarded_ephemeral_runs(integer) TO PUBLIC;
