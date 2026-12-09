SET LOCAL lock_timeout = '5s';

ALTER TABLE public.ephemeral_chat_discards ADD COLUMN unstarted_owner text;
