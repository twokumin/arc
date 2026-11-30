ALTER TABLE push_subscriptions ADD COLUMN user_id TEXT REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE push_subscriptions ADD COLUMN reminder_enabled INTEGER NOT NULL DEFAULT 1 CHECK (reminder_enabled IN (0, 1));
ALTER TABLE push_subscriptions ADD COLUMN activity_enabled INTEGER NOT NULL DEFAULT 0 CHECK (activity_enabled IN (0, 1));
CREATE INDEX IF NOT EXISTS push_subscriptions_user_id ON push_subscriptions(user_id);

CREATE TABLE IF NOT EXISTS arc_milestones (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  milestone INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (user_id, day)
);
