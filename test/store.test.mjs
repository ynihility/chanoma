// 部屋の保存先（CHANOMA_DB の SQLite）のテスト。サーバーを止めて起動し直しても、部屋・投稿・番組が残るかを確かめる。
// 偽の API サーバーを立てるので、本物の API にもクレジットにも触れない。実行: node --test
// このテストは、置き場所（Render など）のディスクが本当に残るかは確かめない（置き場所の設定しだい）
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { NEXT_TOPICS, isNostalgic } from '../safe.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
async function freePort() {
  const s = http.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let FAKE_PORT = 0;
const APP_PORT = await freePort();
const BASE = `http://127.0.0.1:${APP_PORT}`;
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const DEVICE = sha(`store-test-${process.pid}`);

const A = { id: 'a1', who: 'おばあちゃん', topic: 'ごはん', headline: 'おいしかった', text: 'きょうは煮物を作った' };
const C = { id: 'c1', who: 'おかあさん', topic: 'みつけた', headline: 'なつかしい', text: '古いアルバムを見つけた' };

// 送られた投稿に合う番組（偽の Claude の返事）。room.test.mjs と同じ作り方
function newsFor(sent) {
  const next = sent.filter((p) => NEXT_TOPICS.includes(p.topic));
  const old = sent.filter((p) => !NEXT_TOPICS.includes(p.topic) && isNostalgic(p));
  const today = sent.filter((p) => !NEXT_TOPICS.includes(p.topic) && !isNostalgic(p));
  return {
    feature: 'かぞくの一言特集',
    opening: 'こんばんは、テレ吉です。',
    segments: [
      ...today.map((p) => ({ corner: 'ひとこと', from: p.id, host: 'ひとことのコーナーです。' })),
      ...old.map((p) => ({ corner: 'むかし', from: p.id, host: 'むかし話のコーナーです。' })),
      ...next.map((p) => ({ corner: 'つぎ', from: p.id, host: 'つぎに会う日の希望です。' })),
    ],
    lineup: [
      ...(today.length ? [{ corner: 'ひとこと', reason: 'きょうのことを集めました' }] : []),
      ...(old.length ? [{ corner: 'むかし', reason: '「なつかしい」をえらんだ投稿です' }] : []),
      ...(next.length ? [{ corner: 'つぎ', reason: 'つぎに会う日の希望を集めました' }] : []),
    ],
    closing: 'また明日の夜7時にお会いしましょう。',
  };
}
const fake = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const content = JSON.parse(Buffer.concat(chunks).toString()).messages[0].content;
    const sent = JSON.parse(content.slice(content.indexOf('<posts>\n') + 8, content.lastIndexOf('\n</posts>'))).posts;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(newsFor(sent)) }], usage: { output_tokens: 10 } }));
  });
});
// 偽の Claude は、空いている番号を OS に選ばせて待ち受ける（番号を調べてから待ち受けると、ほかのテストのファイルに取られることがあるため）
await new Promise((r) => fake.listen(0, '127.0.0.1', r));
FAKE_PORT = fake.address().port;
test.after(() => fake.close());

// サーバーを起動し、「待ち受けています」が出るまで待つ
async function startApp(env) {
  const child = spawn('node', ['server.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env, CHANOMA_AI: '1',
      PORT: String(APP_PORT),
      CHANOMA_API_BASE: `http://127.0.0.1:${FAKE_PORT}`,
      ANTHROPIC_API_KEY: 'FAKE_TEST_KEY_NOT_A_REAL_KEY',
      CHANOMA_ROOMS_PER_HOUR: '100000',
      CHANOMA_ROOMS_PER_IP_PER_DAY: '1000',
      CHANOMA_FAKE_NOW: '2026-11-05T03:00:00Z',
      CHANOMA_DB: '',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const app = { child, log: '' };
  child.stdout.on('data', (d) => (app.log += d));
  child.stderr.on('data', (d) => (app.log += d));
  const until = Date.now() + 10_000;
  while (!app.log.includes('待ち受けています')) {
    if (Date.now() > until || child.exitCode !== null) {
      // 子が残ると、このテストのファイルが終わらなくなるので、止めてから知らせる
      child.kill();
      throw new Error(`起動しませんでした: ${app.log.slice(-400)}`);
    }
    await wait(50);
  }
  return app;
}
async function stopApp(app) {
  if (app.child.exitCode !== null) return;
  const done = new Promise((r) => app.child.once('exit', r));
  app.child.kill();
  await done;
}
async function call(method, p, body, headers = {}) {
  const res = await fetch(BASE + p, {
    method,
    // 部屋の入口には、参加している端末であることを示すヘッダーを付ける
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), 'x-chanoma-device': DEVICE, ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}
const newRoom = async () => (await call('POST', '/api/room', { device: DEVICE })).json.code;
const sendPost = (code, post) => call('POST', `/api/room/${code}/posts`, { post, device: DEVICE });

// 一時フォルダに、テストごとの DB ファイルを作る
function tempDb() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'chanoma-store-'));
  test.after(() => rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'chanoma.db');
}

test('起動し直しても、部屋・きょうの投稿・きょうの番組・本棚の番組が残る', async () => {
  const db = tempDb();
  let app = await startApp({ CHANOMA_DB: db });
  let code;
  try {
    code = await newRoom();
    assert.equal((await sendPost(code, A)).status, 200);
    assert.equal((await sendPost(code, C)).status, 200);
    const news = await call('POST', `/api/room/${code}/news`, {});
    assert.equal(news.status, 200);
    const shelf = await call('PUT', `/api/room/${code}/shelf/2026-11-04`, { news: newsFor([A]), posts: [A], madeAt: 1_800_000_000_000 });
    assert.equal(shelf.status, 200);
  } finally {
    await stopApp(app);
  }
  app = await startApp({ CHANOMA_DB: db });
  try {
    assert.match(app.log, /部屋を 1 室読み戻しました/);
    const room = await call('GET', `/api/room/${code}?since=0`);
    assert.equal(room.status, 200);
    assert.deepEqual(room.json.ids, ['a1', 'c1']);
    assert.equal(room.json.program.news.segments.length, 2);
    assert.deepEqual(room.json.dates, ['2026-11-04', '2026-11-05']);
    const got = await call('GET', `/api/room/${code}/shelf?dates=2026-11-04`);
    assert.equal(got.json.programs[0].source, 'device');
    // きょうの番組はもうあるので、作り直さない（made:false）
    assert.equal((await call('POST', `/api/room/${code}/news`, {})).json.made, false);
  } finally {
    await stopApp(app);
  }
});

test('消した投稿は、起動し直しても戻らない', async () => {
  const db = tempDb();
  let app = await startApp({ CHANOMA_DB: db });
  let code;
  try {
    code = await newRoom();
    await sendPost(code, A);
    await sendPost(code, C);
    assert.equal((await call('DELETE', `/api/room/${code}/posts/a1`)).status, 200);
  } finally {
    await stopApp(app);
  }
  app = await startApp({ CHANOMA_DB: db });
  try {
    assert.deepEqual((await call('GET', `/api/room/${code}?since=0`)).json.ids, ['c1']);
  } finally {
    await stopApp(app);
  }
});

test('CHANOMA_DB がなければ、今までどおりメモリだけ（起動し直すと部屋はない）', async () => {
  let app = await startApp({});
  let code;
  try {
    code = await newRoom();
  } finally {
    await stopApp(app);
  }
  app = await startApp({});
  try {
    assert.equal((await call('GET', `/api/room/${code}?since=0`)).status, 404);
  } finally {
    await stopApp(app);
  }
});

test('掃除で消した空の部屋と、前の日の投稿は、保存先からも消える', async () => {
  const db = tempDb();
  // JST 03:59（日付の鍵は 2026-11-05）に投稿する
  let app = await startApp({ CHANOMA_DB: db, CHANOMA_FAKE_NOW: '2026-11-05T18:59:00Z' });
  let kept;
  let empty;
  try {
    kept = await newRoom();
    empty = await newRoom();
    await sendPost(kept, A);
  } finally {
    await stopApp(app);
  }
  // JST 04:30（2026-11-06）に起動し、掃除を短い間隔で回す。空の部屋は 1 秒でかたづける
  app = await startApp({ CHANOMA_DB: db, CHANOMA_FAKE_NOW: '2026-11-05T19:30:00Z', CHANOMA_SWEEP_MS: '200', CHANOMA_EMPTY_ROOM_TTL_MS: '1000' });
  try {
    await wait(1500);
  } finally {
    await stopApp(app);
  }
  const sqlite = new DatabaseSync(db);
  try {
    const rows = sqlite.prepare('SELECT code, meta FROM rooms').all();
    assert.deepEqual(rows.map((r) => r.code), [kept]);
    assert.equal(JSON.parse(rows[0].meta).posts.length, 0);
    assert.ok(!rows.some((r) => r.code === empty));
  } finally {
    sqlite.close();
  }
});
