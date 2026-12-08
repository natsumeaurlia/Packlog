-- Multiple assignees, reviewers, and explicit ball holder per issue

CREATE TABLE IF NOT EXISTS issue_assignees (
  issue_id INTEGER NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('assignee', 'reviewer')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (issue_id, user_id, role)
);

CREATE INDEX IF NOT EXISTS idx_issue_assignees_user ON issue_assignees(user_id, role, issue_id);

CREATE TABLE IF NOT EXISTS issue_ball_holders (
  issue_id INTEGER PRIMARY KEY REFERENCES issues(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_issue_ball_holders_user ON issue_ball_holders(user_id);

-- Backfill existing primary assignees from issues.assignee_id
INSERT OR IGNORE INTO issue_assignees (issue_id, user_id, role)
SELECT id, assignee_id, 'assignee'
FROM issues
WHERE assignee_id IS NOT NULL;
