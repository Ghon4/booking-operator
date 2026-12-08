CREATE TABLE IF NOT EXISTS updates (
  id TEXT PRIMARY KEY,
  received_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS conversations (
  chat_id TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  data TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS leads (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  name TEXT,
  name_source TEXT,
  device TEXT,
  area TEXT,
  slot TEXT,
  slot_iso TEXT,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  notified_at TEXT,
  nudged_at TEXT,
  reminded_at TEXT,
  calendar_event_id TEXT
);

CREATE INDEX IF NOT EXISTS leads_status ON leads (status, created_at);
