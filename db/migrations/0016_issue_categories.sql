-- Several categories per issue. issues.category_id stays the primary one, and every issue that has it gets its row.
CREATE TABLE IF NOT EXISTS issue_categories (
  issue_id INTEGER NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  PRIMARY KEY (issue_id, category_id)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_issue_categories_category ON issue_categories(category_id, issue_id);
--> statement-breakpoint
INSERT OR IGNORE INTO issue_categories (issue_id, category_id)
SELECT id, category_id FROM issues WHERE category_id IS NOT NULL;
