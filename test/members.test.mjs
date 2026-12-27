// 部屋の端末の管理（招待・期限・取り消し・コードの作り直し）の、サーバー（server.mjs）でのテスト。
// 番組は作らないので、Claude にも偽の API にも問い合わせない。実行: node --test
// 確かめるのはサーバーの動作だけ（画面の見え方は確かめない）
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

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
const newDevice = () => sha(`members-test-${process.pid}-${deviceCount++}`);
const post = (id, who) => ({ id, who, topic: 'ごはん', headline: 'おいしかった', text: 'きょうは煮物を作った' });

// サーバーを起動する。env で設定を足す。止めるときは stop() を呼ぶ
const running = [];
async function startServer(env = {}) {
  const port = await freePort();
  const child = spawn('node', ['server.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env, CHANOMA_AI: '1', PORT: String(port), CHANOMA_API_BASE: 'http://127.0.0.1:9', ANTHROPIC_API_KEY: 'FAKE_TEST_KEY_NOT_A_REAL_KEY',
      CHANOMA_RATE_PER_MINUTE: '1000', CHANOMA_RATE_PER_DAY: '1000', CHANOMA_ROOMS_PER_IP_PER_DAY: '1000',
      CHANOMA_ROOM_WRITES_PER_MINUTE: '100000', CHANOMA_ROOM_READS_PER_MINUTE: '100000', ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const app = { child, log: '', base: `http://127.0.0.1:${port}` };
  child.stdout.on('data', (d) => (app.log += d));
  child.stderr.on('data', (d) => (app.log += d));
  const until = Date.now() + 10_000;
  while (!app.log.includes('待ち受けています')) {
    if (child.exitCode !== null) throw new Error(`サーバーが起動の前に止まりました: ${app.log.slice(-300)}`);
    if (Date.now() > until) {
      // 子が残ると、このテストのファイルが終わらなくなるので、止めてから知らせる
      child.kill();
      throw new Error(`サーバーが起動しませんでした: ${app.log.slice(-300)}`);
    }
    await wait(50);
  }
  app.stop = async () => {
    if (child.exitCode !== null) return;
    const done = new Promise((r) => child.once('exit', r));
    child.kill();
    await done;
  };
  running.push(app);
  // as の端末を名乗って呼ぶ。as が null なら名乗らない
  app.call = async (method, p, body, as) => {
    const headers = {};
    if (as) headers['x-chanoma-device'] = as;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`${app.base}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text };
  };
  return app;
}
after(async () => {
  for (const app of running) await app.stop();
});

// 部屋を作り、owner を作った端末にする
async function newRoom(app, owner) {
  const r = await app.call('POST', '/api/room', { device: owner }, owner);
  assert.equal(r.status, 201, r.text);
  return r.json.code;
}
// owner の招待で device を部屋に入れる
async function joinAs(app, code, owner, device) {
  const inv = await app.call('POST', `/api/room/${code}/invites`, {}, owner);
  assert.equal(inv.status, 201, inv.text);
  const j = await app.call('POST', '/api/room/join', { invite: inv.json.invite, device });
  assert.equal(j.status, 200, j.text);
  return inv.json.invite;
}

test('作った端末だけが入っていて、ほかの端末は読めない', async () => {
  const app = await startServer();
  const owner = newDevice();
  const code = await newRoom(app, owner);
  let r = await app.call('GET', `/api/room/${code}/members`, undefined, owner);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.creator, true);
  assert.equal(r.json.members.length, 1);
  assert.equal(r.json.members[0].self, true);
  // 鍵のハッシュは返さない
  assert.ok(!r.text.includes(owner));
  r = await app.call('GET', `/api/room/${code}`, undefined, newDevice());
  assert.equal(r.status, 403);
  r = await app.call('GET', `/api/room/${code}`, undefined, null);
  assert.equal(r.status, 400);
  r = await app.call('GET', `/api/room/${code}`, undefined, 'not-a-hash');
  assert.equal(r.status, 400);
  // 部屋を作るときに端末を名乗らなければ 400
  r = await app.call('POST', '/api/room', {}, owner);
  assert.equal(r.status, 400);
  await app.stop();
});

test('招待で入った端末は、投稿でき、一覧に投稿の名前が出る', async () => {
  const app = await startServer();
  const owner = newDevice();
  const guest = newDevice();
  const code = await newRoom(app, owner);
  const inv = await app.call('POST', `/api/room/${code}/invites`, {}, owner);
  assert.equal(inv.status, 201);
  assert.match(inv.json.invite, /^[A-Za-z0-9]{26}$/);
  // 期限は、既定で24時間
  const left = inv.json.expiresAt - Date.now();
  assert.ok(left > 23.9 * 3600_000 && left <= 24 * 3600_000, String(left));
  // 入る前は投稿できない
  let r = await app.call('POST', `/api/room/${code}/posts`, { post: post('g1', 'まご'), device: guest });
  assert.equal(r.status, 403);
  r = await app.call('POST', '/api/room/join', { invite: inv.json.invite, device: guest });
  assert.deepEqual(r.json, { code });
  // 同じ招待は、期限のあいだ何人でも使える。2回目に入っても、台数は増えない
  await app.call('POST', '/api/room/join', { invite: inv.json.invite, device: guest });
  r = await app.call('POST', `/api/room/${code}/posts`, { post: post('g1', 'まご'), device: guest });
  assert.equal(r.status, 200, r.text);
  r = await app.call('GET', `/api/room/${code}/members`, undefined, guest);
  assert.equal(r.json.creator, false);
  assert.equal(r.json.members.length, 2);
  assert.deepEqual(r.json.members.map((m) => m.label), ['', 'まご']);
  // 形のおかしい招待、知らない招待
  r = await app.call('POST', '/api/room/join', { invite: 'abc', device: guest });
  assert.equal(r.status, 400);
  r = await app.call('POST', '/api/room/join', { invite: 'A'.repeat(26), device: guest });
  assert.equal(r.status, 404);
  await app.stop();
});

test('招待は期限を過ぎると使えない', async () => {
  const app = await startServer({ CHANOMA_INVITE_TTL_MS: '300' });
  const owner = newDevice();
  const code = await newRoom(app, owner);
  const inv = await app.call('POST', `/api/room/${code}/invites`, {}, owner);
  await wait(500);
  const r = await app.call('POST', '/api/room/join', { invite: inv.json.invite, device: newDevice() });
  assert.equal(r.status, 404, r.text);
  await app.stop();
});

test('取り消しは作った端末だけ。取り消した端末は 403 になり、古い招待でも入り直せない', async () => {
  const app = await startServer();
  const owner = newDevice();
  const a = newDevice();
  const b = newDevice();
  const code = await newRoom(app, owner);
  const invite = await joinAs(app, code, owner, a);
  await joinAs(app, code, owner, b);
  let r = await app.call('GET', `/api/room/${code}/members`, undefined, owner);
  const ids = Object.fromEntries(r.json.members.map((m, i) => [i, m.id]));
  // 作っていない端末は、取り消せない
  r = await app.call('DELETE', `/api/room/${code}/members/${ids[2]}`, undefined, a);
  assert.equal(r.status, 403);
  // 作った端末そのものは、取り消せない
  r = await app.call('DELETE', `/api/room/${code}/members/${ids[0]}`, undefined, owner);
  assert.equal(r.status, 409);
  r = await app.call('DELETE', `/api/room/${code}/members/${ids[1]}`, undefined, owner);
  assert.equal(r.status, 200, r.text);
  r = await app.call('POST', `/api/room/${code}/posts`, { post: post('a1', 'まご'), device: a });
  assert.equal(r.status, 403);
  r = await app.call('GET', `/api/room/${code}`, undefined, a);
  assert.equal(r.status, 403);
  r = await app.call('POST', '/api/room/join', { invite, device: a });
  assert.equal(r.status, 404, r.text);
  // 残った端末は、そのまま使える
  r = await app.call('POST', `/api/room/${code}/posts`, { post: post('b1', 'ママ'), device: b });
  assert.equal(r.status, 200, r.text);
  await app.stop();
});

test('コードの作り直し: 作った端末だけ。古いコードは参加中の端末に新しいコードを教え、ほかには 404', async () => {
  const app = await startServer();
  const owner = newDevice();
  const member = newDevice();
  const code = await newRoom(app, owner);
  const invite = await joinAs(app, code, owner, member);
  let r = await app.call('POST', `/api/room/${code}/rotate`, {}, member);
  assert.equal(r.status, 403);
  r = await app.call('POST', `/api/room/${code}/rotate`, {}, owner);
  assert.equal(r.status, 200, r.text);
  const next = r.json.code;
  assert.match(next, /^[A-Za-z0-9]{22}$/);
  assert.notEqual(next, code);
  r = await app.call('GET', `/api/room/${code}`, undefined, member);
  assert.equal(r.status, 409);
  assert.equal(r.json.moved, next);
  r = await app.call('GET', `/api/room/${code}`, undefined, newDevice());
  assert.equal(r.status, 404);
  assert.ok(!r.text.includes(next));
  r = await app.call('POST', `/api/room/${code}/posts`, { post: post('m1', 'まご'), device: member });
  assert.equal(r.status, 409);
  // 作り直す前の招待は使えない
  r = await app.call('POST', '/api/room/join', { invite, device: newDevice() });
  assert.equal(r.status, 404);
  r = await app.call('POST', `/api/room/${next}/posts`, { post: post('m1', 'まご'), device: member });
  assert.equal(r.status, 200, r.text);
  // 2回作り直しても、最初のコードからいまのコードまでたどれる
  r = await app.call('POST', `/api/room/${next}/rotate`, {}, owner);
  const third = r.json.code;
  r = await app.call('GET', `/api/room/${code}`, undefined, member);
  assert.equal(r.json.moved, third);
  // 作り直しは、1つの端末で1日5回まで（古いコードの記録を増やし続けられないように）
  let at = third;
  for (let i = 0; i < 3; i++) at = (await app.call('POST', `/api/room/${at}/rotate`, {}, owner)).json.code;
  r = await app.call('POST', `/api/room/${at}/rotate`, {}, owner);
  assert.equal(r.status, 429, r.text);
  await app.stop();
});

test('SQLite に保存したとき、作り直したコード・端末・取り消しが、起動し直しても残る', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'chanoma-members-'));
  const env = { CHANOMA_DB: path.join(dir, 'rooms.db') };
  try {
    const owner = newDevice();
    const a = newDevice();
    const b = newDevice();
    let app = await startServer(env);
    const code = await newRoom(app, owner);
    await joinAs(app, code, owner, a);
    await joinAs(app, code, owner, b);
    let r = await app.call('GET', `/api/room/${code}/members`, undefined, owner);
    await app.call('DELETE', `/api/room/${code}/members/${r.json.members[1].id}`, undefined, owner);
    r = await app.call('POST', `/api/room/${code}/rotate`, {}, owner);
    const next = r.json.code;
    await app.stop();

    app = await startServer(env);
    r = await app.call('GET', `/api/room/${next}`, undefined, b);
    assert.equal(r.status, 200, r.text);
    r = await app.call('GET', `/api/room/${next}`, undefined, a);
    assert.equal(r.status, 403);
    r = await app.call('GET', `/api/room/${code}`, undefined, b);
    assert.equal(r.status, 409);
    assert.equal(r.json.moved, next);
    r = await app.call('GET', `/api/room/${next}/members`, undefined, owner);
    assert.equal(r.json.members.length, 2);
    await app.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
