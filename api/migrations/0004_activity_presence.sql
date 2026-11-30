CREATE TABLE IF NOT EXISTS activity_presence (
  user_id TEXT NOT NULL PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  activity_id TEXT NOT NULL,
  activity_name TEXT,
  starts_at TEXT NOT NULL,
  effective INTEGER NOT NULL CHECK (effective IN (0, 1)),
  expires_at TEXT NOT NULL
);
