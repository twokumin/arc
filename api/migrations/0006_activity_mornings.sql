CREATE TABLE IF NOT EXISTS activity_mornings (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  activity_id TEXT NOT NULL,
  PRIMARY KEY (user_id, day)
);
