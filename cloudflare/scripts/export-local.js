// 家庭内版のDBから、D1に取り込むSQLを作る。出力はパスワードのハッシュを含むので、取り込んだら消すこと。
import { DatabaseSync } from 'node:sqlite';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const path = (p) => fileURLToPath(new URL(p, import.meta.url));
const db = new DatabaseSync(path('../../data/okozukai.db'), { readOnly: true });
const lit = (v) => v === null ? 'NULL' : typeof v === 'number' ? String(v) : `'${String(v).replaceAll("'", "''")}'`;

const tables = {
  users: ['id', 'name', 'role', 'pw_salt', 'pw_hash', 'active', 'created_at'],
  tx: ['id', 'child_id', 'kind', 'amount', 'memo', 'date', 'created_by', 'created_at'],
  child_settings: ['child_id', 'goal_name', 'goal_amount'],
  logs: ['at', 'user_name', 'ip', 'action', 'detail'],
};
const lines = [];
for (const [table, cols] of Object.entries(tables)) {
  const rows = db.prepare(`SELECT ${cols.join(',')} FROM ${table}`).all();
  for (const r of rows) lines.push(`INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map((c) => lit(r[c])).join(',')});`);
  console.log(`${table}: ${rows.length}件`);
}
db.close();
writeFileSync(path('../../data/d1-import.sql'), lines.join('\n') + '\n');
