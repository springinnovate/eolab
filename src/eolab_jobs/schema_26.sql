-- Keep authorization and request identity unchanged. Pre-upgrade subscriptions
-- without a browser scheduling group continue to take turns by Processing owner.
SET LOCAL statement_timeout = 0;
ALTER TABLE processing.job_subscribers
    ADD COLUMN scheduling_group text,
    ADD COLUMN urgency smallint NOT NULL DEFAULT 1 CHECK (urgency BETWEEN 0 AND 2);

-- A Jobs ticket is deleted on native exit. Its group's turn must survive that
-- deletion. One timestamp per group and class is sufficient for arbitration.
DROP TRIGGER record_job_turns ON processing.jobs;
ALTER TABLE processing.job_turns RENAME TO previous_job_turns;
CREATE TABLE processing.job_turns (
    scheduling_group text NOT NULL,
    urgency smallint NOT NULL,
    started_at timestamptz NOT NULL,
    UNIQUE (scheduling_group, urgency)
);
INSERT INTO processing.job_turns
SELECT 'processing:' || owner, 1, max(started_at)
FROM processing.previous_job_turns GROUP BY owner;
DROP TABLE processing.previous_job_turns;
CREATE INDEX job_turns_by_start ON processing.job_turns (started_at);

CREATE OR REPLACE FUNCTION processing.record_job_turns() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO processing.job_turns (scheduling_group, urgency, started_at)
    SELECT DISTINCT COALESCE(s.scheduling_group, 'processing:' || s.owner), s.urgency, NEW.started_at
    FROM processing.job_subscribers AS s WHERE s.job_id=NEW.id AND s.status IS NULL
    ON CONFLICT (scheduling_group, urgency) DO UPDATE SET started_at=EXCLUDED.started_at;
    RETURN NEW;
END $$;
CREATE TRIGGER record_job_turns AFTER UPDATE OF started_at ON processing.jobs
FOR EACH ROW WHEN (OLD.started_at IS NULL AND NEW.started_at IS NOT NULL)
EXECUTE FUNCTION processing.record_job_turns();

CREATE TABLE processing.scheduling_state (
    singleton boolean PRIMARY KEY CHECK (singleton),
    next_opportunity smallint NOT NULL DEFAULT 0 CHECK (next_opportunity BETWEEN 0 AND 6),
    waiting_job text,
    handoff_until timestamptz
);
INSERT INTO processing.scheduling_state(singleton) VALUES (true);
INSERT INTO processing.schema_version VALUES (26);
