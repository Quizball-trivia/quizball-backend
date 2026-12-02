-- Validates the widened store_transaction_logs.event_type CHECK added NOT VALID by 20261129120010.
ALTER TABLE public.store_transaction_logs VALIDATE CONSTRAINT store_transaction_logs_event_type_check;
