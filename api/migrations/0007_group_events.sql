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
