import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../db.js';
import { createApp } from '../server.js';

test('以前のDBから自動入金の列を削除し、貯金目標は残す', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'okozukai-'));
  const file = join(dir, 'old.db');
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE child_settings (child_id INTEGER PRIMARY KEY,
    monthly_amount INTEGER NOT NULL DEFAULT 0, pay_day INTEGER NOT NULL DEFAULT 1, last_paid_month TEXT,
    goal_name TEXT NOT NULL DEFAULT '', goal_amount INTEGER NOT NULL DEFAULT 0);
    INSERT INTO child_settings VALUES (2, 500, 5, '2026-12', 'ゲーム', 3000);`);
  old.close();
  openDb(file).close();
  const db = openDb(file); // 2回目も問題なく開ける
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.deepEqual({ ...db.prepare('SELECT * FROM child_settings').get() }, { child_id: 2, goal_name: 'ゲーム', goal_amount: 3000 });
});

test('バックアップのファイルが作られる', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'okozukai-'));
  const app = createApp({ dbFile: join(dir, 'a.db'), now: () => new Date(2026, 11, 3, 12) });
  t.after(() => { app.db.close(); rmSync(dir, { recursive: true, force: true }); });
  app.backup();
  assert.ok(existsSync(join(dir, 'backup', 'okozukai-2026-12-03.db')));
});
