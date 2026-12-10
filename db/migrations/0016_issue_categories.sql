-- Several categories per issue. `issues.category_id` stays the primary one and readers merge it with `issue_categories`,
-- so old Workers modifying `issues.category_id` during a deploy rollout cannot leave stale primary rows behind.
CREATE TABLE IF NOT EXISTS issue_categories (
  issue_id INTEGER NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  PRIMARY KEY (issue_id, category_id)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_issue_categories_category ON issue_categories(category_id, issue_id);
