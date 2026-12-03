import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function openDb(file) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS users (
      id         INTEGER PRIMARY KEY,
      name       TEXT NOT NULL UNIQUE,
      role       TEXT NOT NULL CHECK (role IN ('admin','child')),
      pw_salt    TEXT NOT NULL,
      pw_hash    TEXT NOT NULL,
      active     INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );

    -- amount は符号つき(収入は正、支出は負)。残高 = amount の合計
    CREATE TABLE IF NOT EXISTS tx (
      id         INTEGER PRIMARY KEY,
      child_id   INTEGER NOT NULL REFERENCES users(id),
      kind       TEXT NOT NULL CHECK (kind IN ('allowance','income','expense','adjust')),
      amount     INTEGER NOT NULL CHECK (amount <> 0),
      memo       TEXT NOT NULL DEFAULT '',
      date       TEXT NOT NULL,
      created_by INTEGER NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );
    CREATE INDEX IF NOT EXISTS tx_child_date ON tx(child_id, date);

    CREATE TABLE IF NOT EXISTS child_settings (
      child_id        INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      goal_name       TEXT NOT NULL DEFAULT '',
      goal_amount     INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS logs (
      id        INTEGER PRIMARY KEY,
      at        TEXT NOT NULL DEFAULT (datetime('now','localtime')),
      user_name TEXT NOT NULL,
      ip        TEXT NOT NULL,
      action    TEXT NOT NULL,
      detail    TEXT NOT NULL DEFAULT ''
    );
  `);

  // 廃止した自動入金の列を、以前のDBから削除する
  const columns = db.prepare('PRAGMA table_info(child_settings)').all().map((c) => c.name);
  for (const name of ['monthly_amount', 'pay_day', 'last_paid_month']) {
    if (columns.includes(name)) db.exec(`ALTER TABLE child_settings DROP COLUMN ${name}`);
  }
  return db;
}
