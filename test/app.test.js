import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server.js';

async function setup(nowDate = new Date(2026, 11, 2, 12)) {
  const clock = { d: nowDate };
  const app = createApp({ dbFile: ':memory:', now: () => clock.d });
  const port = await app.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  const client = () => {
    let cookie = '';
    return async (method, path, body) => {
      const res = await fetch(base + path, {
        method,
        headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const sc = res.headers.get('set-cookie');
      if (sc) cookie = sc.split(';')[0];
      return { status: res.status, body: await res.json() };
    };
  };
  return { app, clock, client };
}

test('初期設定→子供追加→ログイン→入出金のルール', async (t) => {
  const { app, client } = await setup();
  t.after(() => app.stop());
  const papa = client(), kid = client(), kid2 = client(), anon = client();

  assert.equal((await anon('GET', '/api/children')).status, 401);
  assert.equal((await papa('POST', '/api/setup', { name: 'パパ', password: 'short' })).status, 400);
  assert.equal((await papa('POST', '/api/setup', { name: 'パパ', password: 'papapapa1' })).status, 200);
  assert.equal((await anon('POST', '/api/setup', { name: 'x', password: 'xxxxxxxx' })).status, 403);

  assert.equal((await papa('POST', '/api/users', { name: 'あい', role: 'child', password: '1234' })).status, 200);
  assert.equal((await papa('POST', '/api/users', { name: 'まい', role: 'child', password: '5678' })).status, 200);
  assert.equal((await papa('POST', '/api/users', { name: 'あい', role: 'child', password: '1111' })).status, 400);
  const kids = (await papa('GET', '/api/children')).body;
  const [ai, mai] = kids;

  assert.equal((await kid('POST', '/api/login', { name: 'あい', password: 'wrong' })).status, 401);
  assert.equal((await kid('POST', '/api/login', { name: 'あい', password: '1234' })).status, 200);
  assert.equal((await kid2('POST', '/api/login', { name: 'まい', password: '5678' })).status, 200);

  // 子供は管理者APIや他人の情報にアクセスできない
  assert.equal((await kid('GET', '/api/users')).status, 403);
  assert.equal((await kid('GET', `/api/children/${mai.id}`)).status, 403);
  assert.equal((await kid('GET', '/api/children')).body.length, 1);

  // 親がお小遣いを渡す
  assert.equal((await papa('POST', `/api/children/${ai.id}/tx`, { kind: 'allowance', amount: 1000, date: '2026-12-02' })).status, 200);
  // 子供は allowance を作れない
  assert.equal((await kid('POST', `/api/children/${ai.id}/tx`, { kind: 'allowance', amount: 1000 })).status, 403);
  // 残高を超える支出は不可
  assert.equal((await kid('POST', `/api/children/${ai.id}/tx`, { kind: 'expense', amount: 1500, date: '2026-12-02' })).status, 400);
  const ok = await kid('POST', `/api/children/${ai.id}/tx`, { kind: 'expense', amount: 300, memo: 'おかし', date: '2026-12-02' });
  assert.equal(ok.status, 200);
  assert.equal((await kid('GET', `/api/children/${ai.id}`)).body.balance, 700);
  // 未来・古すぎる日付は不可
  assert.equal((await kid('POST', `/api/children/${ai.id}/tx`, { kind: 'income', amount: 10, date: '2026-12-03' })).status, 400);
  assert.equal((await kid('POST', `/api/children/${ai.id}/tx`, { kind: 'income', amount: 10, date: '2026-11-01' })).status, 400);
  // 負数・小数は不可
  assert.equal((await kid('POST', `/api/children/${ai.id}/tx`, { kind: 'income', amount: -5, date: '2026-12-02' })).status, 400);
  assert.equal((await kid('POST', `/api/children/${ai.id}/tx`, { kind: 'income', amount: 1.5, date: '2026-12-02' })).status, 400);

  // 自分の支出は取り消せる、親が付けた記録は取り消せない
  const detail = (await kid('GET', `/api/children/${ai.id}`)).body;
  const allowanceTx = detail.transactions.find((x) => x.kind === 'allowance');
  const expenseTx = detail.transactions.find((x) => x.kind === 'expense');
  assert.equal(allowanceTx.canDelete, false);
  assert.equal((await kid('DELETE', `/api/tx/${allowanceTx.id}`)).status, 403);
  assert.equal((await kid('DELETE', `/api/tx/${expenseTx.id}`)).status, 200);
  assert.equal((await kid2('DELETE', `/api/tx/${allowanceTx.id}`)).status, 403);

  // 停止したユーザーはログイン不可・既存セッションも無効
  await papa('PATCH', `/api/users/${ai.id}`, { active: false });
  assert.equal((await kid('GET', '/api/children')).status, 401);
  assert.equal((await client()('POST', '/api/login', { name: 'あい', password: '1234' })).status, 401);
});

test('ログイン失敗が続くとロックされる', async (t) => {
  const { app, client } = await setup();
  t.after(() => app.stop());
  const papa = client();
  await papa('POST', '/api/setup', { name: 'パパ', password: 'papapapa1' });
  const c = client();
  for (let i = 0; i < 5; i++) await c('POST', '/api/login', { name: 'パパ', password: 'x' });
  assert.equal((await c('POST', '/api/login', { name: 'パパ', password: 'papapapa1' })).status, 429);
});
