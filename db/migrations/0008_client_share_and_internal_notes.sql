-- Internal notes on issues, internal-only wikis, and login-less client share links.

ALTER TABLE issue_comments ADD COLUMN is_internal INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE issue_comments ADD COLUMN guest_author_name TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE wikis ADD COLUMN is_internal INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS issue_share_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  issue_id INTEGER NOT NULL UNIQUE REFERENCES issues(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  enabled INTEGER NOT NULL DEFAULT 1,
  allow_comments INTEGER NOT NULL DEFAULT 1,
  allow_approval INTEGER NOT NULL DEFAULT 1,
  approval_status TEXT NOT NULL DEFAULT 'pending' CHECK (approval_status IN ('pending', 'approved', 'changes_requested')),
  approved_by_name TEXT NOT NULL DEFAULT '',
  approved_at TEXT DEFAULT NULL,
  approval_note TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_issue_comments_issue_internal ON issue_comments(issue_id, is_internal, created_at ASC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_wikis_project_internal ON wikis(project_id, is_internal);
