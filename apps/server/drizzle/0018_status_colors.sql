UPDATE "status" SET "color" = "moved"."color"
FROM (VALUES
  ('backlog'::"status_type", '#bec2c8', '#82868e'),
  ('unstarted'::"status_type", '#e2e2e2', '#82868e'),
  ('started'::"status_type", '#f2c94c', '#ad8100'),
  ('completed'::"status_type", '#5e6ad2', '#2e9e52'),
  ('canceled'::"status_type", '#95a2b3', '#82868e')
) AS "moved" ("type", "old_default", "color")
WHERE "status"."type" = "moved"."type" AND "status"."color" = "moved"."old_default";
