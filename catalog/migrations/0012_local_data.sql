BEGIN;

CREATE SCHEMA IF NOT EXISTS eolab_local;

-- One current transfer per mounted GeoTIFF Item. Only the scanner's version
-- identifies the bytes. Neither source nor destination paths are persisted here.
CREATE TABLE IF NOT EXISTS eolab_local.transfers (
    item_id text PRIMARY KEY,
    version text NOT NULL,
    size_bytes bigint NOT NULL,
    state text NOT NULL CHECK (state IN ('pending', 'copying', 'ready', 'failed', 'skipped')),
    next_attempt timestamptz NOT NULL DEFAULT now(),
    failure text
);
CREATE INDEX IF NOT EXISTS local_transfer_schedule
    ON eolab_local.transfers (next_attempt, item_id)
    WHERE state IN ('pending', 'failed');

-- Repeated additions update the same version's place in the queue. No visitor
-- identity or usage history is needed to choose the next file.
ALTER TABLE eolab_local.transfers
    ADD COLUMN IF NOT EXISTS requested_at timestamptz;
CREATE INDEX IF NOT EXISTS local_transfer_requests
    ON eolab_local.transfers (requested_at DESC, item_id)
    WHERE state IN ('pending', 'failed') AND requested_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS eolab_local.progress (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    last_healthy_scan timestamptz,
    resync_requested boolean NOT NULL DEFAULT false
);
INSERT INTO eolab_local.progress DEFAULT VALUES ON CONFLICT DO NOTHING;

ALTER TABLE eolab_local.progress
    ADD COLUMN IF NOT EXISTS priority_streak integer NOT NULL DEFAULT 0;

COMMIT;
