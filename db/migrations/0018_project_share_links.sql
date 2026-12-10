-- actor_id is a per-link suspended guest user that records the link's edits without being able to sign in.
CREATE TABLE IF NOT EXISTS project_share_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  password_hash TEXT,
  can_edit INTEGER NOT NULL DEFAULT 0,
  actor_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_project_share_links_project ON project_share_links(project_id);
--> statement-breakpoint
ALTER TABLE users ADD COLUMN is_share_link INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
-- 1 while the uploader has not put the file in public text.
ALTER TABLE attachments ADD COLUMN is_internal INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
-- Files from before the upload flag: internal when only their uploader's internal note cites them.
UPDATE attachments SET is_internal = 1
 WHERE issue_id IS NOT NULL
   AND EXISTS (SELECT 1 FROM issue_comments c WHERE c.issue_id = attachments.issue_id AND c.is_internal = 1
                AND c.created_by IS attachments.uploaded_by
                AND instr(c.content, '/api/attachments/' || attachments.id || '/download') > 0)
   AND NOT EXISTS (SELECT 1 FROM issue_comments c WHERE c.issue_id = attachments.issue_id AND c.is_internal = 0
                    AND instr(c.content, '/api/attachments/' || attachments.id || '/download') > 0)
   AND NOT EXISTS (SELECT 1 FROM issues i WHERE i.id = attachments.issue_id
                    AND instr(COALESCE(i.description, ''), '/api/attachments/' || attachments.id || '/download') > 0);
