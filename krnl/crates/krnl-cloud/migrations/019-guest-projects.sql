-- Keep the requested grants until the core acknowledges this revision.
ALTER TABLE cloud_people ADD COLUMN projects TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(projects));
