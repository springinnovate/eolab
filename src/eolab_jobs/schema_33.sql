-- Restore administrator-prepared areas after licensed datasets moved to new folders.
-- Other installations may still use the original locations. Apply each pair
-- only where the catalog has retired the old item and admitted its replacement.
DO $repair$
BEGIN
    IF to_regclass('pgstac.items') IS NULL THEN
        RETURN;
    END IF;

    -- Serialize with ordinary preparation admission, which deduplicates the
    -- complete JSONB descriptor (including the layer, fields and predicate).
    LOCK TABLE processing.habitat_preparation_selections IN SHARE ROW EXCLUSIVE MODE;
    WITH moves(old_id, new_id) AS (VALUES
        ('geopackage-63cd0dc8f396660f8b3f2b33', 'geopackage-3f6047b3769c7ecf32e5e01b'), -- Adirondacks
        ('geopackage-867008d8a88aad955ec445c8', 'geopackage-ec6170d44432ace19a5214cf'), -- Bukit Barisan Selatan
        ('geopackage-de5ff5ad1fc7336d11e61283', 'geopackage-86e734a300d26d5560cb432e'), -- Carpathian
        ('geopackage-be41dcd63071044e6b2733b3', 'geopackage-9efef7d31856b9c9a26543f7'), -- Central India boundary
        ('geopackage-877375a36b6d911f50c05c16', 'geopackage-3e169cb1f9a139affb9f9865'), -- Central India hull
        ('geopackage-d3be8e08d47ef4818a614bb7', 'geopackage-a868f2d087f7fea4f89b56d7'), -- East Leuser
        ('geopackage-0468d6bf7198d13b0b28860e', 'geopackage-c3fbe5e2e9cc1f9305eb919b'), -- Guatemala
        ('geopackage-3713323099518d4ca6e7d0fd', 'geopackage-bb913402c130867fd5737c33'), -- Kakadu
        ('geopackage-4222db31062b3cae4479e722', 'geopackage-e4fed4786fa9242e389a70f0'), -- KAZA
        ('geopackage-793f65d891424ad0671c9059', 'geopackage-c8195479ba489b9f6755ef6d'), -- Lamington
        ('geopackage-96ff9773ed73f005ce55f27b', 'geopackage-1209490a70c1e2fbdbd9f041'), -- Nepal TAL
        ('geopackage-437f20a22ed3f2ff07f009d2', 'geopackage-74546b0851ff50b5350b0382'), -- PACHA
        ('geopackage-fe4b7b5282fc41372303a44e', 'geopackage-346da34d9b400538c0b13f59'), -- Sabah
        ('geopackage-57d06c6888ae712603cd6e8c', 'geopackage-42e613e931a8d2b1df48cc78'), -- SEKA
        ('geopackage-7c792ffef11b8ea97dba75b7', 'geopackage-19a48f9d9fd4cb4d7d87e424'), -- SOKNOT
        ('shapefile-833f7dfdf44939ebcf56f890', 'shapefile-317edd57692c70016aee66d6'),   -- SOKNOT corridor
        ('geopackage-b040b10867671a39b1186417', 'geopackage-3b8b4a2dce0aee34fd96f34a'), -- Upper Midwest
        ('geopackage-70c6d62f77dd699b3e969623', 'geopackage-fdd2f77614ddbd3e541e775c')  -- West Leuser
    ), moved AS (
        DELETE FROM processing.habitat_preparation_selections AS area
        USING moves
        WHERE area.selection->>'collectionId' = 'eolab-mounted-vectors'
          AND area.selection->>'itemId' = moves.old_id
          AND NOT EXISTS (
              SELECT FROM pgstac.items WHERE collection = 'eolab-mounted-vectors' AND id = moves.old_id
          )
          AND EXISTS (
              SELECT FROM pgstac.items WHERE collection = 'eolab-mounted-vectors' AND id = moves.new_id
          )
        RETURNING jsonb_set(area.selection, '{itemId}', to_jsonb(moves.new_id)) AS selection
    )
    INSERT INTO processing.habitat_preparation_selections (selection)
    SELECT DISTINCT moved.selection FROM moved
    WHERE NOT EXISTS (
        SELECT FROM processing.habitat_preparation_selections AS recorded
        WHERE recorded.selection = moved.selection
    );
END
$repair$;

INSERT INTO processing.schema_version VALUES (33);
