// 通知（中身なしの Web Push）のテスト。偽の Claude と、偽の通知の送り先を立てる。本物の API にも、ブラウザの通知の窓口にも触れない。
// 確かめないこと: 本物の送り先（Chrome・Firefox・Safari）に届くか、端末に通知が出るか（実機で確かめる）。実行: node --test
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { generateVapidKeys, loadVapid, isPushEndpoint, vapidAuthorization } from '../push.mjs';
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
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
let deviceCount = 0;
const newDevice = () => sha(`push-test-${process.pid}-${deviceCount++}`);
const A = { id: 'a1', who: 'おばあちゃん', topic: 'ごはん', headline: 'おいしかった', text: 'きょうは煮物を作った' };

// 公開鍵（65バイトの点）から、署名を確かめる鍵を作る
function publicKeyOf(point64) {
  const point = Buffer.from(point64, 'base64url');
  return crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') }, format: 'jwk' });
}
// Authorization: vapid t=<JWT>, k=<公開鍵> を読み、署名が正しければ中身を返す
function readVapid(header) {
  const m = /^vapid t=([^,]+), k=([A-Za-z0-9_-]+)$/.exec(header ?? '');
  if (!m) return null;
  const [h, c, sig] = m[1].split('.');
  const ok = crypto.verify('sha256', Buffer.from(`${h}.${c}`), { key: publicKeyOf(m[2]), dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url'));
  return ok ? { header: JSON.parse(Buffer.from(h, 'base64url')), claims: JSON.parse(Buffer.from(c, 'base64url')), k: m[2] } : null;
}

// ---- push.mjs だけのテスト ----

test('鍵の組: 作った組は読めて、組になっている。違う組の秘密鍵を混ぜると断る。足りない変数は名前だけを返す', () => {
  const keys = generateVapidKeys();
  assert.match(keys.publicKey, /^[A-Za-z0-9_-]{87}$/);
  assert.match(keys.privateKey, /^[A-Za-z0-9_-]{43}$/);
  const ok = loadVapid({ ...keys, subject: 'mailto:test@example.com' });
  assert.equal(ok.error, undefined);
  const other = generateVapidKeys();
  const mixed = loadVapid({ publicKey: keys.publicKey, privateKey: other.privateKey, subject: 'mailto:test@example.com' });
  assert.match(mixed.error, /組になっていません/);
  assert.ok(!mixed.error.includes(other.privateKey));
  assert.match(loadVapid({ publicKey: keys.publicKey, subject: 'mailto:a@b' }).error, /CHANOMA_VAPID_PRIVATE/);
  assert.match(loadVapid({ ...keys }).error, /CHANOMA_VAPID_SUBJECT/);
  assert.match(loadVapid({ ...keys, subject: 'http://x' }).error, /mailto:/);
  assert.match(loadVapid({ publicKey: 'abc', privateKey: keys.privateKey, subject: 'mailto:a@b' }).error, /長さ/);
});

test('署名: aud は送り先の origin、期限は12時間、sub は決めた値。公開鍵で確かめられる', () => {
  const keys = generateVapidKeys();
  const vapid = loadVapid({ ...keys, subject: 'mailto:test@example.com' });
  const at = Date.UTC(2026, 10, 5);
  const v = readVapid(vapidAuthorization('https://fcm.googleapis.com/fcm/send/abc', vapid, at));
  assert.ok(v);
  assert.deepEqual(v.header, { typ: 'JWT', alg: 'ES256' });
  assert.deepEqual(v.claims, { aud: 'https://fcm.googleapis.com', exp: at / 1000 + 12 * 3600, sub: 'mailto:test@example.com' });
  assert.equal(v.k, keys.publicKey);
});

test('送り先: ブラウザの通知の窓口（https・番号なし）だけ。似せた名前・http・番号つき・認証つきは断る', () => {
  for (const ok of [
    'https://fcm.googleapis.com/fcm/send/abc',
    'https://updates.push.services.mozilla.com/wpush/v2/abc',
    'https://wns2-par02p.notify.windows.com/w/?token=abc',
    'https://web.push.apple.com/abc',
    'https://api.push.apple.com/abc',
  ]) assert.equal(isPushEndpoint(ok), true, ok);
  for (const bad of [
    'http://fcm.googleapis.com/fcm/send/abc',
    'https://fcm.googleapis.com:8443/fcm/send/abc',
    'https://fcm.googleapis.com.evil.example/abc',
    'https://evilfcm.googleapis.com/abc',
    'https://push.services.mozilla.com/abc',
    'https://user:pw@fcm.googleapis.com/abc',
    'https://example.com/abc',
    'https://127.0.0.1/abc',
    `https://fcm.googleapis.com/${'a'.repeat(1100)}`,
    'not a url',
    42,
  ]) assert.equal(isPushEndpoint(bad), false, String(bad).slice(0, 60));
  // テスト用の送り先は、指定したときだけ
  assert.equal(isPushEndpoint('http://127.0.0.1:9999/p/1'), false);
  assert.equal(isPushEndpoint('http://127.0.0.1:9999/p/1', { testOrigin: 'http://127.0.0.1:9999' }), true);
});

// ---- サーバーを通したテスト ----

// 偽の Claude（store.test.mjs と同じ作り方の番組を返す）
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
const fakeClaude = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const content = JSON.parse(Buffer.concat(chunks).toString()).messages[0].content;
    const sent = JSON.parse(content.slice(content.indexOf('<posts>\n') + 8, content.lastIndexOf('\n</posts>'))).posts;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(newsFor(sent)) }], usage: { output_tokens: 10 } }));
  });
});
// 偽のサーバーは、空いている番号を OS に選ばせて、そのまま待ち受ける（番号を調べてから待ち受けると、
// そのあいだにほかのテストのファイルに取られて、待ち受けに失敗することがあるため）
await new Promise((r) => fakeClaude.listen(0, '127.0.0.1', r));
const FAKE_PORT = fakeClaude.address().port;
test.after(() => fakeClaude.close());

// 偽の通知の送り先。/p/<名前> に届いたものを記録する。答えの状態コードと遅れは、名前ごとに決められる
const pushed = [];
const pushReply = new Map(); // 名前 → { status, delayMs }
let replied = 0; // 答え終わった数（遅い答えを待ってから、サーバーを止めるため）
const fakePush = http.createServer((req, res) => {
  // サーバーが先に止まって接続が切れても、このテストの処理を落とさない
  req.on('error', () => {});
  res.on('error', () => {});
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
    const name = req.url.slice(3);
    pushed.push({ name, method: req.method, headers: req.headers, body: Buffer.concat(chunks) });
    const { status = 201, delayMs = 0, location } = pushReply.get(name) ?? {};
    if (delayMs) await wait(delayMs);
    if (!res.destroyed) {
      res.writeHead(status, location ? { location } : {});
      res.end();
    }
    replied++;
  });
});
await new Promise((r) => fakePush.listen(0, '127.0.0.1', r));
const PUSH_ORIGIN = `http://127.0.0.1:${fakePush.address().port}`;
test.after(() => fakePush.close());

const KEYS = generateVapidKeys();
const SUBJECT = 'mailto:test@example.com';
async function startApp(env = {}, port) {
  port ??= await freePort();
  const child = spawn('node', ['server.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env, CHANOMA_AI: '1', PORT: String(port), CHANOMA_API_BASE: `http://127.0.0.1:${FAKE_PORT}`, ANTHROPIC_API_KEY: 'FAKE_TEST_KEY_NOT_A_REAL_KEY',
      CHANOMA_ROOMS_PER_HOUR: '100000', CHANOMA_ROOMS_PER_IP_PER_DAY: '1000', CHANOMA_FAKE_NOW: '2026-11-05T03:00:00Z', CHANOMA_DB: '',
      CHANOMA_VAPID_PUBLIC: KEYS.publicKey, CHANOMA_VAPID_PRIVATE: KEYS.privateKey, CHANOMA_VAPID_SUBJECT: SUBJECT,
      CHANOMA_PUSH_TEST_ORIGIN: PUSH_ORIGIN,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const app = { child, log: '', base: `http://127.0.0.1:${port}` };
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
  app.stop = async () => {
    if (child.exitCode !== null) return;
    const done = new Promise((r) => child.once('exit', r));
    child.kill();
    await done;
  };
  app.call = async (method, p, body, as) => {
    const headers = { 'x-chanoma-device': as };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(app.base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  return app;
}
// owner が部屋を作り、guests を招待で入れる
async function roomWith(app, owner, guests) {
  const code = (await app.call('POST', '/api/room', { device: owner }, owner)).json.code;
  for (const g of guests) {
    const inv = await app.call('POST', `/api/room/${code}/invites`, {}, owner);
    await app.call('POST', '/api/room/join', { invite: inv.json.invite, device: g }, g);
  }
  return code;
}
const pushTo = (name) => `${PUSH_ORIGIN}/p/${name}`;
// 送り終わりを待たない作りなので、届くまで少し待つ
async function waitPushed(count, ms = 3000) {
  const until = Date.now() + ms;
  while (pushed.length < count && Date.now() < until) await wait(20);
}

test('番組ができたら、頼んだ端末以外の、通知を受ける端末に1回だけ送る（中身なし・正しい署名）', async () => {
  const app = await startApp();
  try {
    pushed.length = 0;
    const [owner, mama, kid, quiet] = [newDevice(), newDevice(), newDevice(), newDevice()];
    const code = await roomWith(app, owner, [mama, kid, quiet]);
    let r = await app.call('GET', `/api/room/${code}/push`, undefined, mama);
    assert.deepEqual(r.json, { key: KEYS.publicKey, on: false });
    for (const [d, name] of [[owner, 'owner1'], [mama, 'mama1'], [kid, 'kid1']]) {
      r = await app.call('PUT', `/api/room/${code}/push`, { endpoint: pushTo(name) }, d);
      assert.equal(r.status, 200);
    }
    assert.equal((await app.call('GET', `/api/room/${code}/push`, undefined, mama)).json.on, true);
    // 一覧には、通知の送り先を出さない
    const members = await app.call('GET', `/api/room/${code}/members`, undefined, owner);
    assert.ok(!JSON.stringify(members.json).includes(PUSH_ORIGIN));
    await app.call('POST', `/api/room/${code}/posts`, { post: A, device: owner }, owner);
    r = await app.call('POST', `/api/room/${code}/news`, {}, owner);
    assert.equal(r.status, 200);
    await waitPushed(2);
    await wait(200);
    assert.deepEqual(pushed.map((p) => p.name).sort(), ['kid1', 'mama1']);
    for (const p of pushed) {
      assert.equal(p.method, 'POST');
      assert.equal(p.body.length, 0);
      assert.equal(p.headers.ttl, String(6 * 3600));
      const v = readVapid(p.headers.authorization);
      assert.ok(v, p.headers.authorization);
      assert.equal(v.claims.aud, PUSH_ORIGIN);
      assert.equal(v.claims.sub, SUBJECT);
      assert.equal(v.k, KEYS.publicKey);
    }
    // 同じ日にもう一度押しても、送らない
    r = await app.call('POST', `/api/room/${code}/news`, {}, mama);
    assert.equal(r.status, 200);
    await wait(300);
    assert.equal(pushed.length, 2);
    // 送り先の鍵や URL は、ログに出さない
    assert.ok(!app.log.includes(KEYS.privateKey));
    assert.ok(!app.log.includes('/p/mama1'));
  } finally {
    await app.stop();
  }
});

test('送り先が遅くても、番組の返事は待たせない。410 の送り先は忘れる。取り消した端末には送らない', async () => {
  const app = await startApp();
  try {
    pushed.length = 0;
    const [owner, slow, gone, removed] = [newDevice(), newDevice(), newDevice(), newDevice()];
    replied = 0;
    pushReply.set('slow2', { delayMs: 4000 });
    pushReply.set('gone2', { status: 410 });
    const code = await roomWith(app, owner, [slow, gone, removed]);
    for (const [d, name] of [[slow, 'slow2'], [gone, 'gone2'], [removed, 'removed2']]) await app.call('PUT', `/api/room/${code}/push`, { endpoint: pushTo(name) }, d);
    const list = await app.call('GET', `/api/room/${code}/members`, undefined, owner);
    await app.call('DELETE', `/api/room/${code}/members/${list.json.members[3].id}`, undefined, owner);
    await app.call('POST', `/api/room/${code}/posts`, { post: A, device: owner }, owner);
    const started = Date.now();
    const r = await app.call('POST', `/api/room/${code}/news`, {}, owner);
    const took = Date.now() - started;
    assert.equal(r.status, 200);
    // 送り先の答え（4秒）を待っていれば、4秒を超える。ほかのテストと同時に動いて遅くなっても通るよう、3秒を境にする
    assert.ok(took < 3000, `${took}ms`);
    await waitPushed(2);
    await wait(300);
    assert.deepEqual(pushed.map((p) => p.name).sort(), ['gone2', 'slow2']);
    assert.equal((await app.call('GET', `/api/room/${code}/push`, undefined, gone)).json.on, false);
    assert.equal((await app.call('GET', `/api/room/${code}/push`, undefined, slow)).json.on, true);
    assert.ok(!app.log.includes(KEYS.privateKey));
    assert.ok(!app.log.includes('/p/gone2') && !app.log.includes('/p/slow2'));
    // 遅い答えが終わるまで待ってから止める
    const until = Date.now() + 6000;
    while (replied < 2 && Date.now() < until) await wait(50);
  } finally {
    await app.stop();
  }
});

test('頼んだのが招待で入った端末でも、その端末には送らない。転送はたどらない。401 の送り先は忘れる', async () => {
  const app = await startApp();
  try {
    pushed.length = 0;
    replied = 0;
    const [owner, guest, moved, stale] = [newDevice(), newDevice(), newDevice(), newDevice()];
    pushReply.set('redir3', { status: 302, location: pushTo('target3') });
    pushReply.set('stale3', { status: 401 });
    const code = await roomWith(app, owner, [guest, moved, stale]);
    for (const [d, name] of [[owner, 'owner3'], [guest, 'guest3'], [moved, 'redir3'], [stale, 'stale3']]) await app.call('PUT', `/api/room/${code}/push`, { endpoint: pushTo(name) }, d);
    await app.call('POST', `/api/room/${code}/posts`, { post: A, device: guest }, guest);
    assert.equal((await app.call('POST', `/api/room/${code}/news`, {}, guest)).status, 200);
    const until = Date.now() + 5000;
    while (replied < 3 && Date.now() < until) await wait(20);
    await wait(300);
    assert.deepEqual(pushed.map((p) => p.name).sort(), ['owner3', 'redir3', 'stale3']);
    assert.equal((await app.call('GET', `/api/room/${code}/push`, undefined, stale)).json.on, false);
    assert.equal((await app.call('GET', `/api/room/${code}/push`, undefined, owner)).json.on, true);
  } finally {
    await app.stop();
  }
});

test('送り先の検査: 窓口でない場所は 400。参加していない端末は 403。やめると on が false', async () => {
  const app = await startApp();
  try {
    const owner = newDevice();
    const code = await roomWith(app, owner, []);
    for (const endpoint of ['http://fcm.googleapis.com/x', 'https://fcm.googleapis.com.evil.example/x', 'https://fcm.googleapis.com:444/x', 'https://example.com/x', `${PUSH_ORIGIN.replace('127.0.0.1', 'localhost')}/p/x`, 42]) {
      const r = await app.call('PUT', `/api/room/${code}/push`, { endpoint }, owner);
      assert.equal(r.status, 400, String(endpoint));
    }
    assert.equal((await app.call('PUT', `/api/room/${code}/push`, { endpoint: pushTo('x') }, newDevice())).status, 403);
    assert.equal((await app.call('GET', `/api/room/${code}/push`, undefined, newDevice())).status, 403);
    await app.call('PUT', `/api/room/${code}/push`, { endpoint: pushTo('x') }, owner);
    assert.equal((await app.call('DELETE', `/api/room/${code}/push`, undefined, owner)).status, 200);
    assert.equal((await app.call('GET', `/api/room/${code}/push`, undefined, owner)).json.on, false);
  } finally {
    await app.stop();
  }
});

test('公開の形では、テスト用の送り先を受け付けない', async () => {
  // 公開の形では、Host と Origin が許可した名前と合わないと断られるので、このサーバー自身の場所を許可する
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const app = await startApp({ CHANOMA_PUBLIC: '1', CHANOMA_ORIGIN: origin }, port);
  try {
    const owner = newDevice();
    const h = { origin, 'x-forwarded-for': '198.51.100.7' };
    const call = async (method, p, body) => {
      const res = await fetch(app.base + p, { method, headers: { ...h, 'x-chanoma-device': owner, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, json: await res.json().catch(() => null) };
    };
    const created = await call('POST', '/api/room', { device: owner });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const r = await call('PUT', `/api/room/${created.json.code}/push`, { endpoint: pushTo('pub') });
    assert.equal(r.status, 400);
  } finally {
    await app.stop();
  }
});

test('鍵がないサーバーは、起動して、通知を使えないと答える（鍵らしい値はログに出さない）', async () => {
  const app = await startApp({ CHANOMA_VAPID_PUBLIC: '', CHANOMA_VAPID_PRIVATE: '', CHANOMA_VAPID_SUBJECT: '' });
  try {
    assert.match(app.log, /通知は使いません（CHANOMA_VAPID_PUBLIC がありません）/);
    const owner = newDevice();
    const code = await roomWith(app, owner, []);
    assert.deepEqual((await app.call('GET', `/api/room/${code}/push`, undefined, owner)).json, { key: null, on: false });
    assert.equal((await app.call('PUT', `/api/room/${code}/push`, { endpoint: pushTo('x') }, owner)).status, 404);
  } finally {
    await app.stop();
  }
  // 組になっていない鍵も、使わない
  const other = generateVapidKeys();
  const mixed = await startApp({ CHANOMA_VAPID_PRIVATE: other.privateKey });
  try {
    assert.match(mixed.log, /組になっていません/);
    assert.ok(!mixed.log.includes(other.privateKey) && !mixed.log.includes(KEYS.publicKey));
  } finally {
    await mixed.stop();
  }
});
