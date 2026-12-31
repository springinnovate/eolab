BEGIN;

CREATE SCHEMA IF NOT EXISTS eolab_local;

-- One transfer per Catalog asset or complete file set. The queue never
-- contains filesystem paths. Existing rows identify primary GeoTIFFs.
CREATE TABLE IF NOT EXISTS eolab_local.transfers (
    item_id text PRIMARY KEY,
    version text NOT NULL,
    size_bytes bigint NOT NULL,
    state text NOT NULL,
    next_attempt timestamptz NOT NULL DEFAULT now(),
    failure text
);
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT FROM pg_attribute
        WHERE attrelid = 'eolab_local.transfers'::regclass AND attname = 'asset_key'
    ) THEN
        ALTER TABLE eolab_local.transfers
            DROP CONSTRAINT transfers_pkey,
            ADD COLUMN collection text NOT NULL DEFAULT 'eolab-mounted-geotiffs',
            ADD COLUMN asset_key text NOT NULL DEFAULT 'data',
            ADD PRIMARY KEY (collection, item_id, asset_key);
    END IF;
    -- Keep completed copies and real requests. Retire the old scan-only backlog.
    IF NOT EXISTS (
        SELECT FROM pg_constraint
        WHERE conrelid = 'eolab_local.transfers'::regclass AND conname = 'local_cache_state'
    ) THEN
        ALTER TABLE eolab_local.transfers
            ADD COLUMN IF NOT EXISTS requested_at timestamptz,
            DROP CONSTRAINT IF EXISTS transfers_state_check,
            DROP CONSTRAINT IF EXISTS local_transfer_state,
            ADD CONSTRAINT local_cache_state CHECK (state IN (
                'on_demand', 'pending', 'copying', 'ready', 'failed', 'skipped', 'waiting_for_space'
            ));
        UPDATE eolab_local.transfers SET state = 'on_demand', failure = NULL
        WHERE requested_at IS NULL AND state IN ('pending', 'copying', 'failed', 'waiting_for_space');
        DROP INDEX IF EXISTS eolab_local.local_transfer_schedule, eolab_local.local_transfer_requests;
    END IF;
END $$;
CREATE INDEX IF NOT EXISTS local_transfer_schedule
    ON eolab_local.transfers (next_attempt, item_id)
    WHERE state IN ('pending', 'failed', 'waiting_for_space');

-- One timestamp per asset records the latest use, including hits after publication.
ALTER TABLE eolab_local.transfers
    ADD COLUMN IF NOT EXISTS file_count bigint NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS local_transfer_version ON eolab_local.transfers (version);
CREATE INDEX IF NOT EXISTS local_transfer_requests
    ON eolab_local.transfers (requested_at DESC, item_id)
    WHERE state IN ('pending', 'failed', 'waiting_for_space') AND requested_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS eolab_local.progress (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    last_healthy_scan timestamptz,
    resync_requested boolean NOT NULL DEFAULT false
);
INSERT INTO eolab_local.progress DEFAULT VALUES ON CONFLICT DO NOTHING;

ALTER TABLE eolab_local.progress
    ADD COLUMN IF NOT EXISTS priority_streak integer NOT NULL DEFAULT 0;

-- One identity per Catalog, including when several Catalogs share one disk.
CREATE TABLE IF NOT EXISTS eolab_local.cleanup (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    owner_id uuid NOT NULL DEFAULT gen_random_uuid(),
    enabled boolean NOT NULL DEFAULT false,
    scope text,
    scanning uuid,
    review_id uuid,
    approved boolean NOT NULL DEFAULT false,
    checked_at timestamptz,
    total bigint NOT NULL DEFAULT 0,
    files bigint NOT NULL DEFAULT 0,
    size_bytes bigint NOT NULL DEFAULT 0,
    candidates jsonb NOT NULL DEFAULT '[]',
    first_missing timestamptz,
    reason text
);
INSERT INTO eolab_local.cleanup DEFAULT VALUES ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS eolab_local.retired (
    version text PRIMARY KEY,
    review_id uuid NOT NULL,
    scope text NOT NULL,
    source text NOT NULL,
    receipt text NOT NULL,
    next_attempt timestamptz NOT NULL DEFAULT now(),
    blocked text
);

CREATE TABLE IF NOT EXISTS eolab_local.cleanup_history (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    recorded_at timestamptz NOT NULL DEFAULT now(),
    review_id uuid,
    action text NOT NULL,
    items bigint NOT NULL DEFAULT 0,
    version text,
    files bigint NOT NULL DEFAULT 0,
    size_bytes bigint NOT NULL DEFAULT 0
);

COMMIT;
