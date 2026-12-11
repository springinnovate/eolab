-- All app processes reserve from the same UTC-day allowance before calling OpenAI.
CREATE TABLE IF NOT EXISTS eolab_access.ask_usage (
    day date PRIMARY KEY,
    calls integer NOT NULL CHECK (calls > 0)
);
