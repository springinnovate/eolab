CREATE SCHEMA IF NOT EXISTS saved_maps;
CREATE TABLE IF NOT EXISTS saved_maps.layer_links (
    id uuid PRIMARY KEY,
    definition_digest bytea UNIQUE NOT NULL,
    definition jsonb NOT NULL
);
ALTER TABLE saved_maps.layer_links
    ADD COLUMN IF NOT EXISTS creation_order bigint GENERATED ALWAYS AS IDENTITY;
CREATE UNIQUE INDEX IF NOT EXISTS layer_links_creation_order ON saved_maps.layer_links (creation_order);
CREATE TABLE IF NOT EXISTS saved_maps.maps (
    slug text PRIMARY KEY,
    title text NOT NULL,
    view jsonb NOT NULL CHECK (jsonb_typeof(view) = 'object'),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE saved_maps.maps ADD COLUMN IF NOT EXISTS subtitle text NOT NULL DEFAULT '';
ALTER TABLE saved_maps.maps ADD COLUMN IF NOT EXISTS revision bigint NOT NULL DEFAULT 1;
ALTER TABLE saved_maps.maps ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
ALTER TABLE saved_maps.maps ADD COLUMN IF NOT EXISTS edit_token_digest bytea;
ALTER TABLE saved_maps.maps ADD COLUMN IF NOT EXISTS edit_link_revision bigint NOT NULL DEFAULT 1;
ALTER TABLE saved_maps.maps ADD COLUMN IF NOT EXISTS workshop_password text;
ALTER TABLE saved_maps.maps ADD COLUMN IF NOT EXISTS workshop_grants jsonb NOT NULL DEFAULT '[]';

CREATE TABLE IF NOT EXISTS saved_maps.workshop_sessions (
    digest bytea PRIMARY KEY,
    slug text NOT NULL REFERENCES saved_maps.maps(slug) ON DELETE CASCADE,
    revision bigint NOT NULL,
    expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS workshop_sessions_expiry ON saved_maps.workshop_sessions(expires_at);
CREATE TABLE IF NOT EXISTS saved_maps.workshop_attempts (
    slug text NOT NULL REFERENCES saved_maps.maps(slug) ON DELETE CASCADE,
    address_digest bytea NOT NULL,
    attempts integer NOT NULL,
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (slug, address_digest)
);
