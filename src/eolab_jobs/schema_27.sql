-- Keep the class of an occupied slot fixed for the life of the native attempt.
-- Pre-upgrade attempts without a recorded class use general capacity until exit.
ALTER TABLE processing.jobs ADD COLUMN started_interactive boolean NOT NULL DEFAULT false;
INSERT INTO processing.schema_version VALUES (27);
