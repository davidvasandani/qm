UPDATE public.runs
SET unreadable_request = request,
    request = jsonb_build_object(
        'actor', jsonb_build_object('id', ''),
        'origin', jsonb_build_object('kind', 'automation'),
        'conversation', jsonb_build_object('kind', 'dm', 'threadRef', session_id, 'audience', '[]'::jsonb),
        'text', ''
    )::text
WHERE status IN ('done', 'failed') AND NOT pg_input_is_valid(request, 'jsonb');
