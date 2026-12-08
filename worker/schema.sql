CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  from_number TEXT NOT NULL,
  name TEXT,
  type TEXT,
  text TEXT,
  received_at TEXT NOT NULL,
  replied_at TEXT
);

CREATE INDEX IF NOT EXISTS messages_from ON messages (from_number, received_at);
