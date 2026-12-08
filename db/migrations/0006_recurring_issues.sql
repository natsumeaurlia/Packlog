-- Native recurring issues scheduled by Cloudflare Cron Triggers.
CREATE TABLE IF NOT EXISTS recurring_issues (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  summary_template TEXT NOT NULL,
  description_template TEXT NOT NULL DEFAULT '',
  issue_type_id INTEGER REFERENCES issue_types(id) ON DELETE SET NULL,
  priority_id INTEGER NOT NULL DEFAULT 3,
  assignee_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
  milestone_id INTEGER REFERENCES milestones(id) ON DELETE SET NULL,
  frequency TEXT NOT NULL CHECK (frequency IN ('daily', 'weekly', 'monthly')),
  interval_value INTEGER NOT NULL DEFAULT 1 CHECK (interval_value >= 1 AND interval_value <= 52),
  day_of_week INTEGER DEFAULT NULL CHECK (day_of_week IS NULL OR (day_of_week >= 0 AND day_of_week <= 6)),
  day_of_month INTEGER DEFAULT NULL CHECK (day_of_month IS NULL OR (day_of_month >= 1 AND day_of_month <= 31)),
  run_hour INTEGER NOT NULL DEFAULT 9 CHECK (run_hour >= 0 AND run_hour <= 23),
  timezone TEXT NOT NULL DEFAULT 'Asia/Tokyo',
  due_offset_days INTEGER DEFAULT NULL CHECK (due_offset_days IS NULL OR (due_offset_days >= 0 AND due_offset_days <= 365)),
  active INTEGER NOT NULL DEFAULT 1,
  next_run_at TEXT NOT NULL,
  last_run_at TEXT DEFAULT NULL,
  last_issue_key TEXT DEFAULT NULL,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_recurring_due ON recurring_issues(active, next_run_at);
CREATE INDEX IF NOT EXISTS idx_recurring_project ON recurring_issues(project_id);
