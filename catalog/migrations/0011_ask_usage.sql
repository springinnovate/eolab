-- All app processes reserve from the same UTC-day allowance before calling OpenAI.
CREATE TABLE IF NOT EXISTS eolab_access.ask_usage (
    day date PRIMARY KEY,
    calls integer NOT NULL CHECK (calls > 0)
);

-- Keep one counter per issued key. Only the rolling minute needs individual
-- timestamps. Each reservation drops older entries, even across UTC midnight.
CREATE TABLE IF NOT EXISTS eolab_access.ask_key_usage (
    key_id uuid PRIMARY KEY REFERENCES eolab_access.catalog_keys(id) ON DELETE CASCADE,
    day date NOT NULL,
    calls integer NOT NULL CHECK (calls > 0),
    recent_calls timestamptz[] NOT NULL
);
