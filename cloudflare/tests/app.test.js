// PC内のD1で Worker を動かすテスト
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { unstable_startWorker } from 'wrangler';
import { execSync } from 'node:child_process';

const root = fileURLToPath(new URL('..', import.meta.url));
const state = fileURLToPath(new URL('../.wrangler/test-state', import.meta.url));
const CODE = 'test-family-code-123';

test('合言葉・ログイン・入出金のルール', async (t) => {
  rmSync(state, { recursive: true, force: true });
  execSync(`npx wrangler d1 migrations apply okozukai --local --persist-to "${state}"`, { cwd: root, stdio: 'pipe' });
  const worker = await unstable_startWorker({
    config: fileURLToPath(new URL('../wrangler.jsonc', import.meta.url)),
    bindings: { FAMILY_CODE: { type: 'plain_text', value: CODE } },
    dev: { persist: state, server: { port: 0 }, inspector: false, logLevel: 'error' },
  });
  t.after(() => worker.dispose());
  await worker.ready;
  const base = await worker.url;

  const client = () => {
    const jar = {};
    return async (method, path, body) => {
      const res = await fetch(new URL(path, base), {
        method,
        headers: { 'Content-Type': 'application/json', cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ') },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      for (const c of res.headers.getSetCookie()) {
        const [k, v] = c.split(';')[0].split('=');
        jar[k] = v;
      }
      return { status: res.status, body: await res.json() };
    };
  };
  const papa = client(), kid = client(), stranger = client();

  // 合言葉がないと何もできない
  assert.equal((await stranger('GET', '/api/state')).body.needsPasscode, true);
  assert.equal((await stranger('GET', '/api/login-names')).status, 401);
  assert.equal((await stranger('POST', '/api/setup', { name: 'x', password: 'xxxxxxxx' })).status, 401);
  assert.equal((await stranger('POST', '/api/login', { name: 'x', password: 'x' })).status, 401);
  for (let i = 0; i < 5; i++) await stranger('POST', '/api/family', { code: 'wrong' });
  assert.equal((await stranger('POST', '/api/family', { code: CODE })).status, 429);
  await stranger('GET', '/api/state');

  // 同じPCからなのでロックを避けるため、テストでは間違いの記録を消してから続ける
  execSync(`npx wrangler d1 execute okozukai --local --persist-to "${state}" --command "DELETE FROM fails"`, { cwd: root, stdio: 'pipe' });
  assert.equal((await papa('POST', '/api/family', { code: CODE })).status, 200);
  assert.equal((await papa('POST', '/api/setup', { name: 'パパ', password: 'papapapa1' })).status, 200);
  assert.equal((await papa('POST', '/api/setup', { name: 'y', password: 'yyyyyyyy' })).status, 403);
  assert.equal((await papa('POST', '/api/users', { name: 'こども', role: 'child', password: '1234' })).status, 200);
  const [child] = (await papa('GET', '/api/children')).body;

  await kid('POST', '/api/family', { code: CODE });
  assert.equal((await kid('POST', '/api/login', { name: 'こども', password: '1234' })).status, 200);
  assert.equal((await kid('GET', '/api/users')).status, 403);
  const url = `/api/children/${child.id}`;
  await papa('POST', `${url}/tx`, { kind: 'allowance', amount: 1000 });
  assert.equal((await kid('POST', `${url}/tx`, { kind: 'allowance', amount: 1 })).status, 403);
  assert.equal((await kid('POST', `${url}/tx`, { kind: 'expense', amount: 1500 })).status, 400);
  const spent = await kid('POST', `${url}/tx`, { kind: 'expense', amount: 300 });
  assert.equal(spent.status, 200);
  assert.equal((await kid('PUT', `${url}/settings`, { goal_name: '本', goal_amount: 900 })).status, 200);
  const detail = (await kid('GET', url)).body;
  assert.equal(detail.balance, 700);
  assert.equal(detail.settings.goal_name, '本');
  assert.equal((await kid('DELETE', `/api/tx/${detail.transactions.find((x) => x.kind === 'allowance').id}`)).status, 403);
  assert.equal((await kid('DELETE', `/api/tx/${spent.body.id}`)).status, 200);
});
