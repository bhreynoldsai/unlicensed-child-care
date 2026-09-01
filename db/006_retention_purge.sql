-- Retention (Doc 03 §6) — enforce append-only consent evidence at the schema
-- level, not just by convention.
--
-- consent_events.supporter_id was declared ON DELETE CASCADE: a hard DELETE
-- of a supporter row would silently take their consent history with it. That
-- contradicts CLAUDE.md guardrail #3 ("Consent records are append-only ...
-- legal evidence") — the row is the evidence a program of this kind is
-- expected to be able to produce later. Dropping the cascade makes a hard
-- delete of a supporter with consent history fail with a foreign-key error
-- instead of quietly succeeding. Retention is handled by anonymizing the
-- supporter row (scripts/purge-inactive.mjs), never by deleting it.

ALTER TABLE consent_events
  DROP CONSTRAINT consent_events_supporter_id_fkey,
  ADD CONSTRAINT consent_events_supporter_id_fkey
    FOREIGN KEY (supporter_id) REFERENCES supporters(id);

COMMENT ON CONSTRAINT consent_events_supporter_id_fkey ON consent_events IS
  'No ON DELETE cascade on purpose: consent evidence must outlive the supporter row. Retention purges by anonymizing supporters, never by deleting them.';

-- last_activity_at (already in db/001) is now written on every sign-up and
-- re-sign-up (app/api/signup/route.ts). Index it for the retention query.
CREATE INDEX IF NOT EXISTS supporters_last_activity_idx ON supporters (last_activity_at);
