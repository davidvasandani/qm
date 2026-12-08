SET LOCAL lock_timeout = '5s';

ALTER TABLE public.sessions ADD COLUMN claude_code_chat boolean NOT NULL DEFAULT false;
