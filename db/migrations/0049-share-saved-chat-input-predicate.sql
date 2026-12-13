CREATE FUNCTION public.qm_saved_chat_input_entries(tenant uuid, turns uuid[]) RETURNS TABLE(turn_id uuid, seq bigint)
    LANGUAGE sql STABLE
    SET search_path TO 'public', 'pg_temp'
    AS $$
      SELECT i.turn_id, min(i.seq) FROM items i
      WHERE i.tenant_id = $1 AND i.turn_id = ANY($2)
        AND i.kind IN ('UserMessage', 'SteeringMessage')
      GROUP BY i.turn_id
    $$;

CREATE OR REPLACE FUNCTION public.qm_run_saved_chat_input(run public.runs)
    RETURNS boolean LANGUAGE sql STABLE
    SET search_path TO 'public', 'pg_temp'
    AS $$
      SELECT ($1).turn_user_seq IS NOT NULL OR EXISTS (
        SELECT 1 FROM qm_saved_chat_input_entries(($1).tenant_id,
          ARRAY[CASE WHEN pg_input_is_valid(($1).id, 'uuid') THEN ($1).id::uuid END])
      )
    $$;
