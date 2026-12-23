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

CREATE TABLE IF NOT EXISTS eolab_local.progress (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    last_healthy_scan timestamptz,
    resync_requested boolean NOT NULL DEFAULT false
);
INSERT INTO eolab_local.progress DEFAULT VALUES ON CONFLICT DO NOTHING;

COMMIT;
