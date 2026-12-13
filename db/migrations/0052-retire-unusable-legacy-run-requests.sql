WITH retired_at AS (SELECT (extract(epoch FROM statement_timestamp()) * 1000)::bigint AS ms)
UPDATE public.runs
SET status = 'failed',
    result = '{"status":"failed","reason":"The stored request cannot be safely decoded. Start a new turn."}',
    lease_token = NULL,
    lease_expires_at = NULL,
    worker_id = NULL,
    finished_at = retired_at.ms,
    returned_at = retired_at.ms
FROM retired_at
WHERE status IN ('pending', 'running')
  AND pg_input_is_valid(request, 'json')
  AND NOT pg_input_is_valid(request, 'jsonb');
