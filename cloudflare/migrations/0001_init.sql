CREATE TABLE users (
  id         INTEGER PRIMARY KEY,
  name       TEXT NOT NULL UNIQUE,
  role       TEXT NOT NULL CHECK (role IN ('admin','child')),
  pw_salt    TEXT NOT NULL,
  pw_hash    TEXT NOT NULL,
  active     INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now','+9 hours'))
);
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE TABLE tx (
  id         INTEGER PRIMARY KEY,
  child_id   INTEGER NOT NULL REFERENCES users(id),
  kind       TEXT NOT NULL CHECK (kind IN ('allowance','income','expense','adjust')),
  amount     INTEGER NOT NULL CHECK (amount <> 0),
  memo       TEXT NOT NULL DEFAULT '',
  date       TEXT NOT NULL,
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now','+9 hours'))
);
CREATE INDEX tx_child_date ON tx(child_id, date);
CREATE TABLE child_settings (
  child_id    INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  goal_name   TEXT NOT NULL DEFAULT '',
  goal_amount INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE logs (
  id        INTEGER PRIMARY KEY,
  at        TEXT NOT NULL DEFAULT (datetime('now','+9 hours')),
  user_name TEXT NOT NULL,
  ip        TEXT NOT NULL,
  action    TEXT NOT NULL,
  detail    TEXT NOT NULL DEFAULT ''
);
-- パスワードや合言葉を間違えた回数
CREATE TABLE fails (
  key   TEXT PRIMARY KEY,
  n     INTEGER NOT NULL,
  until INTEGER NOT NULL
);
