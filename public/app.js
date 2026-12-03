// 画面はすべて textContent で組み立てる(HTMLを直接差し込まない)
const $app = document.getElementById('app');
const $top = document.getElementById('top');
const $nav = document.getElementById('nav');
const $toast = document.getElementById('toast');

let me = null;

// 配列・false/null を取り除いてから描画する
const show = (...nodes) => $app.replaceChildren(...nodes.flat(Infinity).filter((x) => x != null && x !== false));

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else if (v !== false && v != null) el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

const yen = (n) => `${n < 0 ? '-' : ''}¥${Math.abs(n).toLocaleString('ja-JP')}`;
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const KIND = { allowance: 'お小遣い', income: 'もらった', expense: '使った', adjust: '調整' };

let toastTimer;
function toast(msg, err = false) {
  $toast.textContent = msg;
  $toast.className = 'show' + (err ? ' err' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($toast.className = ''), 2800);
}

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && me) { me = null; await boot(); }
    throw new Error(data.error ?? 'エラーが起きました');
  }
  return data;
}

// フォーム送信の共通処理: エラーは toast に出す
const submit = (fn) => async (e) => {
  e.preventDefault();
  const btn = e.target.querySelector('button.primary');
  if (btn) btn.disabled = true;
  try { await fn(new FormData(e.target), e.target); }
  catch (err) { toast(err.message, true); }
  finally { if (btn) btn.disabled = false; }
};

function field(label, name, attrs = {}) {
  return [h('label', { for: name }, label), h('input', { id: name, name, ...attrs })];
}

// ---------- ログイン / 初期設定 ----------
async function viewLogin() {
  const names = await api('GET', '/api/login-names');
  const form = h('form', { class: 'card', hidden: true, onsubmit: submit(async (fd) => {
    await api('POST', '/api/login', { name: fd.get('name'), password: fd.get('password') });
    await boot();
  }) });
  const pick = (n) => {
    form.hidden = false;
    form.replaceChildren(
      h('h2', {}, `${n.name} さん`),
      h('input', { type: 'hidden', name: 'name', value: n.name }),
      ...field(n.role === 'admin' ? 'パスワード' : 'ひみつの番号(パスワード)', 'password', { type: 'password', autocomplete: 'current-password', required: true }),
      h('div', { class: 'row', style: 'margin-top:12px' }, h('button', { class: 'primary big' }, 'ログイン')),
    );
    form.querySelector('#password').focus();
  };
  show(
    h('h1', {}, 'だれですか?'),
    h('div', { class: 'names' }, names.map((n) => h('button', { onclick: () => pick(n) }, (n.role === 'admin' ? '👤 ' : '🧒 ') + n.name))),
    form,
  );
}

// インターネット公開版だけで使う: 端末ごとに最初の1回、家族の合言葉を入れる
function viewPasscode() {
  show(
    h('h1', {}, '家族の合言葉'),
    h('form', { class: 'card', onsubmit: submit(async (fd) => {
      await api('POST', '/api/family', { code: fd.get('code') });
      await boot();
    }) },
      ...field('合言葉', 'code', { type: 'password', required: true, autocomplete: 'off' }),
      h('div', { class: 'row', style: 'margin-top:12px' }, h('button', { class: 'primary big' }, '決定')),
    ),
  );
}

function viewSetup() {
  show(
    h('h1', {}, 'はじめの設定'),
    h('p', { class: 'sub' }, '最初に管理者(パパかママ)のアカウントを作ります。子供やもう一人の管理者は、あとから「ユーザー」画面で追加できます。'),
    h('form', { class: 'card', onsubmit: submit(async (fd) => {
      await api('POST', '/api/setup', { name: fd.get('name'), password: fd.get('password') });
      await boot();
    }) },
      ...field('名前', 'name', { required: true, maxlength: 20, placeholder: 'パパ' }),
      ...field('パスワード(8文字以上)', 'password', { type: 'password', required: true, minlength: 8, autocomplete: 'new-password' }),
      h('div', { class: 'row', style: 'margin-top:12px' }, h('button', { class: 'primary big' }, '作成してはじめる')),
    ),
  );
}

// ---------- ホーム(管理者) ----------
async function viewHome() {
  const kids = await api('GET', '/api/children');
  show(
    h('h1', {}, 'こどもたち'),
    kids.length === 0 && h('p', { class: 'sub' }, 'まだ子供のアカウントがありません。「ユーザー」から追加してください。'),
    kids.map((k) => h('a', { class: 'card row btn', href: `#/child/${k.id}`, style: 'display:flex' },
      h('span', { class: 'grow' }, '🧒 ', k.name),
      h('strong', {}, yen(k.balance)))),
  );
}

// ---------- 子供の画面(管理者も同じ画面を見る) ----------
async function viewChild(id) {
  const d = await api('GET', `/api/children/${id}`);
  const isAdmin = me.role === 'admin';
  const reload = () => viewChild(id);

  const addForm = (kind) => h('form', { class: 'card', onsubmit: submit(async (fd) => {
    await api('POST', `/api/children/${id}/tx`, { kind: fd.get('kind') ?? kind, amount: fd.get('amount'), memo: fd.get('memo'), date: fd.get('date') });
    toast('記録しました');
    await reload();
  }) },
    kind === 'admin' && [
      h('label', {}, 'しゅるい'),
      h('select', { name: 'kind' },
        h('option', { value: 'allowance' }, 'お小遣いを渡す'),
        h('option', { value: 'income' }, 'もらった(お年玉など)'),
        h('option', { value: 'expense' }, '使った'),
        h('option', { value: 'adjust' }, '調整(マイナスも可)')),
    ],
    ...field('金額(円)', 'amount', { type: 'number', inputmode: 'numeric', required: true, step: 1 }),
    ...field('メモ', 'memo', { maxlength: 60, placeholder: kind === 'expense' ? 'おかし、ノートなど' : '' }),
    ...field('日付', 'date', { type: 'date', value: today(), max: today(), required: true }),
    h('div', { class: 'row', style: 'margin-top:12px' },
      h('button', { class: 'primary big' }, '記録する'),
      h('button', { type: 'button', class: 'big', onclick: () => form.replaceChildren() }, 'やめる')),
  );

  const form = h('div');
  const open = (kind) => form.replaceChildren(addForm(kind));

  const g = d.settings;
  const pct = g.goal_amount > 0 ? Math.min(100, Math.floor((d.balance / g.goal_amount) * 100)) : 0;

  const goalCard = h('div', { class: 'card' },
    g.goal_amount > 0
      ? [h('div', { class: 'row' }, h('strong', { class: 'grow' }, `🎯 ${g.goal_name || '貯金目標'}`), h('span', {}, `${yen(Math.max(d.balance, 0))} / ${yen(g.goal_amount)}`)),
         h('div', { class: 'bar' }, h('i', { style: `width:${pct}%` })),
         h('div', { class: 'sub' }, pct >= 100 ? '目標たっせい! 🎉' : `あと ${yen(g.goal_amount - d.balance)}`)]
      : h('div', { class: 'sub' }, '🎯 貯金の目標を決めよう'),
    h('details', {}, h('summary', { class: 'sub' }, '目標を変更'),
      h('form', { onsubmit: submit(async (fd) => {
        await api('PUT', `/api/children/${id}/settings`, { goal_name: fd.get('goal_name'), goal_amount: fd.get('goal_amount') || 0 });
        toast('保存しました'); await reload();
      }) },
        ...field('ほしいもの', 'goal_name', { value: g.goal_name, maxlength: 60 }),
        ...field('金額(円) 0で目標なし', 'goal_amount', { type: 'number', min: 0, value: g.goal_amount }),
        h('div', { style: 'margin-top:10px' }, h('button', { class: 'primary' }, '保存')))),
  );

  const LIMIT = 10;
  const row = (t) => h('div', { class: 'tx' },
    h('div', { class: 'meta' },
      h('div', {}, h('span', { class: 'badge' }, KIND[t.kind]), t.memo),
      h('div', { class: 'sub' }, `${t.date.replace(/-/g, '/')} ・ ${t.by}`)),
    h('div', { class: `amt ${t.amount > 0 ? 'plus' : 'minus'}` }, (t.amount > 0 ? '+' : '') + yen(t.amount)),
    t.canDelete && h('button', { class: 'small danger', onclick: async () => {
      if (!confirm('この記録を取り消しますか?')) return;
      try { await api('DELETE', `/api/tx/${t.id}`); toast('取り消しました'); await reload(); }
      catch (err) { toast(err.message, true); }
    } }, '取消'));

  const list = h('div', { class: 'card' }, d.transactions.slice(0, LIMIT).map(row));
  const more = d.transactions.length > LIMIT && h('button', { style: 'width:100%', onclick: (e) => {
    list.replaceChildren(...d.transactions.map(row));
    e.target.remove();
  } }, `もっと見る(全${d.transactions.length}件)`);
  const history = [
    h('h2', {}, `取引明細(最新${Math.min(LIMIT, d.transactions.length)}件)`),
    d.transactions.length ? [list, more] : h('p', { class: 'sub' }, 'まだ記録がありません'),
  ];

  show(
    isAdmin && h('a', { href: '#/', class: 'sub' }, '← こどもたち'),
    h('h1', {}, `${d.name} さん`),
    h('div', { class: 'card balance' }, h('div', { class: 'label' }, 'いまのお金'), h('div', { class: 'num' }, yen(d.balance))),
    h('div', { class: 'row', style: 'margin-bottom:12px' },
      isAdmin
        ? h('button', { class: 'primary big', onclick: () => open('admin') }, '＋ 記録する')
        : [h('button', { class: 'primary big', onclick: () => open('income') }, '＋ もらった'),
           h('button', { class: 'big', onclick: () => open('expense') }, '－ 使った')]),
    form,
    goalCard,
    history,
  );
}

// ---------- ユーザー管理 ----------
async function viewUsers() {
  const users = await api('GET', '/api/users');
  show(
    h('h1', {}, 'ユーザー'),
    h('div', { class: 'card' }, users.map((u) => h('div', { class: 'tx' },
      h('div', { class: 'meta' }, (u.role === 'admin' ? '👤 ' : '🧒 ') + u.name, !u.active && h('span', { class: 'badge' }, '停止中')),
      h('button', { class: 'small', onclick: async () => {
        const pw = prompt(`${u.name} さんの新しいパスワード(${u.role === 'admin' ? '8' : '4'}文字以上)`);
        if (!pw) return;
        try { await api('PATCH', `/api/users/${u.id}`, { password: pw }); toast('変更しました'); } catch (e) { toast(e.message, true); }
      } }, 'パスワード'),
      u.id !== me.id && h('button', { class: 'small', onclick: async () => {
        try { await api('PATCH', `/api/users/${u.id}`, { active: !u.active }); await viewUsers(); } catch (e) { toast(e.message, true); }
      } }, u.active ? '停止' : '再開')))),
    h('h2', {}, 'ユーザーを追加'),
    h('form', { class: 'card', onsubmit: submit(async (fd, f) => {
      await api('POST', '/api/users', { name: fd.get('name'), role: fd.get('role'), password: fd.get('password') });
      toast('追加しました'); await viewUsers();
    }) },
      h('label', {}, 'しゅるい'),
      h('select', { name: 'role' }, h('option', { value: 'child' }, '子供'), h('option', { value: 'admin' }, '管理者(パパ・ママ)')),
      ...field('名前', 'name', { required: true, maxlength: 20 }),
      ...field('パスワード(子供4文字以上 / 管理者8文字以上)', 'password', { type: 'password', required: true, autocomplete: 'new-password' }),
      h('div', { style: 'margin-top:12px' }, h('button', { class: 'primary' }, '追加'))),
  );
}

async function viewLogs() {
  const logs = await api('GET', '/api/logs');
  show(
    h('h1', {}, '操作ログ'),
    h('div', { class: 'card', style: 'overflow-x:auto' }, h('table', {},
      h('tr', {}, ['日時', '人', '操作', '内容'].map((x) => h('th', {}, x))),
      logs.map((l) => h('tr', {}, h('td', {}, l.at.slice(5, 16)), h('td', {}, l.user_name), h('td', {}, l.action), h('td', {}, l.detail))))),
  );
}

function viewPassword() {
  show(
    h('h1', {}, 'パスワードを変える'),
    h('form', { class: 'card', onsubmit: submit(async (fd, f) => {
      await api('POST', '/api/password', { current: fd.get('current'), password: fd.get('password') });
      f.reset(); toast('変更しました');
    }) },
      ...field('今のパスワード', 'current', { type: 'password', required: true, autocomplete: 'current-password' }),
      ...field(`新しいパスワード(${me.role === 'admin' ? 8 : 4}文字以上)`, 'password', { type: 'password', required: true, autocomplete: 'new-password' }),
      h('div', { style: 'margin-top:12px' }, h('button', { class: 'primary' }, '変更'))),
  );
}

// ---------- ルーター ----------
function renderNav() {
  $top.hidden = !me;
  if (!me) return;
  $nav.replaceChildren(...[
    me.role === 'admin' && h('a', { href: '#/users' }, 'ユーザー'),
    me.role === 'admin' && h('a', { href: '#/logs' }, 'ログ'),
    h('a', { href: '#/password' }, me.name),
    h('button', { onclick: async () => { await api('POST', '/api/logout', {}); me = null; location.hash = '#/'; await boot(); } }, 'ログアウト'),
  ].filter(Boolean));
}

async function route() {
  if (!me) return;
  const hash = location.hash || '#/';
  try {
    let m;
    if ((m = hash.match(/^#\/child\/(\d+)$/)) && me.role === 'admin') await viewChild(Number(m[1]));
    else if (hash === '#/users' && me.role === 'admin') await viewUsers();
    else if (hash === '#/logs' && me.role === 'admin') await viewLogs();
    else if (hash === '#/password') viewPassword();
    else if (me.role === 'admin') await viewHome();
    else await viewChild(me.id);
  } catch (e) { toast(e.message, true); }
}

async function boot() {
  const s = await api('GET', '/api/state');
  me = s.me;
  renderNav();
  if (s.needsPasscode) return viewPasscode();
  if (s.needsSetup) return viewSetup();
  if (!me) return viewLogin();
  await route();
}

addEventListener('hashchange', route);
boot().catch((e) => show(h('p', {}, 'つながりません: ' + e.message)));
