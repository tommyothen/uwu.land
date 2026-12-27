/* For each page of a complete UWU key inventory, extract only slug names:
   jq -c '[.[].name | select(test("^[a-zA-Z0-9_-]{3,16}$"))]' page.json
   Replace [] below with that output, keeping the single quotes. Run the
   resulting file with wrangler d1 execute. Never restore tombstoned keys. */
WITH inventory AS (
    SELECT value AS slug FROM json_each('[]')
)
SELECT i.slug, t.slug IS NOT NULL AS tombstoned
FROM inventory i
LEFT JOIN links l ON l.slug = i.slug
LEFT JOIN slug_tombstones t ON t.slug = i.slug
WHERE length(i.slug) BETWEEN 3 AND 16
  AND i.slug NOT GLOB '*[^a-zA-Z0-9_-]*'
  AND l.slug IS NULL;
