// 部屋の保存先（Supabase）のテスト。偽の Supabase（PostgREST の窓口の形をまねたローカルのサーバー）を立てて、
// 起動し直しても部屋が残るか、コードの作り直し、送れないときの動き、止めるときに保存を送り切るかを確かめる。
// 本物の Supabase にも、本物の Claude API にも触れない。実行: node --test
// このテストは、本物の Supabase の権限（RLS や関数）が SQL どおりに効くかまでは確かめない（supabase/schema.sql を本物で流して確かめる）
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkSupabaseConfig, openSupabaseStore } from '../supabase-store.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const DEVICE = sha(`supabase-test-${process.pid}`);
const KEY = 'sb_secret_FAKE_TEST_KEY_not_a_real_key_0123';
const A = { id: 'a1', who: 'おばあちゃん', topic: 'ごはん', headline: 'おいしかった', text: 'きょうは煮物を作った' };

async function freePort() {
  const s = http.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}
const listen = async (server) => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return server.address().port;
};

// 偽の Claude（番組を作る API）。投稿をそのまま1つずつコーナーにする
const NEWS = {
  feature: 'かぞくの一言特集',
  opening: 'こんばんは、テレ吉です。',
  segments: [{ corner: 'ひとこと', from: 'a1', host: 'ひとことのコーナーです。' }],
  lineup: [{ corner: 'ひとこと', reason: 'きょうのことを集めました' }],
  closing: 'また明日の夜7時にお会いしましょう。',
};
const claude = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(NEWS) }], usage: { output_tokens: 10 } }));
  });
});
const CLAUDE_PORT = await listen(claude);
test.after(() => claude.close());

// 偽の Supabase。表は Map で持つ。fail は「次の何回を失敗させるか」、delayMs は書き込みを遅らせる時間
function fakeSupabase() {
  const db = { rooms: new Map(), programs: new Map(), moves: new Map() };
  const state = { db, fail: 0, failRpc: 0, delayMs: 0, seen: [], badAuth: 0 };
  const pk = { rooms: (r) => r.code, programs: (r) => `${r.code}\u0000${r.date}`, moves: (r) => r.old };
  const filterOf = (url) => [...url.searchParams].filter(([k]) => !['select', 'order', 'limit', 'offset', 'on_conflict'].includes(k)).map(([k, v]) => [k, v.replace(/^eq\./, '')]);
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const url = new URL(req.url, 'http://x');
      state.seen.push({ method: req.method, path: url.pathname, apikey: req.headers.apikey, authorization: req.headers.authorization });
      const send = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(body === undefined ? '' : JSON.stringify(body));
      };
      if (req.headers.apikey !== KEY) {
        state.badAuth++;
        return send(401, { message: 'Invalid API key' });
      }
      if (state.fail > 0) {
        state.fail--;
        return send(503, { message: 'unavailable' });
      }
      const raw = Buffer.concat(chunks).toString();
      // 本物の Postgres（jsonb）と同じように、組になっていないサロゲートと U+0000 は断る
      if (/\\u0000|\\ud[89a-f][0-9a-f]{2}/i.test(raw)) return send(400, { message: 'invalid input syntax for type json' });
      const body = raw ? JSON.parse(raw) : undefined;
      if (req.method !== 'GET' && state.delayMs) await wait(state.delayMs);
      const m = url.pathname.match(/^\/rest\/v1\/(rpc\/)?([a-z_]+)$/);
      if (!m) return send(404, {});
      const [, rpc, name] = m;
      if (rpc) {
        if (state.failRpc > 0) {
          state.failRpc--;
          return send(500, { message: 'rpc failed' });
        }
        if (name === 'chanoma_delete_room') {
          for (const [k, r] of db.programs) if (r.code === body.p_code) db.programs.delete(k);
          db.rooms.delete(body.p_code);
          for (const [k, r] of db.moves) if (r.code === body.p_code) db.moves.delete(k);
          return send(204);
        }
        if (name === 'chanoma_rename_room') {
          const room = db.rooms.get(body.p_old);
          if (room) {
            db.rooms.delete(body.p_old);
            db.rooms.set(body.p_new, { ...room, code: body.p_new });
          }
          for (const [k, r] of [...db.programs]) {
            if (r.code === body.p_old) {
              db.programs.delete(k);
              const moved = { ...r, code: body.p_new };
              db.programs.set(pk.programs(moved), moved);
            }
          }
          for (const r of db.moves.values()) if (r.code === body.p_old) r.code = body.p_new;
          db.moves.set(body.p_old, { old: body.p_old, code: body.p_new, at: body.p_at });
          return send(204);
        }
        return send(404, {});
      }
      const table = db[name];
      if (!table) return send(404, {});
      if (req.method === 'GET') {
        const limit = Number(url.searchParams.get('limit'));
        const offset = Number(url.searchParams.get('offset'));
        const rows = [...table.values()].sort((x, y) => (pk[name](x) < pk[name](y) ? -1 : 1));
        return send(200, rows.slice(offset, offset + limit));
      }
      if (req.method === 'POST') {
        assert.match(req.headers.prefer ?? '', /resolution=merge-duplicates/);
        for (const row of body) table.set(pk[name](row), structuredClone(row));
        return send(201);
      }
      if (req.method === 'DELETE') {
        const f = filterOf(url);
        for (const [k, r] of [...table]) if (f.every(([c, v]) => String(r[c]) === v)) table.delete(k);
        return send(204);
      }
      return send(405, {});
    });
  });
  return { server, state };
}

async function startApp(env) {
  const port = await freePort();
  const child = spawn('node', ['server.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env, CHANOMA_AI: '1',
      PORT: String(port),
      CHANOMA_API_BASE: `http://127.0.0.1:${CLAUDE_PORT}`,
      ANTHROPIC_API_KEY: 'FAKE_TEST_KEY_NOT_A_REAL_KEY',
      CHANOMA_ROOMS_PER_HOUR: '100000',
      CHANOMA_ROOMS_PER_IP_PER_DAY: '1000',
      CHANOMA_FAKE_NOW: '2026-11-05T03:00:00Z',
      CHANOMA_DB: '',
      CHANOMA_SUPABASE_TEST: '1',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const app = { child, log: '', base: `http://127.0.0.1:${port}` };
  child.stdout.on('data', (d) => (app.log += d));
  child.stderr.on('data', (d) => (app.log += d));
  const until = Date.now() + 10_000;
  while (!app.log.includes('待ち受けています')) {
    if (child.exitCode !== null) return app;
    if (Date.now() > until) {
      child.kill('SIGKILL');
      throw new Error(`起動しませんでした: ${app.log.slice(-400)}`);
    }
    await wait(30);
  }
  return app;
}
async function stopApp(app) {
  if (app.child.exitCode !== null) return;
  const done = new Promise((r) => app.child.once('exit', r));
  // Windows の kill は、SIGTERM を届けずにすぐ止める。並んでいる保存が届くのを待ってから止める
  if (process.platform === 'win32') await wait(500);
  app.child.kill();
  await done;
}
async function call(app, method, p, body) {
  const res = await fetch(app.base + p, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), 'x-chanoma-device': DEVICE },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}
const newRoom = async (app) => (await call(app, 'POST', '/api/room', { device: DEVICE })).json.code;
const sendPost = (app, code, post) => call(app, 'POST', `/api/room/${code}/posts`, { post, device: DEVICE });

async function withSupabase(fn) {
  const fake = fakeSupabase();
  const port = await listen(fake.server);
  try {
    await fn(fake.state, { CHANOMA_SUPABASE_URL: `http://127.0.0.1:${port}`, CHANOMA_SUPABASE_SECRET_KEY: KEY });
  } finally {
    await new Promise((r) => fake.server.close(r));
  }
}
// 並んでいる書き込みが届くまで待つ（偽の Supabase の中身を見て確かめる）
async function until(check, ms = 3000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('待っても、そうなりませんでした');
    await wait(20);
  }
}

test('Supabase に置くと、起動し直しても部屋・投稿・番組・本棚が残り、鍵は apikey のヘッダーだけで送る', async () => {
  await withSupabase(async (state, env) => {
    let app = await startApp(env);
    let code;
    try {
      code = await newRoom(app);
      assert.equal((await sendPost(app, code, A)).status, 200);
      assert.equal((await call(app, 'POST', `/api/room/${code}/news`, {})).status, 200);
      assert.equal((await call(app, 'PUT', `/api/room/${code}/shelf/2026-11-04`, { news: NEWS, posts: [A], madeAt: 1_800_000_000_000 })).status, 200);
    } finally {
      await stopApp(app);
    }
    assert.equal(state.db.rooms.size, 1);
    assert.equal(state.db.programs.size, 2);
    app = await startApp(env);
    try {
      assert.match(app.log, /部屋を 1 室読み戻しました/);
      const room = await call(app, 'GET', `/api/room/${code}?since=0`);
      assert.equal(room.status, 200);
      assert.deepEqual(room.json.ids, ['a1']);
      assert.deepEqual(room.json.dates, ['2026-11-04', '2026-11-05']);
      assert.equal((await call(app, 'POST', `/api/room/${code}/news`, {})).json.made, false);
      assert.ok(!app.log.includes(KEY), '鍵の値が記録に出ている');
    } finally {
      await stopApp(app);
    }
    assert.equal(state.badAuth, 0);
    assert.ok(state.seen.length > 0);
    assert.ok(state.seen.every((s) => s.apikey === KEY && s.authorization === undefined));
  });
});

test('部屋のコードを作り直すと、起動し直しても新しいコードで入れて、古いコードは新しいコードを教える', async () => {
  await withSupabase(async (state, env) => {
    let app = await startApp(env);
    let code;
    let next;
    try {
      code = await newRoom(app);
      await sendPost(app, code, A);
      const r = await call(app, 'POST', `/api/room/${code}/rotate`, {});
      assert.equal(r.status, 200);
      next = r.json.code;
      // 作り直しの直後に古いコードで書いても、古いコードの行は戻らない
      await sendPost(app, next, { ...A, id: 'a2' });
    } finally {
      await stopApp(app);
    }
    assert.deepEqual([...state.db.rooms.keys()], [next]);
    assert.equal(state.db.moves.get(code).code, next);
    app = await startApp(env);
    try {
      assert.deepEqual((await call(app, 'GET', `/api/room/${next}?since=0`)).json.ids, ['a1', 'a2']);
      const old = await call(app, 'GET', `/api/room/${code}?since=0`);
      assert.equal(old.status, 409);
      assert.equal(old.json.moved, next);
    } finally {
      await stopApp(app);
    }
  });
});

test('作り直しを保存できないときは 500 を返し、古いコードのまま使える', async () => {
  await withSupabase(async (state, env) => {
    const app = await startApp(env);
    try {
      const code = await newRoom(app);
      state.failRpc = 10;
      const r = await call(app, 'POST', `/api/room/${code}/rotate`, {});
      assert.equal(r.status, 500);
      assert.equal((await call(app, 'GET', `/api/room/${code}?since=0`)).status, 200);
      assert.deepEqual([...state.db.rooms.keys()], [code]);
      assert.match(app.log, /部屋のコードの作り直しに失敗しました（状態 500）/);
    } finally {
      await stopApp(app);
    }
  });
});

test('半分に切れた絵文字の投稿が混ざっても、部屋の保存は止まらない', async () => {
  await withSupabase(async (state, env) => {
    let app = await startApp(env);
    let code;
    try {
      code = await newRoom(app);
      assert.equal((await sendPost(app, code, { ...A, text: '切れた絵文字\ud83d' })).status, 200);
      assert.equal((await sendPost(app, code, { ...A, id: 'a2', text: 'ふつうの絵文字👵' })).status, 200);
    } finally {
      await stopApp(app);
    }
    assert.doesNotMatch(app.log, /失敗しました/);
    app = await startApp(env);
    try {
      const room = await call(app, 'GET', `/api/room/${code}?since=0`);
      assert.deepEqual(room.json.posts.map((p) => p.text), ['切れた絵文字\ufffd', 'ふつうの絵文字👵']);
    } finally {
      await stopApp(app);
    }
  });
});

test('URL と鍵の前後に空白や改行が付いていても、取り除いて使う', async () => {
  await withSupabase(async (state, env) => {
    const app = await startApp({ CHANOMA_SUPABASE_URL: ` ${env.CHANOMA_SUPABASE_URL}\n`, CHANOMA_SUPABASE_SECRET_KEY: `${KEY} \n` });
    try {
      assert.match(app.log, /部屋を 0 室読み戻しました/);
      assert.equal(state.badAuth, 0);
    } finally {
      await stopApp(app);
    }
  });
});

test('一時的に送れなくても、やり直して保存する', async () => {
  await withSupabase(async (state, env) => {
    const app = await startApp(env);
    try {
      state.fail = 2;
      const code = await newRoom(app);
      await until(() => state.db.rooms.has(code));
    } finally {
      await stopApp(app);
    }
  });
});

test('止めるように言われたら、並んでいる保存を送り切ってから終わる', { skip: process.platform === 'win32' ? 'Windows では SIGTERM が届かない' : false }, async () => {
  await withSupabase(async (state, env) => {
    let app = await startApp(env);
    let code;
    try {
      code = await newRoom(app);
      await until(() => state.db.rooms.has(code));
      state.delayMs = 300;
      assert.equal((await sendPost(app, code, A)).status, 200);
    } finally {
      await stopApp(app);
    }
    state.delayMs = 0;
    assert.equal(state.db.rooms.get(code).meta.posts.length, 1);
    app = await startApp(env);
    try {
      assert.deepEqual((await call(app, 'GET', `/api/room/${code}?since=0`)).json.ids, ['a1']);
    } finally {
      await stopApp(app);
    }
  });
});

test('起動のときに、前の日の投稿・期限の切れた招待・使われていない部屋を、保存先からも消す', async () => {
  await withSupabase(async (state, env) => {
    const code = 'R'.repeat(22);
    const stale = 'S'.repeat(22);
    const t = Date.parse('2026-11-05T03:00:00Z');
    const members = [{ d: DEVICE, m: 'M'.repeat(8), at: t, creator: true, label: '' }];
    const old = { post: A, key: DEVICE, at: t - 86_400_000, day: '2026-11-04' };
    state.db.rooms.set(code, { code, meta: { posts: [old], touchedAt: t - 86_400_000, lastAt: t - 86_400_000, members, invites: [{ t: 'I'.repeat(26), exp: t - 1000 }] } });
    state.db.rooms.set(stale, { code: stale, meta: { posts: [old], touchedAt: t - 4 * 86_400_000, lastAt: 1, members, invites: [] } });
    const app = await startApp(env);
    try {
      await until(() => !state.db.rooms.has(stale) && state.db.rooms.get(code).meta.posts.length === 0);
      assert.deepEqual(state.db.rooms.get(code).meta.invites, []);
      assert.equal(state.db.rooms.get(code).meta.members.length, 1);
    } finally {
      await stopApp(app);
    }
  });
});

test('部屋の保存がやり直しても失敗したら、あとでいまの中身を送り直す。消した部屋は作り直さない', async () => {
  await withSupabase(async (state, env) => {
    const store = await openSupabaseStore({ url: env.CHANOMA_SUPABASE_URL, key: KEY }, { allowHttp: true, retryWaitsMs: [], resaveMs: 100, log: () => {} });
    const room = { members: ['a', 'b'] };
    state.fail = 1;
    store.saveRoom('r1', room);
    room.members = ['a'];
    await until(() => state.db.rooms.has('r1'));
    assert.deepEqual(state.db.rooms.get('r1').meta.members, ['a']);
    state.fail = 1;
    store.saveRoom('r1', room);
    store.deleteRoom('r1');
    await until(() => !state.db.rooms.has('r1'));
    await wait(300);
    assert.equal(state.db.rooms.has('r1'), false);
  });
});

test('起動のときに保存先を読めなければ、空のまま起動せずに止まる', async () => {
  await withSupabase(async (state, env) => {
    state.fail = 1000;
    const app = await startApp(env);
    await new Promise((r) => (app.child.exitCode !== null ? r() : app.child.once('exit', r)));
    assert.equal(app.child.exitCode, 1);
    assert.match(app.log, /読めないので、起動をやめます/);
  });
});

test('鍵が違うと、やり直さずに止まり、鍵の値は記録に出さない', async () => {
  await withSupabase(async (state, env) => {
    const app = await startApp({ ...env, CHANOMA_SUPABASE_SECRET_KEY: 'sb_secret_WRONG_key_for_the_test_00000' });
    await new Promise((r) => (app.child.exitCode !== null ? r() : app.child.once('exit', r)));
    assert.equal(app.child.exitCode, 1);
    assert.ok(!app.log.includes('WRONG_key'));
    // 401 はやり直さない（起動のときに読む4回だけ）
    assert.equal(state.badAuth, 4);
  });
});

test('CHANOMA_DB と Supabase を両方指定すると、起動しない', async () => {
  const app = await startApp({ CHANOMA_DB: '/tmp/never-used.db', CHANOMA_SUPABASE_URL: 'https://abc.supabase.co', CHANOMA_SUPABASE_SECRET_KEY: KEY });
  await new Promise((r) => (app.child.exitCode !== null ? r() : app.child.once('exit', r)));
  assert.notEqual(app.child.exitCode, 0);
  assert.match(app.log, /どちらか一方だけ/);
});

test('Supabase の URL と鍵の形を確かめる', () => {
  assert.deepEqual(checkSupabaseConfig({ url: '', key: '' }), { off: true });
  assert.deepEqual(checkSupabaseConfig({ url: 'https://abcdefgh.supabase.co', key: KEY }), { base: 'https://abcdefgh.supabase.co/rest/v1' });
  assert.ok(checkSupabaseConfig({ url: 'https://abcdefgh.supabase.co/', key: KEY }).base);
  for (const url of ['http://abcdefgh.supabase.co', 'https://evil.example.com', 'https://abc.supabase.co.evil.com', 'https://abc.supabase.co/rest/v1', 'https://u:p@abc.supabase.co', 'https://abc.supabase.co:8443', 'not a url']) {
    assert.ok(checkSupabaseConfig({ url, key: KEY }).error, url);
  }
  assert.ok(checkSupabaseConfig({ url: 'https://abc.supabase.co', key: '' }).error);
  assert.ok(checkSupabaseConfig({ url: 'https://abc.supabase.co', key: 'short' }).error);
  assert.ok(checkSupabaseConfig({ url: '', key: KEY }).error);
  // 偽の窓口（http）は、テストのときだけ
  assert.ok(checkSupabaseConfig({ url: 'http://127.0.0.1:5432', key: KEY }).error);
  assert.ok(checkSupabaseConfig({ url: 'http://127.0.0.1:5432', key: KEY }, { allowHttp: true }).base);
  // エラーの文に鍵の値を入れない
  for (const r of [checkSupabaseConfig({ url: 'https://x.example', key: KEY }), checkSupabaseConfig({ url: 'https://abc.supabase.co', key: 'bad key!' })]) {
    assert.ok(!r.error.includes(KEY) && !r.error.includes('bad key'));
  }
});
