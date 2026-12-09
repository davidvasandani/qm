SET LOCAL lock_timeout = '5s';

ALTER TABLE public.runs ADD COLUMN IF NOT EXISTS claude_code_decline boolean NOT NULL DEFAULT false;
