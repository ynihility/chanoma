// Service Worker（sw.js）の振る舞いのテスト。ブラウザの代わりに、控え（caches）と通信（fetch）を偽物にして動かす。
// 実行: node --test
// このテストは、本物のブラウザで入れられるか・電波なしで開けるかは確かめない（Chrome の開発者ツールで目で確かめる）
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const SOURCE = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
const ORIGIN = 'https://chanoma.example';

// 偽の控え。URL（検索の文字を含む）ごとに応答を持つ
function fakeCaches() {
  const stores = new Map();
  const open = async (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const store = stores.get(name);
    const keyOf = (req) => (typeof req === 'string' ? new URL(req, ORIGIN).href : req.url);
    return {
      addAll: async (list) => {
        for (const p of list) store.set(keyOf(p), new Response(`cached ${p}`));
      },
      put: async (req, res) => {
        store.set(keyOf(req), res);
      },
      match: async (req, opts = {}) => {
        const want = new URL(keyOf(req));
        for (const [k, v] of store) {
          const u = new URL(k);
          if (u.pathname === want.pathname && (opts.ignoreSearch || u.search === want.search)) return v.clone();
        }
        return undefined;
      },
    };
  };
  return {
    stores,
    open,
    keys: async () => [...stores.keys()],
    delete: async (name) => stores.delete(name),
  };
}

// sw.js を偽の環境で読み込み、登録された受け口（install・activate・fetch）を返す
function load({ online = true } = {}) {
  const handlers = {};
  const caches = fakeCaches();
  const fetched = [];
  const context = {
    self: { location: { origin: ORIGIN }, addEventListener: (type, fn) => (handlers[type] = fn) },
    caches,
    URL,
    Response,
    fetch: async (req) => {
      fetched.push(req.url ?? String(req));
      if (!state.online) throw new TypeError('Failed to fetch');
      return new Response(`network ${req.url}`);
    },
  };
  const state = { online };
  vm.runInNewContext(SOURCE, context);
  // fetch の受け口を呼び、respondWith に渡された応答を返す（触らなかったときは null）
  const dispatch = async (url, { method = 'GET', mode = 'cors' } = {}) => {
    let responded = null;
    handlers.fetch({ request: { url: new URL(url, ORIGIN).href, method, mode }, respondWith: (p) => (responded = p) });
    return responded ? await responded : null;
  };
  const run = async (type) => {
    let wait;
    handlers[type]({ waitUntil: (p) => (wait = p) });
    await wait;
  };
  return { caches, fetched, state, dispatch, run };
}

test('入れるとき: 画面のファイルを控え、/api/ は控えない', async () => {
  const sw = load();
  await sw.run('install');
  const store = sw.caches.stores.get('chanoma-v1');
  assert.ok(store.has(`${ORIGIN}/`));
  assert.ok(store.has(`${ORIGIN}/app.js`));
  assert.ok([...store.keys()].every((k) => !k.includes('/api/')));
});

test('動き出すとき: 古い名前の控えを捨てる', async () => {
  const sw = load();
  await sw.caches.open('chanoma-v0');
  await sw.run('install');
  await sw.run('activate');
  assert.deepEqual(await sw.caches.keys(), ['chanoma-v1']);
});

test('つながるとき: 画面のファイルはサーバーから取る（控えを先に使わない）', async () => {
  const sw = load();
  await sw.run('install');
  const res = await sw.dispatch('/app.js');
  assert.equal(await res.text(), `network ${ORIGIN}/app.js`);
});

test('電波がないとき: 画面のファイルは控えで開き、招待リンクの形でも開ける', async () => {
  const sw = load();
  await sw.run('install');
  sw.state.online = false;
  assert.equal(await (await sw.dispatch('/app.js')).text(), 'cached /app.js');
  assert.equal(await (await sw.dispatch('/?from=home', { mode: 'navigate' })).text(), 'cached /');
});

test('/api/ と、GET 以外と、ほかのサイトへの通信には触らない', async () => {
  const sw = load();
  assert.equal(await sw.dispatch('/api/room/abc'), null);
  assert.equal(await sw.dispatch('/api/room', { method: 'POST' }), null);
  assert.equal(await sw.dispatch('/app.js', { method: 'POST' }), null);
  assert.equal(await sw.dispatch('https://example.com/x.js'), null);
});

test('フォント: 控えにあれば、サーバーに取りに行かない', async () => {
  const sw = load();
  const first = await sw.dispatch('/fonts/DotGothic16-Regular.ttf');
  assert.match(await first.text(), /^network /);
  const before = sw.fetched.length;
  await sw.dispatch('/fonts/DotGothic16-Regular.ttf');
  assert.equal(sw.fetched.length, before);
});

// 通知の受け口を試すための読み込み。開いている画面（windows）を偽物にする
function loadPush(windows = []) {
  const handlers = {};
  const shown = [];
  const opened = [];
  const context = {
    self: {
      location: { origin: ORIGIN },
      addEventListener: (type, fn) => (handlers[type] = fn),
      registration: { showNotification: async (title, opts) => shown.push({ title, opts }) },
    },
    clients: {
      matchAll: async () => windows,
      openWindow: async (url) => opened.push(url),
    },
    caches: fakeCaches(),
    URL,
    Response,
    fetch: async () => new Response(''),
  };
  vm.runInNewContext(SOURCE, context);
  // 受け口を呼び、waitUntil に渡された約束を待つ（渡されなければ null を返す）
  const fire = async (type, extra = {}) => {
    let wait = null;
    handlers[type]({ waitUntil: (p) => (wait = p), ...extra });
    if (wait) await wait;
    return wait;
  };
  return { shown, opened, fire };
}

test('通知が届いたら: 決まった文の通知を、waitUntil の中で出す（届いた中身は使わない）', async () => {
  const sw = loadPush();
  const wait = await sw.fire('push', { data: { text: () => 'ほかの文' } });
  assert.ok(wait);
  assert.equal(sw.shown.length, 1);
  assert.equal(sw.shown[0].title, 'ちゃのま');
  assert.equal(sw.shown[0].opts.body, '今夜の番組ができました');
  assert.equal(sw.shown[0].opts.icon, '/icon-192.png');
  assert.equal(sw.shown[0].opts.tag, 'chanoma-program');
});

test('通知を押したら: 開いている画面を前に出す。なければ / を開く。ほかのサイトの画面は使わない', async () => {
  let closed = 0;
  const notification = { close: () => closed++ };
  let focused = 0;
  const mine = { url: `${ORIGIN}/#x`, focus: async () => focused++ };
  const a = loadPush([{ url: 'https://other.example/', focus: async () => assert.fail('ほかのサイト') }, mine]);
  await a.fire('notificationclick', { notification });
  assert.equal(closed, 1);
  assert.equal(focused, 1);
  assert.deepEqual(a.opened, []);
  const b = loadPush([]);
  await b.fire('notificationclick', { notification });
  assert.deepEqual(b.opened, ['/']);
});
