/* Bind ?1 to the JSON array of { "name": ... } entries from each page
   of a complete UWU key inventory. D1 cannot enumerate KV itself.
   Tombstoned slugs indicate stale keys and must never be restored. */
WITH inventory AS (
    SELECT value ->> '$.name' AS slug FROM json_each(?1)
)
SELECT i.slug, t.slug IS NOT NULL AS tombstoned
FROM inventory i
LEFT JOIN links l ON l.slug = i.slug
LEFT JOIN slug_tombstones t ON t.slug = i.slug
WHERE length(i.slug) BETWEEN 3 AND 16
  AND i.slug NOT GLOB '*[^a-zA-Z0-9_-]*'
  AND l.slug IS NULL;
