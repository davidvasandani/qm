ALTER TABLE public.runs ADD COLUMN IF NOT EXISTS unreadable_request text;

WITH retired_at AS (SELECT (extract(epoch FROM statement_timestamp()) * 1000)::bigint AS ms)
UPDATE public.runs
SET unreadable_request = request,
    request = jsonb_build_object(
        'actor', jsonb_build_object('id', ''),
        'origin', jsonb_build_object('kind', 'automation'),
        'conversation', jsonb_build_object('kind', 'dm', 'threadRef', session_id, 'audience', '[]'::jsonb),
        'text', ''
    )::text,
    status = 'failed',
    result = '{"status":"failed","reason":"The stored request cannot be safely decoded. Start a new turn."}',
    lease_token = NULL,
    lease_expires_at = NULL,
    worker_id = NULL,
    finished_at = COALESCE(finished_at, retired_at.ms),
    returned_at = COALESCE(returned_at, retired_at.ms)
FROM retired_at
WHERE NOT pg_input_is_valid(request, 'jsonb')
  AND (
      status IN ('pending', 'running')
      OR (status = 'failed' AND result = '{"status":"failed","reason":"The stored request cannot be safely decoded. Start a new turn."}')
  );
