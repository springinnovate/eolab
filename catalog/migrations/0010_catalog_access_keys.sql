BEGIN;

CREATE SCHEMA IF NOT EXISTS eolab_access;

CREATE TABLE IF NOT EXISTS eolab_access.catalog_keys (
    id uuid PRIMARY KEY,
    group_name text NOT NULL,
    recipient text NOT NULL,
    digest bytea NOT NULL UNIQUE,
    issued_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz,
    revoked_at timestamptz
);

CREATE TABLE IF NOT EXISTS eolab_access.catalog_sessions (
    session_digest bytea NOT NULL,
    key_id uuid NOT NULL REFERENCES eolab_access.catalog_keys(id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (session_digest, key_id)
);

CREATE INDEX IF NOT EXISTS catalog_sessions_expiry
    ON eolab_access.catalog_sessions (expires_at);

-- This migration is replayed on startup, including installations with folder-only keys.
ALTER TABLE eolab_access.catalog_keys
    ADD COLUMN IF NOT EXISTS ask_enabled boolean NOT NULL DEFAULT false,
    ALTER COLUMN group_name DROP NOT NULL;

COMMIT;
