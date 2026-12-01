PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  recovery_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS sessions_user_id ON sessions(user_id);

CREATE TABLE IF NOT EXISTS groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  host_user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS group_members (
  group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  joined_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (group_id, user_id)
);
CREATE INDEX IF NOT EXISTS group_members_user_id ON group_members(user_id);

CREATE TABLE IF NOT EXISTS member_sharing (
  group_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (group_id, user_id),
  FOREIGN KEY (group_id, user_id) REFERENCES group_members(group_id, user_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS invites (
  code_hash TEXT PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  created_by TEXT NOT NULL REFERENCES users(id),
  expires_at TEXT NOT NULL,
  used_at TEXT,
  used_by TEXT REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS invites_group_id ON invites(group_id);

CREATE TABLE IF NOT EXISTS daily_goals (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  period TEXT NOT NULL CHECK (period IN ('day', 'week', 'month')),
  period_key TEXT NOT NULL,
  text TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (user_id, period, period_key)
);

CREATE TABLE IF NOT EXISTS timeline_records (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  activity_name TEXT NOT NULL,
  starts_at TEXT NOT NULL,
  ends_at TEXT NOT NULL,
  effective INTEGER NOT NULL DEFAULT 1 CHECK (effective IN (0, 1)),
  edited INTEGER NOT NULL DEFAULT 0 CHECK (edited IN (0, 1)),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK (ends_at > starts_at)
);
CREATE INDEX IF NOT EXISTS timeline_user_start ON timeline_records(user_id, starts_at);

CREATE TABLE IF NOT EXISTS deleted_timeline_records (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  record_id TEXT NOT NULL,
  deleted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (user_id, record_id)
);

CREATE TABLE IF NOT EXISTS activity_presence (
  user_id TEXT NOT NULL PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  activity_id TEXT NOT NULL,
  activity_name TEXT,
  starts_at TEXT NOT NULL,
  effective INTEGER NOT NULL CHECK (effective IN (0, 1)),
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS activity_mornings (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  activity_id TEXT NOT NULL,
  PRIMARY KEY (user_id, day)
);

CREATE TABLE IF NOT EXISTS likes (
  group_id TEXT NOT NULL,
  giver_id TEXT NOT NULL,
  receiver_id TEXT NOT NULL,
  day TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (group_id, giver_id, receiver_id, day),
  FOREIGN KEY (group_id, giver_id) REFERENCES group_members(group_id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (group_id, receiver_id) REFERENCES group_members(group_id, user_id) ON DELETE CASCADE,
  CHECK (giver_id <> receiver_id)
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  device_hash TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth_secret TEXT NOT NULL,
  reminder_time TEXT NOT NULL,
  timezone TEXT NOT NULL,
  reminder_enabled INTEGER NOT NULL DEFAULT 1 CHECK (reminder_enabled IN (0, 1)),
  activity_enabled INTEGER NOT NULL DEFAULT 0 CHECK (activity_enabled IN (0, 1)),
  last_sent_local_date TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS push_subscriptions_user_id ON push_subscriptions(user_id);

CREATE TABLE IF NOT EXISTS arc_milestones (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  milestone INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (user_id, day)
);

CREATE TABLE IF NOT EXISTS group_arc_rules (
  group_id TEXT PRIMARY KEY REFERENCES groups(id) ON DELETE CASCADE,
  goal_penalty_enabled INTEGER NOT NULL DEFAULT 1 CHECK (goal_penalty_enabled IN (0, 1)),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS group_events (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  created_by TEXT NOT NULL REFERENCES users(id),
  title TEXT NOT NULL,
  starts_at TEXT NOT NULL,
  ends_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK (ends_at > starts_at)
);
CREATE INDEX IF NOT EXISTS group_events_group_start ON group_events(group_id, starts_at, ends_at);

CREATE TABLE IF NOT EXISTS group_event_participants (
  event_id TEXT NOT NULL REFERENCES group_events(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  joined_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  left_at TEXT,
  PRIMARY KEY (event_id, user_id)
);
CREATE INDEX IF NOT EXISTS group_event_participants_user ON group_event_participants(user_id, event_id);
CREATE INDEX IF NOT EXISTS likes_receiver_day ON likes(receiver_id, day);

CREATE TRIGGER IF NOT EXISTS group_event_member_removed
AFTER DELETE ON group_members
BEGIN
  UPDATE group_event_participants
  SET left_at = CASE WHEN (
    SELECT ends_at FROM group_events WHERE id = group_event_participants.event_id
  ) < strftime('%Y-%m-%dT%H:%M:%fZ','now')
    THEN (SELECT ends_at FROM group_events WHERE id = group_event_participants.event_id)
    ELSE strftime('%Y-%m-%dT%H:%M:%fZ','now')
  END
  WHERE user_id = OLD.user_id
    AND event_id IN (SELECT id FROM group_events WHERE group_id = OLD.group_id)
    AND left_at IS NULL;
END;
