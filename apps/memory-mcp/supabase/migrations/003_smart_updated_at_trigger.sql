-- Allow sync operations to preserve the source's updated_at by only auto-setting
-- updated_at when the caller hasn't explicitly provided a new value.
-- Without this, every sync upsert would bump updated_at to now(), causing records
-- to ping-pong between instances on every subsequent sync run.
CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF new.updated_at IS NOT DISTINCT FROM old.updated_at THEN
    new.updated_at = now();
  END IF;
  RETURN new;
END;
$$;
