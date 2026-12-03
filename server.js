import http from 'node:http';
import crypto from 'node:crypto';
import { readFileSync, existsSync, readdirSync, unlinkSync, mkdirSync } from 'node:fs';
import { join, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';

const ROOT = dirname(fileURLToPath(import.meta.url));
const PUBLIC = join(ROOT, 'public');
const SESSION_DAYS = 30;
const CHILD_EDIT_DAYS = 7;       // 子供が日付を遡れる/取り消せる日数
const MAX_AMOUNT = 1_000_000;
const BACKUP_KEEP = 3;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (m) => new HttpError(400, m);
const forbidden = () => new HttpError(403, '権限がありません');

const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const ym = (d) => ymd(d).slice(0, 7);

function hashPassword(pw, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(pw, salt, 32).toString('hex') };
}
function checkPassword(pw, salt, hash) {
  const a = Buffer.from(crypto.scryptSync(pw, salt, 32).toString('hex'));
  const b = Buffer.from(hash);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

function isPrivateIp(addr = '') {
  const a = addr.replace(/^::ffff:/, '');
  if (a === '::1' || /^127\./.test(a)) return true;
  if (/^10\./.test(a) || /^192\.168\./.test(a) || /^169\.254\./.test(a)) return true;
  const m = a.match(/^172\.(\d+)\./);
  if (m && +m[1] >= 16 && +m[1] <= 31) return true;
  return /^(fc|fd|fe80)/i.test(a);
}

export function createApp({ dbFile = join(ROOT, 'data', 'okozukai.db'), now = () => new Date() } = {}) {
  const db = openDb(dbFile);
  const q = (sql) => db.prepare(sql);

  // ---------- ログ ----------
  const logStmt = q('INSERT INTO logs (user_name, ip, action, detail) VALUES (?,?,?,?)');
  const log = (ctx, action, detail = '') => logStmt.run(ctx.user?.name ?? '(未ログイン)', ctx.ip, action, detail);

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
  function cleanAmount(v, { signed = false } = {}) {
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
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || isNaN(new Date(s + 'T00:00:00'))) throw bad('日付が正しくありません');
    const today = ymd(now());
    if (s > today) throw bad('未来の日付は入力できません');
    if (user.role === 'child') {
      const min = new Date(now()); min.setDate(min.getDate() - CHILD_EDIT_DAYS);
      if (s < ymd(min)) throw bad(`日付は${CHILD_EDIT_DAYS}日前までです`);
    }
    return s;
  }

  // ---------- ユーザー ----------
  const getUser = (id) => q('SELECT id, name, role, active FROM users WHERE id=?').get(id);
  const getChild = (id) => {
    const u = getUser(Number(id));
    if (!u || u.role !== 'child') throw new HttpError(404, '見つかりません');
    return u;
  };
  const balanceOf = (id) => q('SELECT COALESCE(SUM(amount),0) AS b FROM tx WHERE child_id=?').get(id).b;
  const ensureSettings = (id) => q('INSERT OR IGNORE INTO child_settings (child_id) VALUES (?)').run(id);

  function canAccessChild(user, childId) {
    return user.role === 'admin' || user.id === childId;
  }

  // ---------- バックアップ ----------
  function backup() {
    if (dbFile === ':memory:') return;
    const dir = join(dirname(dbFile), 'backup');
    const today = ymd(now());
    const name = `okozukai-${today}.db`;
    mkdirSync(dir, { recursive: true });
    if (existsSync(join(dir, name))) return;
    try {
      db.exec(`VACUUM INTO '${join(dir, name).replace(/'/g, "''")}'`);
    } catch (e) {
      console.error('バックアップに失敗しました:', e.message);
      return;
    }
    const files = readdirSync(dir).filter((f) => /^okozukai-.*\.db$/.test(f)).sort().reverse();
    for (const f of files.slice(BACKUP_KEEP)) unlinkSync(join(dir, f));
  }

  // ---------- 認証 ----------
  const fails = new Map(); // ip|name -> {n, until}
  function login(ctx, body) {
    const name = String(body.name ?? '');
    const key = `${ctx.ip}|${name}`;
    const f = fails.get(key);
    if (f && f.until > Date.now()) throw new HttpError(429, '何度も間違えました。しばらくしてからやり直してください');
    const u = q('SELECT * FROM users WHERE name=? AND active=1').get(name);
    const ok = u && checkPassword(String(body.password ?? ''), u.pw_salt, u.pw_hash);
    if (!ok) {
      const n = (f?.n ?? 0) + 1;
      fails.set(key, { n, until: n >= 5 ? Date.now() + 5 * 60_000 : 0 });
      if (n >= 5) fails.set(key, { n: 0, until: Date.now() + 5 * 60_000 });
      ctx.user = null;
      log(ctx, 'ログイン失敗', name);
      throw new HttpError(401, '名前かパスワードが違います');
    }
    fails.delete(key);
    const token = crypto.randomBytes(32).toString('hex');
    q('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
    q('INSERT INTO sessions (token_hash,user_id,expires_at) VALUES (?,?,?)')
      .run(sha(token), u.id, Date.now() + SESSION_DAYS * 86_400_000);
    ctx.user = u;
    log(ctx, 'ログイン');
    ctx.setCookie = `sid=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_DAYS * 86400}`;
    return { id: u.id, name: u.name, role: u.role };
  }

  function sessionUser(req) {
    const m = /(?:^|;\s*)sid=([0-9a-f]{64})/.exec(req.headers.cookie ?? '');
    if (!m) return null;
    const row = q(`SELECT u.id, u.name, u.role FROM sessions s JOIN users u ON u.id=s.user_id
                   WHERE s.token_hash=? AND s.expires_at>? AND u.active=1`).get(sha(m[1]), Date.now());
    return row ?? null;
  }

  // ---------- 取引 ----------
  function txView(t, user) {
    const mine = t.created_by === user.id;
    const recent = t.date >= (() => { const d = new Date(now()); d.setDate(d.getDate() - CHILD_EDIT_DAYS); return ymd(d); })();
    const canDelete = user.role === 'admin' ||
      (mine && ['income', 'expense'].includes(t.kind) && recent);
    return { id: t.id, kind: t.kind, amount: t.amount, memo: t.memo, date: t.date, by: t.by_name, canDelete };
  }

  function childDetail(user, childId) {
    const c = getChild(childId);
    if (!canAccessChild(user, c.id)) throw forbidden();
    ensureSettings(c.id);
    const settings = q('SELECT goal_name, goal_amount FROM child_settings WHERE child_id=?').get(c.id);
    const txs = q(`SELECT t.*, u.name AS by_name FROM tx t JOIN users u ON u.id=t.created_by
                   WHERE t.child_id=? ORDER BY t.date DESC, t.id DESC LIMIT 300`).all(c.id)
      .map((t) => txView(t, user));
    const months = q(`SELECT substr(date,1,7) AS month,
                        SUM(CASE WHEN amount>0 THEN amount ELSE 0 END) AS income,
                        -SUM(CASE WHEN amount<0 THEN amount ELSE 0 END) AS expense
                      FROM tx WHERE child_id=? GROUP BY month ORDER BY month DESC LIMIT 12`).all(c.id);
    return { id: c.id, name: c.name, balance: balanceOf(c.id), settings, transactions: txs, months };
  }

  function addTx(ctx, childId, body) {
    const user = ctx.user;
    const c = getChild(childId);
    if (!c.active) throw bad('このアカウントは停止中です');
    if (!canAccessChild(user, c.id)) throw forbidden();
    const kind = String(body.kind);
    const allowed = user.role === 'admin' ? ['allowance', 'income', 'expense', 'adjust'] : ['income', 'expense'];
    if (!allowed.includes(kind)) throw forbidden();
    let amount = cleanAmount(body.amount, { signed: kind === 'adjust' });
    if (kind === 'expense') amount = -amount;
    const date = cleanDate(body.date ?? ymd(now()), user);
    const memo = cleanMemo(body.memo);
    if (kind === 'adjust' && !memo) throw bad('調整にはメモ(理由)を入力してください');
    if (balanceOf(c.id) + amount < 0) throw bad('残高が足りません');
    const r = q('INSERT INTO tx (child_id,kind,amount,memo,date,created_by) VALUES (?,?,?,?,?,?)')
      .run(c.id, kind, amount, memo, date, user.id);
    log(ctx, '取引の追加', `${c.name} ${kind} ${amount}円 ${date} ${memo}`);
    return { id: Number(r.lastInsertRowid) };
  }

  function deleteTx(ctx, id) {
    const user = ctx.user;
    const t = q('SELECT * FROM tx WHERE id=?').get(id);
    if (!t) throw new HttpError(404, '見つかりません');
    const view = txView({ ...t, by_name: '' }, user);
    if (!canAccessChild(user, t.child_id) || !view.canDelete) throw forbidden();
    if (user.role !== 'admin' && balanceOf(t.child_id) - t.amount < 0) throw bad('取り消すと残高がマイナスになります');
    q('DELETE FROM tx WHERE id=?').run(id);
    log(ctx, '取引の取消', `child=${t.child_id} ${t.kind} ${t.amount}円 ${t.date} ${t.memo}`);
    return { ok: true };
  }

  function saveSettings(ctx, childId, body) {
    const user = ctx.user;
    const c = getChild(childId);
    if (!canAccessChild(user, c.id)) throw forbidden();
    ensureSettings(c.id);
    if ('goal_name' in body || 'goal_amount' in body) {
      const goalName = cleanMemo(body.goal_name);
      const goalAmount = Number(body.goal_amount ?? 0);
      if (!Number.isInteger(goalAmount) || goalAmount < 0 || goalAmount > MAX_AMOUNT * 10) throw bad('目標金額が正しくありません');
      q('UPDATE child_settings SET goal_name=?, goal_amount=? WHERE child_id=?').run(goalName, goalAmount, c.id);
      log(ctx, '貯金目標の変更', `${c.name} ${goalName} ${goalAmount}円`);
    }
    return { ok: true };
  }

  // ---------- ルーティング ----------
  const routes = [];
  const route = (method, pattern, opts, fn) => routes.push({ method, re: new RegExp(`^${pattern}$`), ...opts, fn });

  route('GET', '/api/state', { auth: false }, (ctx) => ({
    needsSetup: q('SELECT COUNT(*) AS n FROM users').get().n === 0,
    me: ctx.user ? { id: ctx.user.id, name: ctx.user.name, role: ctx.user.role } : null,
  }));

  route('GET', '/api/login-names', { auth: false }, () =>
    q('SELECT name, role FROM users WHERE active=1 ORDER BY role, id').all());

  route('POST', '/api/setup', { auth: false }, (ctx, body) => {
    if (q('SELECT COUNT(*) AS n FROM users').get().n > 0) throw forbidden();
    const name = cleanName(body.name);
    const { salt, hash } = hashPassword(cleanPassword(body.password, 'admin'));
    q('INSERT INTO users (name,role,pw_salt,pw_hash) VALUES (?,?,?,?)').run(name, 'admin', salt, hash);
    return login(ctx, { name, password: body.password });
  });

  route('POST', '/api/login', { auth: false }, (ctx, body) => login(ctx, body));

  route('POST', '/api/logout', {}, (ctx, _b, req) => {
    const m = /(?:^|;\s*)sid=([0-9a-f]{64})/.exec(req.headers.cookie ?? '');
    if (m) q('DELETE FROM sessions WHERE token_hash=?').run(sha(m[1]));
    log(ctx, 'ログアウト');
    ctx.setCookie = 'sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0';
    return { ok: true };
  });

  route('POST', '/api/password', {}, (ctx, body) => {
    const u = q('SELECT * FROM users WHERE id=?').get(ctx.user.id);
    if (!checkPassword(String(body.current ?? ''), u.pw_salt, u.pw_hash)) throw bad('今のパスワードが違います');
    const { salt, hash } = hashPassword(cleanPassword(body.password, u.role));
    q('UPDATE users SET pw_salt=?, pw_hash=? WHERE id=?').run(salt, hash, u.id);
    log(ctx, 'パスワード変更');
    return { ok: true };
  });

  route('GET', '/api/children', {}, (ctx) => {
    const rows = ctx.user.role === 'admin'
      ? q("SELECT id, name FROM users WHERE role='child' AND active=1 ORDER BY id").all()
      : [{ id: ctx.user.id, name: ctx.user.name }];
    return rows.map((r) => ({ ...r, balance: balanceOf(r.id) }));
  });

  route('GET', '/api/children/(\\d+)', {}, (ctx, _b, _r, m) => childDetail(ctx.user, Number(m[1])));
  route('POST', '/api/children/(\\d+)/tx', {}, (ctx, b, _r, m) => addTx(ctx, Number(m[1]), b));
  route('PUT', '/api/children/(\\d+)/settings', {}, (ctx, b, _r, m) => saveSettings(ctx, Number(m[1]), b));
  route('DELETE', '/api/tx/(\\d+)', {}, (ctx, _b, _r, m) => deleteTx(ctx, Number(m[1])));

  route('GET', '/api/users', { admin: true }, () =>
    q('SELECT id, name, role, active FROM users ORDER BY role, id').all());

  route('POST', '/api/users', { admin: true }, (ctx, b) => {
    const role = b.role === 'admin' ? 'admin' : 'child';
    const name = cleanName(b.name);
    const { salt, hash } = hashPassword(cleanPassword(b.password, role));
    try {
      const r = q('INSERT INTO users (name,role,pw_salt,pw_hash) VALUES (?,?,?,?)').run(name, role, salt, hash);
      if (role === 'child') ensureSettings(Number(r.lastInsertRowid));
    } catch (e) {
      if (/UNIQUE/.test(String(e.message))) throw bad('その名前はすでに使われています');
      throw e;
    }
    log(ctx, 'ユーザー追加', `${name} (${role})`);
    return { ok: true };
  });

  route('PATCH', '/api/users/(\\d+)', { admin: true }, (ctx, b, _r, m) => {
    const u = q('SELECT * FROM users WHERE id=?').get(Number(m[1]));
    if (!u) throw new HttpError(404, '見つかりません');
    if (b.password !== undefined) {
      const { salt, hash } = hashPassword(cleanPassword(b.password, u.role));
      q('UPDATE users SET pw_salt=?, pw_hash=? WHERE id=?').run(salt, hash, u.id);
      q('DELETE FROM sessions WHERE user_id=?').run(u.id);
      log(ctx, 'パスワード再設定', u.name);
    }
    if (b.active !== undefined) {
      if (u.id === ctx.user.id) throw bad('自分自身は停止できません');
      q('UPDATE users SET active=? WHERE id=?').run(b.active ? 1 : 0, u.id);
      if (!b.active) q('DELETE FROM sessions WHERE user_id=?').run(u.id);
      log(ctx, b.active ? 'ユーザー再開' : 'ユーザー停止', u.name);
    }
    if (b.name !== undefined) {
      const name = cleanName(b.name);
      try { q('UPDATE users SET name=? WHERE id=?').run(name, u.id); }
      catch { throw bad('その名前はすでに使われています'); }
      log(ctx, '名前変更', `${u.name} → ${name}`);
    }
    return { ok: true };
  });

  route('GET', '/api/logs', { admin: true }, () =>
    q('SELECT at, user_name, ip, action, detail FROM logs ORDER BY id DESC LIMIT 100').all());

  // ---------- HTTP ----------
  const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
  const SEC = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
  };

  function readBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0; const chunks = [];
      req.on('data', (c) => { size += c.length; if (size > 10_000) { reject(new HttpError(413, '大きすぎます')); req.destroy(); } else chunks.push(c); });
      req.on('end', () => {
        if (!chunks.length) return resolve({});
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(bad('JSONが正しくありません')); }
      });
      req.on('error', reject);
    });
  }

  async function handler(req, res) {
    const ip = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
    const send = (status, obj, headers = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SEC, ...headers });
      res.end(JSON.stringify(obj));
    };
    if (!isPrivateIp(ip)) return send(403, { error: '家庭内ネットワークからのみ利用できます' });

    const url = new URL(req.url, 'http://x');
    if (!url.pathname.startsWith('/api/')) {
      if (req.method !== 'GET') return send(405, { error: 'method' });
      const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      const file = join(PUBLIC, rel);
      if (!file.startsWith(PUBLIC + '\\') && !file.startsWith(PUBLIC + '/')) return send(404, { error: 'not found' });
      if (!existsSync(file) || !MIME[extname(file)]) return send(404, { error: 'not found' });
      res.writeHead(200, { 'Content-Type': MIME[extname(file)], 'Cache-Control': 'no-cache', ...SEC });
      return res.end(readFileSync(file));
    }

    const ctx = { ip, user: sessionUser(req), setCookie: null };
    try {
      const r = routes.find((x) => x.method === req.method && x.re.test(url.pathname));
      if (!r) throw new HttpError(404, '見つかりません');
      if (req.method !== 'GET' && !String(req.headers['content-type'] ?? '').startsWith('application/json') && req.method !== 'DELETE') {
        throw bad('Content-Type が正しくありません');
      }
      if (r.auth !== false && !ctx.user) throw new HttpError(401, 'ログインしてください');
      if (r.admin && ctx.user.role !== 'admin') throw forbidden();
      const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readBody(req) : {};
      const out = r.fn(ctx, body, req, url.pathname.match(r.re));
      send(200, out, ctx.setCookie ? { 'Set-Cookie': ctx.setCookie } : {});
    } catch (e) {
      if (e instanceof HttpError) return send(e.status, { error: e.message });
      console.error(e);
      send(500, { error: 'サーバーでエラーが起きました' });
    }
  }

  const server = http.createServer((req, res) => { handler(req, res).catch((e) => { console.error(e); res.destroy(); }); });
  const tick = () => { try { backup(); } catch (e) { console.error(e); } };
  let timer = null;
  return {
    server, db, backup,
    start(port, host = '0.0.0.0') {
      tick();
      timer = setInterval(tick, 3_600_000);
      timer.unref();
      return new Promise((r) => server.listen(port, host, () => r(server.address().port)));
    },
    stop() { clearInterval(timer); return new Promise((r) => server.close(() => { db.close(); r(); })); },
  };
}

if (import.meta.main) {
  const port = Number(process.env.PORT ?? 3100);
  const app = createApp();
  app.start(port).then((p) => console.log(`おこづかい帳: http://127.0.0.1:${p}  (この黒い画面を閉じると停止します)`));
}
