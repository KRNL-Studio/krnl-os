-- The level of a chosen project when it is not View, until the core has it. From then on the core owns it.
ALTER TABLE cloud_people ADD COLUMN levels TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(levels));
-- The member who sent the invitation. Empty for an owner or admin. It works only while they may share.
ALTER TABLE cloud_people ADD COLUMN invited_by TEXT REFERENCES accounts(id);
