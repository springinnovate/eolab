-- All files in a model run now use the same source permissions.
UPDATE processing.jobs
SET summary = summary - 'catalogOutputUses'
WHERE operation = 'model.run.v1' AND summary ? 'catalogOutputUses';

-- Preserve every source and primary asset, including inputs inherited from parent runs.
UPDATE processing.jobs AS job
SET catalog_inputs = (
    SELECT jsonb_agg(DISTINCT CASE WHEN entry->>'action' = 'downloads'
        THEN jsonb_set(entry, '{action}', '"analyze"') ELSE entry END)
    FROM jsonb_array_elements(job.catalog_inputs) AS entry
)
WHERE operation = 'model.run.v1' AND catalog_inputs @> '[{"action":"downloads"}]';

-- Reusable fits retain their own subset of the job's original inputs.
UPDATE processing.jobs AS job
SET summary = jsonb_set(summary, '{fitCatalogInputs}', (
    SELECT jsonb_agg(DISTINCT CASE WHEN entry->>'action' = 'downloads'
        THEN jsonb_set(entry, '{action}', '"analyze"') ELSE entry END)
    FROM jsonb_array_elements(job.summary->'fitCatalogInputs') AS entry
))
WHERE operation = 'model.run.v1' AND summary->'fitCatalogInputs' @> '[{"action":"downloads"}]';

ALTER TABLE processing.transfers DROP COLUMN catalog_output;
INSERT INTO processing.schema_version VALUES (34);
