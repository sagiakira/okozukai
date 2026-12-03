// おこづかい帳(Cloudflare Workers + D1 版)。ルールは家庭内版の ../../server.js と同じ。
import crypto from 'node:crypto';

const SESSION_DAYS = 30;
const FAMILY_DAYS = 400;         // ブラウザのCookie期限の上限
const FAMILY_CODE_MIN = 12;
const CHILD_EDIT_DAYS = 7;
const MAX_AMOUNT = 1_000_000;
const MAX_FAILS = 5;
const LOCK_MS = 5 * 60_000;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (m) => new HttpError(400, m);
const forbidden = () => new HttpError(403, '権限がありません');
const notFound = () => new HttpError(404, '見つかりません');

// サーバーは協定世界時で動くので、日本時間に直して数える
const ymd = (t = Date.now()) => new Date(t + 9 * 3_600_000).toISOString().slice(0, 10);
const daysAgo = (n) => ymd(Date.now() - n * 86_400_000);

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const scrypt = (pw, salt) => crypto.scryptSync(pw, salt, 32).toString('hex');
const same = (a, b) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return { salt, hash: scrypt(pw, salt) };
}

// ---------- DB ----------
const stmt = (ctx, sql, args) => ctx.db.prepare(sql).bind(...args);
const one = (ctx, sql, ...args) => stmt(ctx, sql, args).first();
const all = async (ctx, sql, ...args) => (await stmt(ctx, sql, args).all()).results;
const run = async (ctx, sql, ...args) => (await stmt(ctx, sql, args).run()).meta;
const log = (ctx, action, detail = '') =>
  run(ctx, 'INSERT INTO logs (user_name, ip, action, detail) VALUES (?,?,?,?)',
    ctx.user?.name ?? '(未ログイン)', ctx.ip, action, detail);

// ---------- 検証 ----------
function cleanName(v) {
  const s = String(v ?? '').trim();
  if (!s || s.length > 20) throw bad('名前は1〜20文字で入力してください');
  return s;
}
function cleanPassword(v, role) {
  const s = String(v ?? '');
  const min = role === 'admin' ? 8 : 4;
  if (s.length < min || s.length > 72) throw bad(`パスワードは${min}文字以上にしてください`);
  return s;
}
function cleanAmount(v, signed) {
  const n = Number(v);
  if (!Number.isInteger(n) || n === 0 || Math.abs(n) > MAX_AMOUNT || (!signed && n < 0)) {
    throw bad(`金額は1〜${MAX_AMOUNT.toLocaleString('ja-JP')}の整数で入力してください`);
  }
  return n;
}
function cleanMemo(v) {
  const s = String(v ?? '').trim();
  if (s.length > 60) throw bad('メモは60文字までです');
  return s;
}
function cleanDate(v, user) {
  const s = String(v ?? '');
  const t = Date.parse(`${s}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== s) {
    throw bad('日付が正しくありません');
  }
  if (s > ymd()) throw bad('未来の日付は入力できません');
  if (user.role === 'child' && s < daysAgo(CHILD_EDIT_DAYS)) throw bad(`日付は${CHILD_EDIT_DAYS}日前までです`);
  return s;
}

// ---------- 間違いの回数制限 ----------
async function checkLock(ctx, key) {
  const f = await one(ctx, 'SELECT until FROM fails WHERE key=?', key);
  if (f && f.until > Date.now()) throw new HttpError(429, '何度も間違えました。しばらくしてからやり直してください');
}
// 失敗を1回数える。MAX_FAILS 回目でロックして数え直す
const addFail = (ctx, key) => run(ctx,
  `INSERT INTO fails (key, n, until) VALUES (?1, 1, 0)
   ON CONFLICT(key) DO UPDATE SET
     until = CASE WHEN n + 1 >= ?2 THEN ?3 ELSE 0 END,
     n = CASE WHEN n + 1 >= ?2 THEN 0 ELSE n + 1 END`,
  key, MAX_FAILS, Date.now() + LOCK_MS);
const clearFail = (ctx, key) => run(ctx, 'DELETE FROM fails WHERE key=?', key);

// ---------- Cookie ----------
const readCookie = (ctx, name) =>
  new RegExp(`(?:^|;\\s*)${name}=([0-9a-f]{64})`).exec(ctx.request.headers.get('Cookie') ?? '')?.[1];
function setCookie(ctx, name, value, maxAge) {
  const secure = ctx.url.protocol === 'https:' ? '; Secure' : '';
  ctx.cookies.push(`${name}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure}`);
}

// ---------- 家族の合言葉 ----------
function familyToken(ctx) {
  const code = ctx.env.FAMILY_CODE ?? '';
  if (code.length < FAMILY_CODE_MIN) return null; // 未設定なら誰も通さない
  return crypto.createHmac('sha256', code).update('okozukai-family').digest('hex');
}
function hasFamily(ctx) {
  const expected = familyToken(ctx), got = readCookie(ctx, 'family');
  return Boolean(expected && got && same(got, expected));
}
async function enterFamily(ctx, body) {
  const token = familyToken(ctx);
  if (!token) throw new HttpError(503, `合言葉(FAMILY_CODE、${FAMILY_CODE_MIN}文字以上)がまだ設定されていません`);
  const key = `family|${ctx.ip}`;
  await checkLock(ctx, key);
  if (!same(sha(String(body.code ?? '')), sha(ctx.env.FAMILY_CODE))) {
    await addFail(ctx, key);
    await log(ctx, '合言葉の間違い');
    throw new HttpError(401, '合言葉が違います');
  }
  await clearFail(ctx, key);
  await log(ctx, '端末の追加');
  setCookie(ctx, 'family', token, FAMILY_DAYS * 86400);
  return { ok: true };
}

// ---------- 認証 ----------
async function sessionUser(ctx) {
  const token = readCookie(ctx, 'sid');
  if (!token) return null;
  return one(ctx, `SELECT u.id, u.name, u.role FROM sessions s JOIN users u ON u.id=s.user_id
                   WHERE s.token_hash=? AND s.expires_at>? AND u.active=1`, sha(token), Date.now());
}
async function login(ctx, body) {
  const name = String(body.name ?? '').slice(0, 20);
  const key = `login|${ctx.ip}|${name}`;
  await checkLock(ctx, key);
  const u = await one(ctx, 'SELECT * FROM users WHERE name=? AND active=1', name);
  const ok = u && same(scrypt(String(body.password ?? ''), u.pw_salt), u.pw_hash);
  if (!ok) {
    await addFail(ctx, key);
    ctx.user = null;
    await log(ctx, 'ログイン失敗', name);
    throw new HttpError(401, '名前かパスワードが違います');
  }
  await clearFail(ctx, key);
  const token = crypto.randomBytes(32).toString('hex');
  await run(ctx, 'DELETE FROM sessions WHERE expires_at < ?', Date.now());
  await run(ctx, 'INSERT INTO sessions (token_hash,user_id,expires_at) VALUES (?,?,?)',
    sha(token), u.id, Date.now() + SESSION_DAYS * 86_400_000);
  ctx.user = u;
  await log(ctx, 'ログイン');
  setCookie(ctx, 'sid', token, SESSION_DAYS * 86400);
  return { id: u.id, name: u.name, role: u.role };
}

// ---------- 取引 ----------
const balanceOf = async (ctx, id) =>
  (await one(ctx, 'SELECT COALESCE(SUM(amount),0) AS b FROM tx WHERE child_id=?', id)).b;
async function getChild(ctx, id) {
  const u = await one(ctx, 'SELECT id, name, role, active FROM users WHERE id=?', Number(id));
  if (!u || u.role !== 'child') throw notFound();
  if (ctx.user.role !== 'admin' && ctx.user.id !== u.id) throw forbidden();
  return u;
}
const canDelete = (t, user) => user.role === 'admin' ||
  (t.child_id === user.id && t.created_by === user.id &&
    ['income', 'expense'].includes(t.kind) && t.date >= daysAgo(CHILD_EDIT_DAYS));

async function childDetail(ctx, id) {
  const c = await getChild(ctx, id);
  const settings = await one(ctx, 'SELECT goal_name, goal_amount FROM child_settings WHERE child_id=?', c.id)
    ?? { goal_name: '', goal_amount: 0 };
  const rows = await all(ctx, `SELECT t.*, u.name AS by_name FROM tx t JOIN users u ON u.id=t.created_by
                               WHERE t.child_id=? ORDER BY t.date DESC, t.id DESC LIMIT 300`, c.id);
  const transactions = rows.map((t) => ({
    id: t.id, kind: t.kind, amount: t.amount, memo: t.memo, date: t.date, by: t.by_name, canDelete: canDelete(t, ctx.user),
  }));
  return { id: c.id, name: c.name, balance: await balanceOf(ctx, c.id), settings, transactions };
}

async function addTx(ctx, id, body) {
  const c = await getChild(ctx, id);
  if (!c.active) throw bad('このアカウントは停止中です');
  const kind = String(body.kind);
  const allowed = ctx.user.role === 'admin' ? ['allowance', 'income', 'expense', 'adjust'] : ['income', 'expense'];
  if (!allowed.includes(kind)) throw forbidden();
  let amount = cleanAmount(body.amount, kind === 'adjust');
  if (kind === 'expense') amount = -amount;
  const date = cleanDate(body.date ?? ymd(), ctx.user);
  const memo = cleanMemo(body.memo);
  if (kind === 'adjust' && !memo) throw bad('調整にはメモ(理由)を入力してください');
  // 残高の確認と追加を1つのSQLにして、同時の操作で残高がマイナスにならないようにする
  const meta = await run(ctx,
    `INSERT INTO tx (child_id,kind,amount,memo,date,created_by)
     SELECT ?1,?2,?3,?4,?5,?6 WHERE (SELECT COALESCE(SUM(amount),0) FROM tx WHERE child_id=?1) + ?3 >= 0`,
    c.id, kind, amount, memo, date, ctx.user.id);
  if (!meta.changes) throw bad('残高が足りません');
  await log(ctx, '取引の追加', `${c.name} ${kind} ${amount}円 ${date} ${memo}`);
  return { id: meta.last_row_id };
}

async function deleteTx(ctx, id) {
  const t = await one(ctx, 'SELECT * FROM tx WHERE id=?', Number(id));
  if (!t) throw notFound();
  if (!canDelete(t, ctx.user)) throw forbidden();
  const meta = await run(ctx,
    `DELETE FROM tx WHERE id=?1 AND
     (?2 = 1 OR (SELECT COALESCE(SUM(amount),0) FROM tx WHERE child_id=?3) - ?4 >= 0)`,
    t.id, ctx.user.role === 'admin' ? 1 : 0, t.child_id, t.amount);
  if (!meta.changes) throw bad('取り消すと残高がマイナスになります');
  await log(ctx, '取引の取消', `child=${t.child_id} ${t.kind} ${t.amount}円 ${t.date} ${t.memo}`);
  return { ok: true };
}

async function saveSettings(ctx, id, body) {
  const c = await getChild(ctx, id);
  const name = cleanMemo(body.goal_name);
  const amount = Number(body.goal_amount ?? 0);
  if (!Number.isInteger(amount) || amount < 0 || amount > MAX_AMOUNT * 10) throw bad('目標金額が正しくありません');
  await run(ctx, `INSERT INTO child_settings (child_id, goal_name, goal_amount) VALUES (?,?,?)
                  ON CONFLICT(child_id) DO UPDATE SET goal_name=excluded.goal_name, goal_amount=excluded.goal_amount`,
    c.id, name, amount);
  await log(ctx, '貯金目標の変更', `${c.name} ${name} ${amount}円`);
  return { ok: true };
}

// ---------- ルーティング ----------
// open: 合言葉なしで呼べる / anon: ログインなしで呼べる(合言葉は必要)
const routes = [];
const route = (method, pattern, opts, fn) => routes.push({ method, re: new RegExp(`^${pattern}$`), ...opts, fn });
const userCount = async (ctx) => (await one(ctx, 'SELECT COUNT(*) AS n FROM users')).n;

route('GET', '/api/state', { open: true }, async (ctx) => {
  if (!hasFamily(ctx)) return { needsPasscode: true, me: null };
  const u = ctx.user;
  return { needsSetup: await userCount(ctx) === 0, me: u ? { id: u.id, name: u.name, role: u.role } : null };
});
route('POST', '/api/family', { open: true }, (ctx, body) => enterFamily(ctx, body));
route('GET', '/api/login-names', { anon: true }, (ctx) =>
  all(ctx, 'SELECT name, role FROM users WHERE active=1 ORDER BY role, id'));

route('POST', '/api/setup', { anon: true }, async (ctx, body) => {
  const name = cleanName(body.name);
  const { salt, hash } = hashPassword(cleanPassword(body.password, 'admin'));
  const meta = await run(ctx, `INSERT INTO users (name,role,pw_salt,pw_hash)
    SELECT ?,'admin',?,? WHERE NOT EXISTS (SELECT 1 FROM users)`, name, salt, hash);
  if (!meta.changes) throw forbidden();
  return login(ctx, { name, password: body.password });
});
route('POST', '/api/login', { anon: true }, (ctx, body) => login(ctx, body));

route('POST', '/api/logout', {}, async (ctx) => {
  await run(ctx, 'DELETE FROM sessions WHERE token_hash=?', sha(readCookie(ctx, 'sid')));
  await log(ctx, 'ログアウト');
  setCookie(ctx, 'sid', '', 0);
  return { ok: true };
});

route('POST', '/api/password', {}, async (ctx, body) => {
  const u = await one(ctx, 'SELECT * FROM users WHERE id=?', ctx.user.id);
  const key = `password|${u.id}`;
  await checkLock(ctx, key);
  if (!same(scrypt(String(body.current ?? ''), u.pw_salt), u.pw_hash)) {
    await addFail(ctx, key);
    throw bad('今のパスワードが違います');
  }
  const { salt, hash } = hashPassword(cleanPassword(body.password, u.role));
  await run(ctx, 'UPDATE users SET pw_salt=?, pw_hash=? WHERE id=?', salt, hash, u.id);
  await log(ctx, 'パスワード変更');
  return { ok: true };
});

route('GET', '/api/children', {}, async (ctx) => {
  const rows = ctx.user.role === 'admin'
    ? await all(ctx, "SELECT id, name FROM users WHERE role='child' AND active=1 ORDER BY id")
    : [{ id: ctx.user.id, name: ctx.user.name }];
  return Promise.all(rows.map(async (r) => ({ ...r, balance: await balanceOf(ctx, r.id) })));
});
route('GET', '/api/children/(\\d+)', {}, (ctx, _b, m) => childDetail(ctx, m[1]));
route('POST', '/api/children/(\\d+)/tx', {}, (ctx, b, m) => addTx(ctx, m[1], b));
route('PUT', '/api/children/(\\d+)/settings', {}, (ctx, b, m) => saveSettings(ctx, m[1], b));
route('DELETE', '/api/tx/(\\d+)', {}, (ctx, _b, m) => deleteTx(ctx, m[1]));

route('GET', '/api/users', { admin: true }, (ctx) =>
  all(ctx, 'SELECT id, name, role, active FROM users ORDER BY role, id'));

route('POST', '/api/users', { admin: true }, async (ctx, b) => {
  const role = b.role === 'admin' ? 'admin' : 'child';
  const name = cleanName(b.name);
  const { salt, hash } = hashPassword(cleanPassword(b.password, role));
  try {
    await run(ctx, 'INSERT INTO users (name,role,pw_salt,pw_hash) VALUES (?,?,?,?)', name, role, salt, hash);
  } catch (e) {
    if (/UNIQUE/.test(String(e.message))) throw bad('その名前はすでに使われています');
    throw e;
  }
  await log(ctx, 'ユーザー追加', `${name} (${role})`);
  return { ok: true };
});

route('PATCH', '/api/users/(\\d+)', { admin: true }, async (ctx, b, m) => {
  const u = await one(ctx, 'SELECT * FROM users WHERE id=?', Number(m[1]));
  if (!u) throw notFound();
  if (b.password !== undefined) {
    const { salt, hash } = hashPassword(cleanPassword(b.password, u.role));
    await run(ctx, 'UPDATE users SET pw_salt=?, pw_hash=? WHERE id=?', salt, hash, u.id);
    await run(ctx, 'DELETE FROM sessions WHERE user_id=?', u.id);
    await log(ctx, 'パスワード再設定', u.name);
  }
  if (b.active !== undefined) {
    if (u.id === ctx.user.id) throw bad('自分自身は停止できません');
    await run(ctx, 'UPDATE users SET active=? WHERE id=?', b.active ? 1 : 0, u.id);
    if (!b.active) await run(ctx, 'DELETE FROM sessions WHERE user_id=?', u.id);
    await log(ctx, b.active ? 'ユーザー再開' : 'ユーザー停止', u.name);
  }
  return { ok: true };
});

route('GET', '/api/logs', { admin: true }, (ctx) =>
  all(ctx, 'SELECT at, user_name, ip, action, detail FROM logs ORDER BY id DESC LIMIT 100'));

// ---------- HTTP ----------
const SEC = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex',
  'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
};
function json(data, status = 200, cookies = []) {
  const headers = new Headers({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SEC });
  for (const c of cookies) headers.append('Set-Cookie', c);
  return new Response(JSON.stringify(data), { status, headers });
}
async function readBody(request) {
  if (!(request.headers.get('Content-Type') ?? '').startsWith('application/json')) throw bad('Content-Type が正しくありません');
  const text = await request.text();
  if (text.length > 10_000) throw new HttpError(413, '大きすぎます');
  try {
    const data = JSON.parse(text || '{}');
    if (data && typeof data === 'object') return data;
  } catch { /* 下でエラーにする */ }
  throw bad('JSONが正しくありません');
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) {
      if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'method' }, 405);
      const asset = await env.ASSETS.fetch(new URL(url.pathname === '/' ? '/index.html' : url.pathname, url));
      const res = new Response(asset.body, asset);
      for (const [k, v] of Object.entries(SEC)) res.headers.set(k, v);
      return res;
    }
    const ctx = { request, env, url, db: env.DB, ip: request.headers.get('CF-Connecting-IP') ?? '-', user: null, cookies: [] };
    try {
      const r = routes.find((x) => x.method === request.method && x.re.test(url.pathname));
      if (!r) throw notFound();
      if (!r.open && !hasFamily(ctx)) throw new HttpError(401, '合言葉を入力してください');
      if (hasFamily(ctx)) ctx.user = await sessionUser(ctx);
      if (!r.open && !r.anon && !ctx.user) throw new HttpError(401, 'ログインしてください');
      if (r.admin && ctx.user.role !== 'admin') throw forbidden();
      const body = ['POST', 'PUT', 'PATCH'].includes(request.method) ? await readBody(request) : {};
      return json(await r.fn(ctx, body, url.pathname.match(r.re)), 200, ctx.cookies);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      console.error(e);
      return json({ error: 'サーバーでエラーが起きました' }, 500);
    }
  },
};
