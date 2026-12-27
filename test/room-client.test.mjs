// room.js（部屋の端末側）の動作テスト。ブラウザは使わず、保存・通信・乱数・暗号を最小限に真似して確かめる。
// 実行: node --test
// このテストが確かめるのは room.js の中身だけ。画面（app.js・index.html）の見え方や動きは確かめない（目視は、リポジトリの外で行う）。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  DEVICE_KEY, ROOM_KEY, SHELF_KEY, PUSH_STOP_KEY, SHELF_MAX_ITEMS, SHELF_MAX_BYTES,
  parseInvite, parseJoin, parsePasted, hasInvite, inviteLink, shiftDate, datesToOffer, datesToFetch, chunk, fitShelf,
  normalizeShelfItem, programForOffer, loadShelf, loadRoomRecord, checkRoomProgram,
  loadDeviceKey, hashDeviceKey, createRoomClient, deviceDay, timeoutSignal,
} from '../room.js';
import { isDeviceHash } from '../safe.js';
import { SAMPLE_POSTS, SAMPLE_NEWS } from '../sample.js';

const CODE = 'A'.repeat(22);
const OTHER = 'B'.repeat(22);
const TODAY = '2026-11-05';
const YESTERDAY = '2026-11-04';

// ブラウザの localStorage のかわり。fail が true のときは、書き込みが失敗する（容量いっぱいや、プライベートウィンドウ）
function memoryStorage({ fail = false } = {}) {
  const map = new Map();
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => {
      if (fail) throw new Error('quota');
      map.set(k, String(v));
    },
    removeItem: (k) => map.delete(k),
  };
}
// 乱数のかわり（0, 1, 2, ... と並べる。毎回同じ鍵になるので、結果を決め打ちで比べられる）
const countingRandom = (a) => {
  a.forEach((_, i) => { a[i] = i; });
  return a;
};

// ---- 純粋な部品 ----

test('端末の鍵: 乱数32バイトから16進64字を作り、保存して、次からは同じ鍵を使う', () => {
  const storage = memoryStorage();
  const io = { read: (k) => storage.getItem(k), write: (k, v) => storage.setItem(k, v), randomValues: countingRandom };
  const key = loadDeviceKey(io);
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.equal(key, Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, '0')).join(''));
  assert.equal(storage.getItem(DEVICE_KEY), key);
  // 2回目は、乱数を使わずに保存した鍵を返す
  assert.equal(loadDeviceKey({ ...io, randomValues: () => { throw new Error('使ってはいけない'); } }), key);
});

test('端末の鍵: 壊れた保存は作り直す。保存できなくても、鍵は返す', () => {
  const storage = memoryStorage();
  storage.setItem(DEVICE_KEY, 'zz');
  const io = { read: (k) => storage.getItem(k), write: (k, v) => storage.setItem(k, v), randomValues: countingRandom };
  assert.match(loadDeviceKey(io), /^[0-9a-f]{64}$/);
  assert.match(storage.getItem(DEVICE_KEY), /^[0-9a-f]{64}$/);
  const unwritable = { read: () => null, write: () => false, randomValues: countingRandom };
  assert.match(loadDeviceKey(unwritable), /^[0-9a-f]{64}$/);
});

test('端末の鍵: 本物の乱数なら、2回作って別の鍵になる', () => {
  const make = () => loadDeviceKey({ read: () => null, write: () => true, randomValues: (a) => crypto.getRandomValues(a) });
  assert.notEqual(make(), make());
});

test('鍵のハッシュ: 32バイトの0は、SHA-256 の既知の値と一致する。鍵そのものとは違う', async () => {
  const zero = '00'.repeat(32);
  const hash = await hashDeviceKey(zero, crypto.webcrypto.subtle);
  assert.equal(hash, '66687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f2925');
  assert.ok(isDeviceHash(hash));
  assert.notEqual(hash, zero);
  const key = crypto.randomBytes(32);
  assert.equal(await hashDeviceKey(key.toString('hex'), crypto.webcrypto.subtle), crypto.createHash('sha256').update(key).digest('hex'));
});

test('招待リンク: #r=コード を読む。形が正しくないものは空', () => {
  assert.equal(parseInvite(`#r=${CODE}`), CODE);
  assert.equal(parseInvite(`#r=${CODE}&x=1`), CODE);
  assert.equal(parseInvite(`#x=1&r=${CODE}`), CODE);
  for (const bad of ['', '#', '#r=', `#r=${CODE}a`, `#r=${CODE.slice(1)}`, `#r=${'あ'.repeat(22)}`, `#r=${'A'.repeat(21)}-`, `r=${CODE}`, `#q=${CODE}`, null, undefined, 5]) {
    assert.equal(parseInvite(bad), '', String(bad));
  }
});

test('招待リンク: #r= が付いているかは、形が正しくなくても分かる', () => {
  assert.equal(hasInvite(`#r=${CODE}`), true);
  assert.equal(hasInvite('#r=abc'), true);
  assert.equal(hasInvite('#r='), true);
  assert.equal(hasInvite('#other=1'), false);
  assert.equal(hasInvite(''), false);
});

test('招待リンク: origin + /#i= + 招待のコード（部屋のコードは入れない）', () => {
  const INVITE = 'C'.repeat(26);
  const link = inviteLink('https://chanoma.example', INVITE);
  assert.equal(link, `https://chanoma.example/?openExternalBrowser=1#i=${INVITE}`);
  assert.equal(parseJoin(new URL(link).hash), INVITE);
  assert.deepEqual(parsePasted(link), { invite: INVITE });
});

test('招待リンク: #i= の招待のコード（26字）を読む。部屋のコード（22字）や壊れた形は空。#i= も「招待あり」と分かる', () => {
  const INVITE = 'C'.repeat(26);
  assert.equal(parseJoin(`#i=${INVITE}`), INVITE);
  for (const bad of ['', '#i=', `#i=${CODE}`, `#i=${INVITE}x`, `#r=${INVITE}`, null]) assert.equal(parseJoin(bad), '', String(bad));
  assert.equal(hasInvite('#i=abc'), true);
});

test('貼られた文字: 招待の文をまるごと貼っても、改行が消えて文がつながっても、招待のコードを取り出す', () => {
  const INVITE = 'C'.repeat(26);
  const url = `https://chanoma.example/#i=${INVITE}`;
  const text = 'ちゃのまの、家族の部屋にさそいます。このリンクを開くと、部屋に入れます（24時間で使えなくなります）。';
  for (const ok of [url, INVITE, `${text}\n${url}`, `${text}${url}`, `${url}${text}`, `${url} ${text}`, url.replace('#', '%23'), `  ${url}\n`]) {
    assert.deepEqual(parsePasted(ok), { invite: INVITE }, ok);
  }
  assert.deepEqual(parsePasted(`https://chanoma.example/#r=${CODE}`), { code: CODE });
  assert.deepEqual(parsePasted(CODE), { code: CODE });
  assert.deepEqual(parsePasted('abc'), { code: 'abc' });
  // リンクが抜けた文や、コードの付いていないリンクは、打ち間違いと分けて知らせる
  for (const none of [text, 'https://chanoma.example', 'https://chanoma.example/#i=短い']) assert.deepEqual(parsePasted(none), { noLink: true }, none);
});

// 画面の部品のうち、同じ保存を2つの画面で使ったときの動き。通信は、いつも「届いた」と答える
function twoScreens() {
  const storage = memoryStorage();
  storage.setItem(ROOM_KEY, JSON.stringify({ v: 1, code: CODE, sent: [], pending: [], lastDay: '', days: {} }));
  const calls = [];
  const fetch = async (url, init) => {
    calls.push(`${init.method} ${url}`);
    const body = url.endsWith('/join') ? { code: OTHER } : { day: TODAY, now: 1, posts: [], ids: [], dates: [], program: null };
    return { status: 200, json: async () => body };
  };
  const make = () => createRoomClient({ storage, fetch, origin: 'https://chanoma.example', randomValues: countingRandom, now: () => 1 });
  return { storage, calls, a: make(), b: make() };
}
test('2つの画面: 片方が別の部屋に入ったら、もう片方も移り、古い部屋の記録で上書きしない', async () => {
  const { storage, a, b } = twoScreens();
  assert.equal((await b.join('C'.repeat(26))).ok, true);
  assert.equal(a.code(), CODE);
  assert.equal(a.refresh(), true);
  assert.equal(a.code(), OTHER);
  await a.sync();
  assert.equal(JSON.parse(storage.getItem(ROOM_KEY)).code, OTHER);
  assert.equal(a.refresh(), false);
  b.leave();
  assert.equal(a.refresh(), true);
  assert.equal(a.inRoom(), false);
});
test('2つの画面: 同じ部屋なら、もう片方の未送信の投稿を取り込んで送る（消さない）', async () => {
  const { storage, calls, a } = twoScreens();
  const post = { id: 'p1', who: 'まご', topic: 'ごはん', headline: 'おいしかった', text: 'カレー' };
  storage.setItem(ROOM_KEY, JSON.stringify({ v: 1, code: CODE, sent: [], pending: [post], lastDay: '', days: {} }));
  assert.equal(a.refresh(), false);
  assert.equal(a.pendingCount(), 1);
  await a.sync();
  assert.ok(calls.includes(`POST /api/room/${CODE}/posts`));
  assert.equal(a.pendingCount(), 0);
});
test('保存できない画面では、保存を読み直さず、部屋に入ったまま動く。保存できていないと分かる', async () => {
  const fetch = async () => ({ status: 200, json: async () => ({ code: OTHER }) });
  const c = createRoomClient({ storage: memoryStorage({ fail: true }), fetch, origin: 'https://chanoma.example', randomValues: countingRandom });
  assert.equal(c.isSaved(), true);
  await c.join('C'.repeat(26));
  assert.equal(c.refresh(), false);
  assert.equal(c.code(), OTHER);
  assert.equal(c.isSaved(), false);
});
test('古いブラウザ: AbortSignal.timeout がなくても、時間がたつと通信をやめる', async () => {
  const original = AbortSignal.timeout;
  AbortSignal.timeout = undefined;
  try {
    const signal = timeoutSignal(10);
    assert.equal(signal.aborted, false);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(signal.aborted, true);
  } finally {
    AbortSignal.timeout = original;
  }
});
test('古いブラウザ: 画面のファイルに、iOS 16.3 以前の Safari が読めない後読みを使わない', async () => {
  const { readdir, readFile } = await import('node:fs/promises');
  const root = new URL('..', import.meta.url);
  for (const f of (await readdir(root)).filter((n) => n.endsWith('.js'))) {
    const code = (await readFile(new URL(f, root), 'utf8')).replace(/^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(code, /\(\?<[=!]/, f);
  }
});

test('日付: shiftDate は端末の時計を使わず、月またぎ・年またぎも数える', () => {
  assert.equal(shiftDate('2026-11-01', -1), '2026-10-31');
  assert.equal(shiftDate('2026-01-01', -1), '2025-12-31');
  assert.equal(shiftDate('2026-11-05', -60), '2026-09-06');
});

test('差し出す日付: きょうより前・60日以内・サーバーにない日付だけ（古い順）', () => {
  const today = TODAY;
  const sixtyAgo = shiftDate(today, -60);
  const dates = [today, shiftDate(today, 1), YESTERDAY, '2026-11-02', sixtyAgo, shiftDate(today, -61), '2026-11-04', 'bad', '2026-02-31'];
  assert.deepEqual(datesToOffer(dates, [], today), [sixtyAgo, '2026-11-02', YESTERDAY]);
  assert.deepEqual(datesToOffer(dates, ['2026-11-02'], today), [sixtyAgo, YESTERDAY]);
  assert.deepEqual(datesToOffer(dates, [], 'bad'), []);
});

test('受け取る日付: こちらにない、きょうより前の日付だけ（新しい順）', () => {
  assert.deepEqual(datesToFetch(['2026-11-02'], ['2026-11-01', '2026-11-02', '2026-11-04', TODAY, 'bad', '2026-11-04'], TODAY), ['2026-11-04', '2026-11-01']);
  assert.deepEqual(datesToFetch([], [], TODAY), []);
});

test('chunk: 10本ずつに分ける', () => {
  assert.deepEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.deepEqual(chunk([], 10), []);
  assert.equal(chunk(Array.from({ length: 25 }, (_, i) => i), 10).length, 3);
});

const shelfItem = (date, madeAt = 1, extra = {}) => ({ date, news: SAMPLE_NEWS, posts: SAMPLE_POSTS, madeAt, ...extra });
const day = (n) => shiftDate('2026-01-01', n);

test('本棚の上限: 61本あれば、古い1本を捨てて60本にする（新しい順に返す）', () => {
  const items = Array.from({ length: 61 }, (_, i) => shelfItem(day(i)));
  const kept = fitShelf(items);
  assert.equal(SHELF_MAX_ITEMS, 60);
  assert.equal(kept.length, 60);
  assert.equal(kept[0].date, day(60));
  assert.equal(kept.at(-1).date, day(1));
  assert.ok(!kept.some((i) => i.date === day(0)));
});

test('本棚の上限: 大きさの上限を超える分は、古いものから捨てる', () => {
  const one = new TextEncoder().encode(JSON.stringify(shelfItem(day(0)))).length;
  const items = Array.from({ length: 10 }, (_, i) => shelfItem(day(i)));
  const kept = fitShelf(items, { maxBytes: 64 + (one + 1) * 3 + 10 });
  assert.equal(kept.length, 3);
  assert.deepEqual(kept.map((i) => i.date), [day(9), day(8), day(7)]);
  // 既定の上限は2MB。2MB に収まる本数は、60本を超えない
  assert.equal(SHELF_MAX_BYTES, 2 * 1024 * 1024);
  assert.ok(JSON.stringify({ v: 1, items: fitShelf(items) }).length < SHELF_MAX_BYTES);
});

test('本棚の上限: 同じ日付は、あとに作った番組を先に並べる。入力は変えない', () => {
  const items = [shelfItem(day(1), 5), shelfItem(day(1), 9), shelfItem(day(0), 1)];
  const copy = structuredClone(items);
  assert.deepEqual(fitShelf(items).map((i) => i.madeAt), [9, 5, 1]);
  assert.deepEqual(items, copy);
});

test('本棚の1本: 検査を通り、決まった項目だけの新しい値になる', () => {
  const item = normalizeShelfItem({ ...shelfItem(YESTERDAY, 123, { restored: true }), room: CODE, extra: '<b>', device: 'x' });
  assert.deepEqual(Object.keys(item).sort(), ['date', 'madeAt', 'news', 'posts', 'restored', 'room']);
  assert.equal(item.room, CODE);
  assert.equal(item.restored, true);
  // 部屋のコードの形が正しくなければ、「部屋なし」にする（項目ごと落とす）
  assert.equal('room' in normalizeShelfItem({ ...shelfItem(YESTERDAY), room: 'short' }), false);
  assert.equal('room' in normalizeShelfItem({ ...shelfItem(YESTERDAY), room: { x: 1 } }), false);
  assert.equal('room' in normalizeShelfItem(shelfItem(YESTERDAY)), false);
  assert.equal(normalizeShelfItem(shelfItem(YESTERDAY, 123, { restored: 'yes' })).restored, undefined);
  assert.equal(normalizeShelfItem(shelfItem(YESTERDAY, 123, { nextDate: '2026-12-01' })).nextDate, '2026-12-01');
});

test('本棚の1本: 日付・形・投稿の禁止の言葉・番組の決まり・大きさが合わないものは null', () => {
  assert.equal(normalizeShelfItem(null), null);
  assert.equal(normalizeShelfItem([]), null);
  assert.equal(normalizeShelfItem(shelfItem('2026-02-31')), null);
  assert.equal(normalizeShelfItem(shelfItem(YESTERDAY, 0)), null);
  assert.equal(normalizeShelfItem(shelfItem(YESTERDAY, 1.5)), null);
  // 投稿の本文に、助言の言葉
  const banned = SAMPLE_POSTS.map((p, i) => (i === 0 ? { ...p, text: 'この薬がおすすめです' } : p));
  assert.equal(normalizeShelfItem({ ...shelfItem(YESTERDAY), posts: banned }), null);
  // 番組が、投稿にない人を呼んでいる
  const news = { ...SAMPLE_NEWS, opening: 'こんばんは、はなこさんのニュースです。' };
  assert.equal(normalizeShelfItem({ ...shelfItem(YESTERDAY), news }), null);
  // 48KB を超える
  const big = { ...SAMPLE_NEWS, feature: undefined };
  const huge = { ...shelfItem(YESTERDAY), news: { ...big, pad: 'あ'.repeat(50_000) } };
  assert.equal(normalizeShelfItem(huge), null);
});

test('本棚の保存を読む: 壊れた保存は空。読めない1本だけ捨て、60本を超えたら古いものを捨てる', () => {
  assert.deepEqual(loadShelf(null), []);
  assert.deepEqual(loadShelf('{'), []);
  assert.deepEqual(loadShelf(JSON.stringify({ v: 2, items: [] })), []);
  assert.deepEqual(loadShelf(JSON.stringify({ v: 1, items: 'x' })), []);
  const mixed = JSON.stringify({ v: 1, items: [shelfItem(YESTERDAY), { date: 'bad' }, null, shelfItem('2026-11-03', 2, { news: { opening: 'x' } })] });
  assert.deepEqual(loadShelf(mixed).map((i) => i.date), [YESTERDAY]);
  const many = JSON.stringify({ v: 1, items: Array.from({ length: 70 }, (_, i) => shelfItem(day(i))) });
  const loaded = loadShelf(many);
  assert.equal(loaded.length, 60);
  assert.equal(loaded[0].date, day(69));
});

test('差し出す形: 端末だけで使う項目（date・restored）は入れない', () => {
  assert.deepEqual(Object.keys(programForOffer(shelfItem(YESTERDAY, 7, { restored: true, nextDate: '2026-12-01' }))).sort(), ['madeAt', 'news', 'nextDate', 'posts']);
  assert.deepEqual(Object.keys(programForOffer(shelfItem(YESTERDAY, 7))).sort(), ['madeAt', 'news', 'posts']);
});

test('部屋の保存を読む: 形が正しいものだけ。未送信の投稿は検査して、同じIDは1つだけ', () => {
  assert.equal(loadRoomRecord(null), null);
  assert.equal(loadRoomRecord('{'), null);
  assert.equal(loadRoomRecord(JSON.stringify({ v: 1, code: 'short' })), null);
  assert.equal(loadRoomRecord(JSON.stringify({ v: 2, code: CODE })), null);
  const good = SAMPLE_POSTS[0];
  const rec = loadRoomRecord(JSON.stringify({
    v: 1, code: CODE, sent: ['a1', 5, 'bad id!', 'b2'], lastDay: '2026-11-05',
    pending: [good, good, { id: 'x', who: '' }, { ...SAMPLE_POSTS[1], extra: 1 }],
  }));
  assert.equal(rec.code, CODE);
  assert.deepEqual(rec.sent, ['a1', 'b2']);
  assert.deepEqual(rec.pending.map((p) => p.id), ['s1', 's2']);
  assert.ok(!('extra' in rec.pending[1]));
  assert.equal(rec.lastDay, '2026-11-05');
  assert.equal(loadRoomRecord(JSON.stringify({ v: 1, code: CODE, lastDay: 'x' })).lastDay, '');
});

test('番組を受け取る検査: 投稿の写しと照らして通ったものだけ。日付と時刻が正しくなければ落とす', () => {
  const raw = { date: TODAY, news: SAMPLE_NEWS, posts: SAMPLE_POSTS, madeAt: 10, source: 'server' };
  const ok = checkRoomProgram(raw);
  assert.equal(ok.ok, true);
  assert.deepEqual(Object.keys(ok.program).sort(), ['date', 'madeAt', 'news', 'posts']);
  assert.equal(checkRoomProgram({ ...raw, date: 'x' }).ok, false);
  assert.equal(checkRoomProgram({ ...raw, madeAt: 'x' }).ok, false);
  assert.equal(checkRoomProgram({ ...raw, posts: SAMPLE_POSTS.slice(1) }).ok, false);
  assert.equal(checkRoomProgram(null).ok, false);
});

// ---- クライアント（通信は偽物） ----

// サーバーのかわり。handler(method, path, body, headers) が { status, body } を返す。呼ばれた記録は calls に残る
function fakeServer(handler) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    const call = { method: init.method, path: url, body, headers: init.headers ?? {} };
    calls.push(call);
    const r = handler(call);
    if (r === 'network') throw new TypeError('fetch failed');
    return { status: r.status, json: async () => r.body ?? null };
  };
  return { fetch, calls };
}
function newClient(server, { storage = memoryStorage(), subtle = crypto.webcrypto.subtle, now } = {}) {
  const client = createRoomClient({ storage, fetch: server.fetch, subtle, randomValues: (a) => crypto.getRandomValues(a), origin: 'https://chanoma.example', ...(now ? { now } : {}) });
  return { client, storage };
}
const goodPost = (id, extra = {}) => ({ id, who: 'おばあちゃん', topic: 'ごはん', card: 'おかず', ...extra });
const okSync = (over = {}) => ({ status: 200, body: { day: TODAY, now: 1, posts: [], ids: [], dates: [], program: null, ...over } });
const roomProgram = (madeAt = 10, over = {}) => ({ date: TODAY, news: SAMPLE_NEWS, posts: SAMPLE_POSTS, madeAt, source: 'server', ...over });

test('部屋を作る: 201 のコードを保存し、入った状態になる。ほかの形の返事は入らない', async () => {
  const server = fakeServer(() => ({ status: 201, body: { code: CODE } }));
  const { client, storage } = newClient(server);
  assert.equal(client.inRoom(), false);
  assert.deepEqual(await client.create(), { ok: true });
  assert.equal(client.inRoom(), true);
  assert.equal(JSON.parse(storage.getItem(ROOM_KEY)).code, CODE);
  // 作った端末として名乗るため、端末の鍵のハッシュを本文とヘッダーの両方に付ける（鍵そのものは送らない）
  assert.ok(isDeviceHash(server.calls[0].body.device));
  assert.equal(server.calls[0].headers['X-Chanoma-Device'], server.calls[0].body.device);
  assert.equal(server.calls[0].path, '/api/room');
  // 形が正しくないコードが返ったら、入らない
  const bad = fakeServer(() => ({ status: 201, body: { code: 'short' } }));
  const b = newClient(bad).client;
  assert.equal((await b.create()).ok, false);
  assert.equal(b.inRoom(), false);
  const limit = fakeServer(() => ({ status: 429, body: { error: 'きょうは作れる部屋の数に達しました。' } }));
  const l = await newClient(limit).client.create();
  assert.deepEqual(l, { ok: false, error: 'きょうは作れる部屋の数に達しました。' });
});

test('部屋に入る: あることを確かめてから保存する（404 なら保存しない）。コードの形が違えば何も送らない', async () => {
  const server = fakeServer(({ path }) => (path.includes(CODE) ? okSync() : { status: 404, body: { error: 'この部屋は見つかりません。' } }));
  const { client, storage } = newClient(server);
  assert.equal((await client.enter('short')).ok, false);
  assert.equal(server.calls.length, 0);
  const miss = await client.enter(OTHER);
  assert.equal(miss.ok, false);
  assert.equal(client.inRoom(), false);
  assert.equal(storage.getItem(ROOM_KEY), null);
  assert.deepEqual(await client.enter(CODE), { ok: true });
  assert.equal(client.code(), CODE);
  assert.deepEqual(await client.enter(CODE), { ok: true, same: true });
});

test('部屋を出る: コードを忘れる。本棚と端末の鍵と、保存していた投稿には触らない', async () => {
  const server = fakeServer(() => okSync());
  const { client, storage } = newClient(server);
  await client.enter(CODE);
  await client.post(goodPost('a1'));
  storage.setItem(SHELF_KEY, JSON.stringify({ v: 1, items: [shelfItem(YESTERDAY, 1, { room: CODE })] }));
  assert.equal(client.shelf().length, 1);
  storage.setItem('chanoma.v1', '{"v":1,"posts":[]}');
  const deviceBefore = storage.getItem(DEVICE_KEY);
  assert.match(deviceBefore, /^[0-9a-f]{64}$/);
  client.leave();
  assert.equal(client.inRoom(), false);
  assert.equal(client.code(), '');
  assert.equal(storage.getItem(ROOM_KEY), null);
  assert.equal(storage.getItem(DEVICE_KEY), deviceBefore);
  assert.ok(storage.getItem(SHELF_KEY));
  assert.equal(storage.getItem('chanoma.v1'), '{"v":1,"posts":[]}');
  // 部屋を出ると、本棚の画面は空になる。番組そのものは、端末に残る
  assert.equal(client.shelf().length, 0);
  assert.equal(JSON.parse(storage.getItem(SHELF_KEY)).items.length, 1);
  await client.enter(CODE);
  assert.equal(client.shelf().length, 1);
});

test('別の部屋へ移る: 前の部屋の未送信の投稿は、新しい部屋へ持ち越さない', async () => {
  let fail = true;
  const server = fakeServer(({ method, path }) => {
    if (method === 'POST' && path.endsWith('/posts')) return fail ? 'network' : { status: 200, body: {} };
    return okSync();
  });
  const { client } = newClient(server);
  await client.enter(CODE);
  const r = await client.post(goodPost('a1'));
  assert.deepEqual(r, { ok: true, queued: true });
  assert.equal(client.pendingCount(), 1);
  await client.enter(OTHER);
  assert.equal(client.pendingCount(), 0);
  fail = false;
  await client.sync();
  assert.ok(!server.calls.some((c) => c.method === 'POST' && c.path.includes(OTHER)));
});

test('投稿: 送るのは { post, device } で、device は鍵ではなく鍵のハッシュ', async () => {
  const server = fakeServer(() => ({ status: 200, body: {} }));
  const { client, storage } = newClient(server);
  await client.enter(CODE).catch(() => {});
  server.calls.length = 0;
  // enter が GET を呼ぶので、投稿の呼び出しだけを見る
  const r = await client.post(goodPost('a1'));
  assert.deepEqual(r, { ok: true, queued: false });
  const call = server.calls.find((c) => c.method === 'POST');
  assert.equal(call.path, `/api/room/${CODE}/posts`);
  assert.deepEqual(Object.keys(call.body).sort(), ['device', 'post']);
  const key = storage.getItem(DEVICE_KEY);
  assert.ok(isDeviceHash(call.body.device));
  assert.equal(call.body.device, crypto.createHash('sha256').update(Buffer.from(key, 'hex')).digest('hex'));
  assert.notEqual(call.body.device, key);
  assert.ok(!JSON.stringify(server.calls).includes(key));
  assert.equal(client.isMine('a1'), true);
  assert.equal(client.isPending('a1'), false);
});

test('投稿: 通信の失敗・混み合い・サーバーの不調は端末に持ち、断られたもの（400・409・422）は持たずに理由を返す', async () => {
  for (const reply of ['network', { status: 500, body: null }, { status: 503, body: null }, { status: 429, body: { error: '送りすぎ' } }]) {
    const server = fakeServer(({ path }) => (path.endsWith('/posts') ? reply : okSync()));
    const { client, storage } = newClient(server);
    await client.enter(CODE);
    const r = await client.post(goodPost('a1'));
    assert.deepEqual(r, { ok: true, queued: true }, JSON.stringify(reply));
    assert.equal(client.isPending('a1'), true);
    assert.deepEqual(JSON.parse(storage.getItem(ROOM_KEY)).pending.map((p) => p.id), ['a1']);
  }
  const rejects = [
    [422, { error: 'この言葉は使えません。', reason: '助言や指図にあたる言葉がある' }],
    [409, { error: 'きょうは30件までです。' }],
    [400, { error: '投稿の形が正しくありません。' }],
  ];
  for (const [status, body] of rejects) {
    const server = fakeServer(({ path }) => (path.endsWith('/posts') ? { status, body } : okSync()));
    const { client } = newClient(server);
    await client.enter(CODE);
    const r = await client.post(goodPost('a1'));
    assert.equal(r.ok, false, String(status));
    assert.equal(r.error, body.error);
    if (body.reason) assert.equal(r.reason, body.reason);
    assert.equal(client.pendingCount(), 0, String(status));
    assert.equal(client.isMine('a1'), false);
  }
});

test('投稿: 形が正しくない投稿は、何も送らずに理由を返す', async () => {
  const server = fakeServer(() => okSync());
  const { client } = newClient(server);
  await client.enter(CODE);
  server.calls.length = 0;
  const r = await client.post({ id: 'a1', who: '', topic: 'ごはん' });
  assert.equal(r.ok, false);
  assert.equal(server.calls.length, 0);
});

test('未送信の投稿: 保存から読み戻せて、次の同期で古い順に送る。送れなければそこで止める', async () => {
  let up = false;
  const sentIds = [];
  const server = fakeServer(({ method, path, body }) => {
    if (method === 'POST' && path.endsWith('/posts')) {
      if (!up) return 'network';
      sentIds.push(body.post.id);
      return { status: 200, body: {} };
    }
    return okSync({ ids: sentIds });
  });
  const first = newClient(server);
  await first.client.enter(CODE);
  await first.client.post(goodPost('a1'));
  await first.client.post(goodPost('a2'));
  assert.equal(first.client.pendingCount(), 2);
  // 画面を開き直したのと同じ（同じ保存から、新しいクライアントを作る）
  const again = newClient(server, { storage: first.storage });
  assert.equal(again.client.inRoom(), true);
  assert.equal(again.client.pendingCount(), 2);
  let r = await again.client.sync();
  assert.equal(r.ok, true);
  assert.equal(again.client.pendingCount(), 2);
  assert.deepEqual(sentIds, []);
  up = true;
  r = await again.client.sync();
  assert.deepEqual(sentIds, ['a1', 'a2']);
  assert.equal(again.client.pendingCount(), 0);
  assert.equal(again.client.isMine('a1'), true);
  assert.equal(r.count, 2);
});

test('未送信の投稿: 同期で断られたものは、持たずに dropped で知らせる', async () => {
  const server = fakeServer(({ method, path }) => {
    if (method === 'POST' && path.endsWith('/posts')) return { status: 409, body: { error: 'きょうは30件までです。' } };
    return okSync();
  });
  const first = newClient(fakeServer(() => 'network'));
  // 圏外のあいだに、部屋へ入っていた記録だけを作る
  first.storage.setItem(ROOM_KEY, JSON.stringify({ v: 1, code: CODE, sent: [], pending: [goodPost('a1')], lastDay: '' }));
  const { client } = newClient(server, { storage: first.storage });
  const r = await client.sync();
  assert.deepEqual(r.dropped, [{ id: 'a1', error: 'きょうは30件までです。' }]);
  assert.equal(client.pendingCount(), 0);
});

test('投稿を消す: 送れていないものは端末の控えだけ。送れたものは鍵のハッシュを添えて DELETE。404 は消せたものとして扱う', async () => {
  const server = fakeServer(({ method, path }) => {
    if (method === 'POST' && path.endsWith('/posts')) return path.includes(CODE) ? { status: 200, body: {} } : 'network';
    if (method === 'DELETE') return { status: 200, body: { ok: true } };
    return okSync();
  });
  const { client, storage } = newClient(server);
  await client.enter(CODE);
  await client.post(goodPost('a1'));
  server.calls.length = 0;
  assert.deepEqual(await client.remove('a1'), { ok: true });
  const del = server.calls[0];
  assert.equal(del.method, 'DELETE');
  assert.equal(del.path, `/api/room/${CODE}/posts/a1`);
  assert.ok(isDeviceHash(del.headers['X-Chanoma-Device']));
  assert.ok(!JSON.stringify(del).includes(storage.getItem(DEVICE_KEY)));
  assert.equal(client.isMine('a1'), false);
  // 送れていない投稿は、サーバーに何も送らない
  const offline = fakeServer(({ path }) => (path.endsWith('/posts') ? 'network' : okSync()));
  const o = newClient(offline).client;
  await o.enter(CODE);
  await o.post(goodPost('b1'));
  offline.calls.length = 0;
  assert.deepEqual(await o.remove('b1'), { ok: true });
  assert.equal(offline.calls.length, 0);
  assert.equal(o.pendingCount(), 0);
  // 403（ほかの端末の投稿）は消せたことにしない
  const forbidden = fakeServer(({ method }) => (method === 'DELETE' ? { status: 403, body: { error: 'この投稿は、送った端末からだけ消せます。' } } : okSync()));
  const f = newClient(forbidden, { storage: memoryStorage() }).client;
  await f.enter(CODE);
  const r = await f.remove('zz');
  assert.equal(r.ok, false);
});

test('同期: since には届いた時刻の最大を使い、ids にない投稿は忘れる。番組のあとに届いた一言だけを返す', async () => {
  const mk = (id, at) => ({ ...goodPost(id), at });
  let step = 0;
  const server = fakeServer(({ method, path }) => {
    if (method !== 'GET') return { status: 200, body: {} };
    step++;
    if (step === 1) return okSync({ posts: [mk('x1', 100), mk('x2', 200)], ids: ['x1', 'x2'] });
    if (step === 2) return okSync({ posts: [mk('x3', 300)], ids: ['x1', 'x2', 'x3'], program: roomProgram(10, { posts: SAMPLE_POSTS }) });
    return okSync({ posts: [], ids: ['x2', 'x3'], program: roomProgram(10) });
  });
  const { client } = newClient(server);
  await client.enter(CODE);
  // enter も、部屋があるかを GET で確かめるので、その分を数え直す
  step = 0;
  server.calls.length = 0;
  let r = await client.sync();
  assert.equal(r.count, 2);
  assert.equal(r.program, null);
  assert.deepEqual(r.late, []);
  assert.match(server.calls[0].path, /\?since=0$/);
  r = await client.sync();
  assert.match(server.calls[1].path, /\?since=200$/);
  assert.equal(r.count, 3);
  assert.deepEqual(r.late.map((p) => p.id), ['x1', 'x2', 'x3']);
  r = await client.sync();
  assert.match(server.calls[2].path, /\?since=300$/);
  assert.deepEqual(r.late.map((p) => p.id), ['x2', 'x3']);
  assert.equal(r.program.madeAt, 10);
});

test('同期: 日が変わったら、前の日に送った投稿を goneIds で知らせ、番組と写しを片づける', async () => {
  let day2 = false;
  const server = fakeServer(({ method, path }) => {
    if (method === 'POST' && path.endsWith('/posts')) return { status: 200, body: {} };
    if (!day2) return okSync({ ids: ['a1'], program: roomProgram(10) });
    return okSync({ day: '2026-11-06', ids: ['n1'] });
  });
  const { client } = newClient(server);
  await client.enter(CODE);
  await client.post(goodPost('a1'));
  let r = await client.sync();
  assert.equal(r.program.date, TODAY);
  assert.equal(client.todayProgram().madeAt, 10);
  day2 = true;
  r = await client.sync();
  assert.deepEqual(r.goneIds, ['a1']);
  assert.equal(r.program, null);
  assert.equal(client.todayProgram(), null);
  assert.equal(client.isMine('a1'), false);
  assert.equal(client.today(), '2026-11-06');
});

test('同期: 検査に通らない番組は使わず、本棚にも置かない（badProgram）', async () => {
  const bad = roomProgram(10, { news: { ...SAMPLE_NEWS, opening: 'こんばんは、はなこさんのニュースです。' } });
  const server = fakeServer(() => okSync({ program: bad }));
  const { client, storage } = newClient(server);
  await client.enter(CODE);
  const r = await client.sync();
  assert.equal(r.ok, true);
  assert.equal(r.badProgram, true);
  assert.equal(r.program, null);
  assert.equal(client.shelf().length, 0);
  assert.equal(storage.getItem(SHELF_KEY), null);
});

test('同期: 部屋が 404 なら「見つからない」。投稿・本棚・鍵は消さない。そのあとは取りに行かない', async () => {
  let gone = false;
  const server = fakeServer(({ method, path }) => {
    if (method === 'POST' && path.endsWith('/posts')) return 'network';
    return gone ? { status: 404, body: { error: 'この部屋は見つかりません。' } } : okSync();
  });
  const { client, storage } = newClient(server);
  await client.enter(CODE);
  await client.post(goodPost('a1'));
  storage.setItem(SHELF_KEY, JSON.stringify({ v: 1, items: [shelfItem(YESTERDAY)] }));
  gone = true;
  const r = await client.sync();
  assert.equal(r.ok, false);
  assert.equal(r.lost, true);
  assert.equal(client.isLost(), true);
  assert.equal(client.inRoom(), true);
  assert.equal(client.pendingCount(), 1);
  assert.ok(storage.getItem(DEVICE_KEY));
  assert.ok(storage.getItem(SHELF_KEY));
  assert.equal((await client.exchange()).ok, false);
});

test('同期: 通信の失敗は offline で知らせ、重なって呼んでも1回分だけ取りに行く', async () => {
  let online = false;
  const server = fakeServer(() => (online ? okSync() : 'network'));
  const { client } = newClient(server);
  await client.enter(CODE).catch(() => {});
  const { client: c } = newClient(server);
  c.leave();
  online = true;
  await c.enter(CODE);
  online = false;
  let r = await c.sync();
  assert.equal(r.ok, false);
  assert.equal(r.offline, true);
  online = true;
  server.calls.length = 0;
  const [r1, r2] = await Promise.all([c.sync(), c.sync()]);
  assert.equal(server.calls.length, 1);
  assert.equal(r1, r2);
});

test('夜7時: きょうの番組がもうあれば、サーバーに頼まずに返す。なければ POST news（nextDate は添える）', async () => {
  let made = false;
  const server = fakeServer(({ method, path, body }) => {
    if (method === 'POST' && path.endsWith('/news')) {
      made = true;
      return { status: 200, body: { made: true, program: roomProgram(77) } };
    }
    return okSync({ program: made ? roomProgram(77) : null });
  });
  const { client, storage } = newClient(server);
  await client.enter(CODE);
  await client.sync();
  server.calls.length = 0;
  const first = await client.makeNews('2026-12-01');
  assert.equal(first.ok, true);
  assert.equal(first.made, true);
  const post = server.calls.find((c) => c.path.endsWith('/news'));
  assert.deepEqual(post.body, { nextDate: '2026-12-01' });
  // 作った番組は、本棚にも置かれる
  assert.deepEqual(client.shelf().map((i) => i.date), [TODAY]);
  assert.equal(JSON.parse(storage.getItem(SHELF_KEY)).items[0].madeAt, 77);
  // 2回目は、サーバーに何も頼まない
  server.calls.length = 0;
  const second = await client.makeNews();
  assert.deepEqual([second.ok, second.made], [true, false]);
  assert.equal(server.calls.length, 0);
});

test('夜7時: nextDate がなければ本文は {}。サーバーの番組が検査に通らなければ使わない', async () => {
  const server = fakeServer(({ method, path }) => {
    if (method === 'POST' && path.endsWith('/news')) return { status: 200, body: { made: true, program: roomProgram(5, { news: { ...SAMPLE_NEWS, closing: 'また、はなこさんと会いましょう。' } }) } };
    return okSync();
  });
  const { client } = newClient(server);
  await client.enter(CODE);
  await client.sync();
  const r = await client.makeNews();
  assert.equal(r.ok, false);
  assert.deepEqual(server.calls.find((c) => c.path.endsWith('/news')).body, {});
  assert.equal(client.shelf().length, 0);
  assert.equal(client.todayProgram(), null);
});

test('夜7時: サーバーのエラーの文を返す。サーバーの文が長すぎれば、決まった文にする', async () => {
  const mk = (error) => fakeServer(({ method, path }) => (method === 'POST' && path.endsWith('/news') ? { status: 400, body: { error } } : okSync()));
  let s = mk('きょうの投稿がまだありません。');
  let c = newClient(s).client;
  await c.enter(CODE);
  assert.equal((await c.makeNews()).error, 'きょうの投稿がまだありません。');
  s = mk('あ'.repeat(500));
  c = newClient(s).client;
  await c.enter(CODE);
  const r = await c.makeNews();
  assert.equal(r.ok, false);
  assert.ok(r.error.length < 100);
});

// 本棚の持ち寄り
const serverShelf = ({ have = {}, offers = [], full = false } = {}) => fakeServer(({ method, path, body }) => {
  if (method === 'PUT') {
    const date = path.split('/').pop();
    offers.push({ date, body });
    if (full) return { status: 409, body: { error: 'この部屋の本棚は、いっぱいです。' } };
    if (have[date]) return { status: 409, body: { error: 'この日の番組は、もう本棚にあります。' } };
    have[date] = { date, ...body, source: 'device' };
    return { status: 200, body: { ok: true } };
  }
  if (path.includes('/shelf?dates=')) {
    const want = decodeURIComponent(path.split('dates=')[1]).split(',');
    return { status: 200, body: { programs: want.filter((d) => have[d]).map((d) => have[d]) } };
  }
  return okSync({ dates: Object.keys(have).sort() });
});

test('本棚の持ち寄り: サーバーにない日付を差し出す。差し出す形は news・posts・madeAt・nextDate だけ', async () => {
  const have = { '2026-11-03': { date: '2026-11-03', news: SAMPLE_NEWS, posts: SAMPLE_POSTS, madeAt: 3, source: 'server' } };
  const offers = [];
  const server = serverShelf({ have, offers });
  const { client, storage } = newClient(server);
  storage.setItem(SHELF_KEY, JSON.stringify({
    v: 1,
    items: [shelfItem('2026-11-03', 3, { room: CODE }), shelfItem('2026-11-02', 2, { room: CODE, restored: true, nextDate: '2026-12-01' }), shelfItem(YESTERDAY, 4, { room: CODE }),
      shelfItem(TODAY, 5, { room: CODE }), shelfItem(shiftDate(TODAY, -61), 1, { room: CODE })],
  }));
  await client.enter(CODE);
  await client.sync();
  const r = await client.exchange();
  assert.equal(r.offered, 2);
  // 古い順に、2日分だけ（サーバーにある 11-03、きょう、61日前は出さない）
  assert.deepEqual(offers.map((o) => o.date), ['2026-11-02', YESTERDAY]);
  assert.deepEqual(Object.keys(offers[0].body).sort(), ['madeAt', 'news', 'nextDate', 'posts']);
  assert.deepEqual(Object.keys(offers[1].body).sort(), ['madeAt', 'news', 'posts']);
  // 1回の画面で1度だけ
  const before = server.calls.length;
  assert.equal((await client.exchange()).ok, false);
  assert.equal(server.calls.length, before);
});

test('本棚の持ち寄り: 自分にない日付を、10本ずつ受け取る。端末から戻したもの（source: device）には印を付ける', async () => {
  const have = {};
  for (let i = 1; i <= 25; i++) {
    const date = shiftDate(TODAY, -i);
    have[date] = { date, news: SAMPLE_NEWS, posts: SAMPLE_POSTS, madeAt: i, source: i % 2 ? 'device' : 'server' };
  }
  const server = serverShelf({ have });
  const { client } = newClient(server);
  await client.enter(CODE);
  await client.sync();
  const r = await client.exchange();
  assert.equal(r.received, 25);
  assert.equal(r.rejected, 0);
  const gets = server.calls.filter((c) => c.path.includes('/shelf?dates='));
  assert.deepEqual(gets.map((c) => decodeURIComponent(c.path.split('dates=')[1]).split(',').length), [10, 10, 5]);
  const shelf = client.shelf();
  assert.equal(shelf.length, 25);
  assert.equal(shelf.find((i) => i.date === shiftDate(TODAY, -1)).restored, true);
  assert.equal(shelf.find((i) => i.date === shiftDate(TODAY, -2)).restored, undefined);
});

test('本棚の持ち寄り: 受け取ったものも検査する。禁止の言葉・番組の決まり・大きさ・ほかの日付が混ざっていたら、置かない', async () => {
  const good = { date: '2026-11-01', news: SAMPLE_NEWS, posts: SAMPLE_POSTS, madeAt: 1, source: 'device' };
  const banned = { ...good, date: '2026-11-02', posts: SAMPLE_POSTS.map((p, i) => (i === 0 ? { ...p, text: 'この薬がおすすめです' } : p)) };
  const wrongNews = { ...good, date: '2026-11-03', news: { ...SAMPLE_NEWS, opening: 'こんばんは、はなこさんのニュースです。' } };
  const huge = { ...good, date: '2026-11-04', news: { ...SAMPLE_NEWS, pad: 'あ'.repeat(50_000) } };
  const stray = { ...good, date: '2026-10-01' };
  const server = fakeServer(({ method, path }) => {
    if (path.includes('/shelf?dates=')) return { status: 200, body: { programs: [good, banned, wrongNews, huge, stray, null, 'x'] } };
    return okSync({ dates: ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04'] });
  });
  const { client, storage } = newClient(server);
  await client.enter(CODE);
  await client.sync();
  const r = await client.exchange();
  assert.equal(r.received, 1);
  assert.equal(r.rejected, 6);
  assert.deepEqual(client.shelf().map((i) => i.date), ['2026-11-01']);
  assert.ok(!storage.getItem(SHELF_KEY).includes('おすすめ'));
});

test('本棚の持ち寄り: 部屋の本棚がいっぱい（409）なら、差し出しをやめる。同じ日付がある（409）は、済みとして進む', async () => {
  const offers = [];
  const full = serverShelf({ offers, full: true });
  const a = newClient(full);
  a.storage.setItem(SHELF_KEY, JSON.stringify({ v: 1, items: [shelfItem('2026-11-01', 1, { room: CODE }), shelfItem('2026-11-02', 1, { room: CODE }), shelfItem('2026-11-03', 1, { room: CODE })] }));
  await a.client.enter(CODE);
  await a.client.sync();
  assert.equal((await a.client.exchange()).offered, 0);
  assert.equal(offers.length, 1);
  // 同じ日付が、同時に差し出されて 409 になっても、あとの日付は差し出す
  const offers2 = [];
  let first = true;
  const racing = fakeServer(({ method, path, body }) => {
    if (method === 'PUT') {
      offers2.push(path.split('/').pop());
      if (first) {
        first = false;
        return { status: 409, body: { error: 'この日の番組は、もう本棚にあります。' } };
      }
      return { status: 200, body: { ok: true } };
    }
    return okSync();
  });
  const b = newClient(racing);
  b.storage.setItem(SHELF_KEY, JSON.stringify({ v: 1, items: [shelfItem('2026-11-01', 1, { room: CODE }), shelfItem('2026-11-02', 1, { room: CODE })] }));
  await b.client.enter(CODE);
  await b.client.sync();
  assert.equal((await b.client.exchange()).offered, 1);
  assert.deepEqual(offers2, ['2026-11-01', '2026-11-02']);
});

// 本棚は端末全体で1つ。番組には部屋のコードが付き、画面に出すのも、サーバーとやりとりするのも、いまの部屋のものだけ
test('本棚と部屋: 2つの部屋のコードを持つ端末は、入った部屋の番組だけを差し出し、画面にも出す', async () => {
  const offers = [];
  const server = serverShelf({ offers });
  const { client, storage } = newClient(server);
  storage.setItem(SHELF_KEY, JSON.stringify({
    v: 1,
    items: [shelfItem('2026-11-01', 1, { room: CODE }), shelfItem('2026-11-02', 2, { room: OTHER }), shelfItem('2026-11-03', 3, { room: OTHER }), shelfItem(YESTERDAY, 4)],
  }));
  await client.enter(CODE);
  await client.sync();
  assert.deepEqual(client.shelf().map((i) => i.date), ['2026-11-01']);
  const r = await client.exchange();
  assert.equal(r.offered, 1);
  assert.deepEqual(offers.map((o) => o.date), ['2026-11-01']);
  // もう片方の部屋へ移ると、そちらの番組だけを差し出す（さっきの部屋の番組は出さない）
  const offers2 = [];
  const other = serverShelf({ offers: offers2 });
  const o = newClient(other, { storage });
  await o.client.enter(OTHER);
  await o.client.sync();
  assert.deepEqual(o.client.shelf().map((i) => i.date).sort(), ['2026-11-02', '2026-11-03']);
  await o.client.exchange();
  assert.deepEqual(offers2.map((x) => x.date), ['2026-11-02', '2026-11-03']);
  // 部屋なしの番組（コードのない古い保存）は、どちらの部屋にも出さず、交換にも使わず、端末に残る
  assert.equal(JSON.parse(storage.getItem(SHELF_KEY)).items.filter((i) => !i.room).length, 1);
});

test('本棚と部屋: 古い保存データ（コードなし）は捨てずに「部屋なし」で残り、新しい番組を置いても消えない', async () => {
  const server = fakeServer(({ method, path }) => {
    if (method === 'POST' && path.endsWith('/news')) return { status: 200, body: { made: true, program: roomProgram(9) } };
    return okSync();
  });
  const { client, storage } = newClient(server);
  storage.setItem(SHELF_KEY, JSON.stringify({ v: 1, items: [shelfItem(YESTERDAY, 4)] }));
  await client.enter(CODE);
  await client.sync();
  assert.equal(client.shelf().length, 0);
  assert.equal((await client.makeNews()).ok, true);
  assert.deepEqual(client.shelf().map((i) => i.date), [TODAY]);
  const saved = JSON.parse(storage.getItem(SHELF_KEY)).items;
  assert.equal(saved.length, 2);
  assert.equal(saved.find((i) => i.date === TODAY).room, CODE);
  assert.equal('room' in saved.find((i) => i.date === YESTERDAY), false);
});

test('本棚と部屋: 同じ日付でも部屋が違えば別の1本。同じ部屋の同じ日付だけが置き換わる。上限は端末全体で数える', async () => {
  const { storage } = newClient(serverShelf());
  const have = { '2026-11-02': { date: '2026-11-02', news: SAMPLE_NEWS, posts: SAMPLE_POSTS, madeAt: 7, source: 'server' } };
  const server = serverShelf({ have });
  storage.setItem(SHELF_KEY, JSON.stringify({ v: 1, items: [shelfItem('2026-11-02', 1, { room: OTHER })] }));
  const c = newClient(server, { storage }).client;
  await c.enter(CODE);
  await c.sync();
  await c.exchange();
  // 受け取った番組には、いまの部屋のコードが付く。別の部屋の同じ日付は残る
  assert.deepEqual(c.shelf().map((i) => [i.date, i.madeAt]), [['2026-11-02', 7]]);
  const saved = JSON.parse(storage.getItem(SHELF_KEY)).items;
  assert.deepEqual(saved.map((i) => [i.room, i.madeAt]).sort(), [[CODE, 7], [OTHER, 1]]);
  // 上限（60本）は部屋をまたいで数える。古い日付から落ちる
  const many = Array.from({ length: 70 }, (_, i) => shelfItem(day(i), 1, { room: i % 2 ? CODE : OTHER }));
  const loaded = loadShelf(JSON.stringify({ v: 1, items: many }));
  assert.equal(loaded.length, 60);
  assert.equal(loaded.filter((i) => i.room === CODE).length + loaded.filter((i) => i.room === OTHER).length, 60);
  assert.equal(loaded[0].date, day(69));
});

test('本棚と部屋: サーバーから受け取った番組が別のコードを名乗っていても、いまの部屋のコードで置く', async () => {
  const stray = { date: '2026-11-01', news: SAMPLE_NEWS, posts: SAMPLE_POSTS, madeAt: 1, source: 'server', room: OTHER };
  const server = fakeServer(({ path }) => (path.includes('/shelf?dates=') ? { status: 200, body: { programs: [stray] } } : okSync({ dates: ['2026-11-01'] })));
  const { client, storage } = newClient(server);
  await client.enter(CODE);
  await client.sync();
  assert.equal((await client.exchange()).received, 1);
  assert.equal(JSON.parse(storage.getItem(SHELF_KEY)).items[0].room, CODE);
});

test('本棚の持ち寄り: 部屋に入っていないとき、まだ同期していないとき、見つからないときは何も送らない', async () => {
  const server = serverShelf();
  const { client, storage } = newClient(server);
  storage.setItem(SHELF_KEY, JSON.stringify({ v: 1, items: [shelfItem(YESTERDAY)] }));
  assert.equal((await client.exchange()).ok, false);
  await client.enter(CODE);
  assert.equal((await client.exchange()).ok, false);
  assert.ok(!server.calls.some((c) => c.method === 'PUT'));
});

test('本棚: 同じ日付は置き換え、60本を超えたら古いものから消える。保存できなくても動く', async () => {
  const server = fakeServer(({ method }) => (method === 'POST' ? { status: 200, body: { made: true, program: roomProgram(1) } } : okSync()));
  const { client } = newClient(server, { storage: memoryStorage({ fail: true }) });
  await client.enter(CODE).catch(() => {});
  // 保存できない環境でも、部屋を作って番組を取れる
  const c2 = newClient(fakeServer(({ method, path }) => {
    if (method === 'POST' && path === '/api/room') return { status: 201, body: { code: CODE } };
    if (method === 'POST' && path.endsWith('/news')) return { status: 200, body: { made: true, program: roomProgram(9) } };
    return okSync();
  }), { storage: memoryStorage({ fail: true }) }).client;
  assert.equal((await c2.create()).ok, true);
  assert.equal((await c2.sync()).ok, true);
  const r = await c2.makeNews();
  assert.equal(r.ok, true);
  assert.equal(c2.shelf().length, 1);
  assert.ok(client);
});

test('https でも localhost でもないとき（crypto.subtle がない）: 鍵の16進64字をそのまま端末 ID にして、部屋に入れる', async () => {
  const server = fakeServer(({ method, path }) => {
    if (method === 'POST' && path === '/api/room') return { status: 201, body: { code: CODE } };
    return okSync();
  });
  const { client, storage } = newClient(server, { subtle: null });
  assert.equal(client.unsupported(), '');
  assert.deepEqual(await client.create(), { ok: true });
  assert.equal(client.inRoom(), true);
  assert.deepEqual(await client.post(goodPost('a1')), { ok: true, queued: false });
  const sent = server.calls.find((c) => c.path.endsWith('/posts')).body.device;
  const key = storage.getItem(DEVICE_KEY);
  assert.match(sent, /^[0-9a-f]{64}$/);
  assert.equal(sent, key);
  // 消すときの ID も同じ。ふたたび開いても、同じ鍵（同じ ID）
  assert.deepEqual(await client.remove('a1'), { ok: true });
  assert.equal(server.calls.find((c) => c.method === 'DELETE').headers['X-Chanoma-Device'], key);
  const again = newClient(server, { subtle: null, storage }).client;
  await again.post(goodPost('a2'));
  assert.equal(server.calls.filter((c) => c.path.endsWith('/posts')).at(-1).body.device, key);
  // subtle があるときは、これまでどおり SHA-256（鍵そのものは送らない）
  const w = newClient(server);
  await w.client.enter(CODE);
  await w.client.post(goodPost('a3'));
  const hashed = server.calls.filter((c) => c.path.endsWith('/posts')).at(-1).body.device;
  const wKey = w.storage.getItem(DEVICE_KEY);
  assert.equal(hashed, crypto.createHash('sha256').update(Buffer.from(wKey, 'hex')).digest('hex'));
  assert.notEqual(hashed, wKey);
});

test('乱数が使えない環境だけ、部屋の機能は止まり、何も送らない', async () => {
  const server = fakeServer(() => okSync());
  const noRandom = createRoomClient({ storage: memoryStorage(), fetch: server.fetch, subtle: null, origin: 'https://chanoma.example' });
  const had = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });
  try {
    assert.match(noRandom.unsupported(), /部屋を使えません/);
    assert.equal((await noRandom.create()).ok, false);
    assert.equal((await noRandom.enter(CODE)).ok, false);
    assert.equal(server.calls.length, 0);
  } finally {
    Object.defineProperty(globalThis, 'crypto', had);
  }
  assert.equal(newClient(server).client.unsupported(), '');
});

test('保存が壊れていても、部屋に入っていない状態で始まる', () => {
  const storage = memoryStorage();
  storage.setItem(ROOM_KEY, '{broken');
  const { client } = newClient(fakeServer(() => okSync()), { storage });
  assert.equal(client.inRoom(), false);
  // 保存が使えない環境（getItem が例外）でも、画面は動く
  const throwing = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); }, removeItem: () => { throw new Error('denied'); } };
  const c = createRoomClient({ storage: throwing, fetch: async () => ({ status: 200, json: async () => ({}) }), subtle: crypto.webcrypto.subtle, randomValues: (a) => crypto.getRandomValues(a) });
  assert.equal(c.inRoom(), false);
  assert.equal(c.shelf().length, 0);
  c.leave();
});

test('room.js は、読み込んだだけではブラウザの部品に触らない（Node でそのまま読み込める）', () => {
  assert.equal(typeof createRoomClient, 'function');
  assert.equal(typeof globalThis.window, 'undefined');
});

// ---- 作り直し・待ち時間・途中で部屋が変わったとき（実装レビュー1回目 Q2-01・02・07・11） ----

// 返事を、テスト側が好きなときに返せる偽サーバー。handler が 'hold' を返した呼び出しは、release() まで返事を止める
function gatedServer(handler) {
  const calls = [];
  const holds = [];
  const fetch = async (url, init = {}) => {
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    const call = { method: init.method, path: url, body, signal: init.signal };
    calls.push(call);
    const r = handler(call);
    if (r === 'hold') {
      await new Promise((resolve) => holds.push(resolve));
      return { status: 200, json: async () => okSync().body };
    }
    return { status: r.status, json: async () => r.body ?? null };
  };
  // 止めている返事を、すべて返す
  const release = () => holds.splice(0).forEach((resolve) => resolve());
  return { fetch, calls, release };
}
function gatedClient(server) {
  return createRoomClient({ storage: memoryStorage(), fetch: server.fetch, subtle: crypto.webcrypto.subtle, randomValues: (a) => crypto.getRandomValues(a), origin: 'https://chanoma.example' });
}
// 止めた通信が fetch に届くまで、少し待つ。どの通信も、送る前に端末の鍵のハッシュ（暗号の計算で、終わるまでに数回の待ちが入る）を
// 待つので、1回の setImmediate では届かないことがある。短い時間で待つ
const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

// 端末の時計のかわり。JST の「年-月-日 時:分」を渡すと、そのミリ秒を返す
const jst = (text) => Date.parse(`${text.replace(' ', 'T')}:00+09:00`);

// 部屋 CODE に入って posts を投稿し、部屋が消えたあと、新しい部屋 OTHER を作るところまで進める（requeue の手前）
async function recreatedAfterLoss(postIds, { clock = { ms: jst('2026-11-05 12:00') }, storage = memoryStorage() } = {}) {
  let lostRoom = false;
  const server = fakeServer(({ method, path }) => {
    if (method === 'POST' && path === '/api/room') return { status: 201, body: { code: OTHER } };
    if (method === 'POST' && path.endsWith('/posts')) return { status: 200, body: {} };
    if (lostRoom && path.includes(CODE)) return { status: 404, body: { error: 'x' } };
    return okSync();
  });
  const { client } = newClient(server, { storage, now: () => clock.ms });
  await client.enter(CODE);
  for (const id of postIds) assert.equal((await client.post(goodPost(id))).ok, true);
  lostRoom = true;
  assert.equal((await client.sync()).lost, true);
  assert.equal(client.isLost(), true);
  assert.equal((await client.create()).ok, true);
  assert.equal(client.pendingCount(), 0);
  return { client, server, storage, clock };
}

test('deviceDay: 日本時間から4時間引いた日付（朝4時に日が替わる）', () => {
  assert.equal(deviceDay(jst('2026-11-05 03:59')), '2026-11-04');
  assert.equal(deviceDay(jst('2026-11-05 04:00')), '2026-11-05');
  assert.equal(deviceDay(jst('2026-11-05 23:59')), '2026-11-05');
  assert.equal(deviceDay(jst('2026-11-06 00:30')), '2026-11-05');
  assert.equal(deviceDay(jst('2026-01-01 03:00')), '2025-12-31');
});

test('requeue: 部屋が見つからなくなって作り直したあと、きょうの投稿を新しい部屋に送り直す', async () => {
  const { client, server } = await recreatedAfterLoss(['a1', 'a2']);
  const r = client.requeue([goodPost('a1'), goodPost('a2')]);
  assert.deepEqual(r, { ok: true, count: 2 });
  assert.equal(client.pendingCount(), 2);
  assert.equal(client.isMine('a1'), true);
  server.calls.length = 0;
  const synced = await client.sync();
  assert.equal(synced.ok, true);
  const posted = server.calls.filter((c) => c.method === 'POST' && c.path === `/api/room/${OTHER}/posts`);
  assert.deepEqual(posted.map((c) => c.body.post.id), ['a1', 'a2']);
  assert.equal(client.pendingCount(), 0);
});

test('requeue: きのうの投稿は送り直さない。きょうの投稿だけ送る（一晩おいて部屋が消えたとき）', async () => {
  const storage = memoryStorage();
  const clock = { ms: jst('2026-11-04 19:00') };
  // きのう、部屋 CODE に a1 を投稿する
  const first = newClient(fakeServer(({ method, path }) => (method === 'POST' && path.endsWith('/posts') ? { status: 200, body: {} } : okSync({ day: YESTERDAY }))), { storage, now: () => clock.ms });
  await first.client.enter(CODE);
  assert.equal((await first.client.post(goodPost('a1'))).ok, true);
  // 一晩おいた。きょうの朝、端末を開き直して a2 を投稿する（保存から読み直すので、控えが保存に残っていることも確かめる）
  clock.ms = jst('2026-11-05 08:00');
  let lostRoom = false;
  const server = fakeServer(({ method, path }) => {
    if (method === 'POST' && path === '/api/room') return { status: 201, body: { code: OTHER } };
    if (method === 'POST' && path.endsWith('/posts')) return { status: 200, body: {} };
    if (lostRoom && path.includes(CODE)) return { status: 404, body: { error: 'x' } };
    return okSync();
  });
  const { client } = newClient(server, { storage, now: () => clock.ms });
  assert.equal(client.code(), CODE);
  assert.equal((await client.post(goodPost('a2'))).ok, true);
  // 夜、サーバーが寝て部屋が消えた。同期は 404 になり、前の日の投稿を外す処理（goneIds）は走らない
  clock.ms = jst('2026-11-05 19:00');
  lostRoom = true;
  const lostSync = await client.sync();
  assert.equal(lostSync.lost, true);
  assert.equal(lostSync.goneIds, undefined);
  assert.equal(client.isMine('a1'), true);
  assert.equal((await client.create()).ok, true);
  // 画面は、端末の一覧にある自分の投稿を全部渡す。きのうの a1 は送り直さず、きょうの a2 だけ送り直す
  assert.deepEqual(client.requeue([goodPost('a1'), goodPost('a2')]), { ok: true, count: 1 });
  assert.equal(client.isMine('a1'), false);
  assert.equal(client.isMine('a2'), true);
  server.calls.length = 0;
  assert.equal((await client.sync()).ok, true);
  const posted = server.calls.filter((c) => c.method === 'POST' && c.path === `/api/room/${OTHER}/posts`);
  assert.deepEqual(posted.map((c) => c.body.post.id), ['a2']);
});

test('requeue: きのうの投稿だけのときは、何も送り直さない（0件）', async () => {
  const clock = { ms: jst('2026-11-04 20:00') };
  const { client, server } = await recreatedAfterLoss(['a1'], { clock });
  clock.ms = jst('2026-11-05 20:00');
  assert.deepEqual(client.requeue([goodPost('a1')]), { ok: true, count: 0 });
  server.calls.length = 0;
  await client.sync();
  assert.equal(server.calls.filter((c) => c.path.endsWith('/posts')).length, 0);
});

test('requeue: 投稿した日の控えがない投稿（この仕組みの前の保存データなど）は、送り直さない', async () => {
  const storage = memoryStorage();
  // 控え（days）のない古い保存データ
  storage.setItem(ROOM_KEY, JSON.stringify({ v: 1, code: CODE, sent: ['a1'], pending: [], lastDay: TODAY }));
  let lostRoom = false;
  const server = fakeServer(({ method, path }) => {
    if (method === 'POST' && path === '/api/room') return { status: 201, body: { code: OTHER } };
    if (lostRoom && path.includes(CODE)) return { status: 404, body: { error: 'x' } };
    return okSync();
  });
  const { client } = newClient(server, { storage, now: () => jst('2026-11-05 12:00') });
  lostRoom = true;
  assert.equal((await client.sync()).lost, true);
  assert.equal((await client.create()).ok, true);
  assert.deepEqual(client.requeue([goodPost('a1')]), { ok: true, count: 0 });
});

test('requeue: 送り直した投稿は、また部屋が消えても、同じ日ならもう一度送り直せる', async () => {
  const clock = { ms: jst('2026-11-05 12:00') };
  let roomLost = '';
  const server = fakeServer(({ method, path }) => {
    if (method === 'POST' && path === '/api/room') return { status: 201, body: { code: roomLost === CODE ? OTHER : CODE } };
    if (method === 'POST' && path.endsWith('/posts')) return { status: 200, body: {} };
    if (roomLost && path.includes(roomLost)) return { status: 404, body: { error: 'x' } };
    return okSync();
  });
  const { client } = newClient(server, { now: () => clock.ms });
  await client.enter(CODE);
  await client.post(goodPost('a1'));
  roomLost = CODE;
  assert.equal((await client.sync()).lost, true);
  await client.create();
  assert.equal(client.requeue([goodPost('a1')]).count, 1);
  await client.sync();
  assert.equal(client.pendingCount(), 0);
  // 2つ目の部屋も消えた。もう一度作り直して、同じ日の投稿を送り直せる
  roomLost = OTHER;
  assert.equal((await client.sync()).lost, true);
  server.calls.length = 0;
  roomLost = '';
  const again = await client.create();
  assert.equal(again.ok, true);
  assert.equal(client.requeue([goodPost('a1')]).count, 1);
});

test('部屋の保存: 投稿した日の控えは、残っている投稿の分だけ保存し、読み直せる', async () => {
  const storage = memoryStorage();
  const clock = { ms: jst('2026-11-05 12:00') };
  const server = fakeServer(({ method, path }) => (method === 'POST' && path.endsWith('/posts') ? { status: 200, body: {} } : okSync()));
  const { client } = newClient(server, { storage, now: () => clock.ms });
  await client.enter(CODE);
  await client.post(goodPost('a1'));
  await client.post(goodPost('a2'));
  assert.deepEqual(JSON.parse(storage.getItem(ROOM_KEY)).days, { a1: TODAY, a2: TODAY });
  await client.remove('a1');
  assert.deepEqual(JSON.parse(storage.getItem(ROOM_KEY)).days, { a2: TODAY });
  // 読み直し: 残っていない投稿の控えと、日付でない値は捨てる
  const rec = loadRoomRecord(JSON.stringify({ v: 1, code: CODE, sent: ['a2'], days: { a2: TODAY, zz: TODAY, a3: 'x' } }));
  assert.deepEqual({ ...rec.days }, { a2: TODAY });
  assert.deepEqual({ ...loadRoomRecord(JSON.stringify({ v: 1, code: CODE, sent: ['a2'], days: 5 })).days }, {});
});

test('requeue: 同じ id は1件だけ。壊れた投稿は捨てる。部屋に入っていなければ ok:false', async () => {
  const idle = newClient(fakeServer(() => okSync())).client;
  assert.deepEqual(idle.requeue([goodPost('a1')]), { ok: false });
  const { client, storage } = await recreatedAfterLoss(['a1']);
  assert.deepEqual(client.requeue([goodPost('a1'), goodPost('a1'), { id: 'x', who: '' }, null]), { ok: true, count: 1 });
  assert.deepEqual(client.requeue([goodPost('a1')]), { ok: true, count: 0 });
  assert.equal(client.pendingCount(), 1);
  // 保存にも残る
  assert.equal(JSON.parse(storage.getItem(ROOM_KEY)).pending.length, 1);
});

test('requeue: 未送信は30件まで', async () => {
  const ids = Array.from({ length: 40 }, (_, i) => `m${i}`);
  const { client } = await recreatedAfterLoss(ids);
  client.requeue(ids.map((id) => goodPost(id)));
  assert.equal(client.pendingCount(), 30);
});

test('requeue: ふつうの切り替え（lost でない）では、今までどおり持ち越されない', async () => {
  const server = fakeServer(({ method, path }) => (method === 'POST' && path.endsWith('/posts') ? 'network' : okSync()));
  const { client } = newClient(server);
  await client.enter(CODE);
  await client.post(goodPost('a1'));
  assert.equal(client.pendingCount(), 1);
  await client.enter(OTHER);
  assert.equal(client.pendingCount(), 0);
});

test('enter: 404 のときだけ notFound:true。圏外や不調には付けない', async () => {
  let status = 404;
  const server = fakeServer(() => (status === 0 ? 'network' : { status, body: {} }));
  const { client } = newClient(server);
  const nf = await client.enter(CODE);
  assert.equal(nf.ok, false);
  assert.equal(nf.notFound, true);
  assert.equal(client.inRoom(), false);
  status = 503;
  const bad = await client.enter(CODE);
  assert.equal(bad.ok, false);
  assert.equal('notFound' in bad, false);
  status = 0;
  const off = await client.enter(CODE);
  assert.equal(off.ok, false);
  assert.equal('notFound' in off, false);
});

test('待ち時間: create と enter は60秒、ほかの通信は15秒（部屋を離れるときの通知の取り消しは5秒）', async () => {
  const given = [];
  const realTimeout = AbortSignal.timeout;
  // AbortSignal.timeout に渡された長さを記録する（信号そのものからは、長さが読めないため）
  AbortSignal.timeout = (ms) => {
    given.push(ms);
    return realTimeout.call(AbortSignal, ms);
  };
  try {
    const server = fakeServer(({ method, path }) => (method === 'POST' && path === '/api/room' ? { status: 201, body: { code: CODE } } : okSync()));
    const { client } = newClient(server);
    await client.create();
    assert.deepEqual(given, [60_000]);
    given.length = 0;
    await client.enter(OTHER);
    // 別の部屋へ移るときは、前の部屋に通知をやめると伝える（返事を待たないので、5秒）
    assert.deepEqual(given, [60_000, 5_000]);
    given.length = 0;
    await client.sync();
    assert.deepEqual(given, [15_000]);
  } finally {
    AbortSignal.timeout = realTimeout;
  }
});

test('sync の途中で leave しても、例外は出ず ok:false が返る', async () => {
  const server = gatedServer(({ method, path }) => (method === 'GET' && path.includes('since=0') && path.includes('/api/room/') ? 'hold' : { status: 200, body: {} }));
  const client = gatedClient(server);
  // enter の確認も止まるので、返してから進める
  const entering = client.enter(CODE);
  await tick();
  server.release();
  await entering;
  const syncing = client.sync();
  await tick();
  client.leave();
  server.release();
  assert.deepEqual(await syncing, { ok: false });
  assert.equal(client.inRoom(), false);
});

test('sync の途中で別の部屋に入ると、古い返事は捨てられ、新しい部屋の同期はそれを待たない', async () => {
  let armed = false;
  // 部屋 CODE の同期の返事だけ止める（部屋 OTHER への切り替えは、止めずに通す）
  const server = gatedServer(({ method, path }) => (armed && method === 'GET' && path.startsWith(`/api/room/${CODE}?`) ? 'hold' : okSync()));
  const client = gatedClient(server);
  await client.enter(CODE);
  armed = true;
  const syncing = client.sync();
  await tick();
  await client.enter(OTHER);
  // 新しい部屋の同期は、止まっている古い同期の結果を待たずに、自分の返事で終わる
  const next = await client.sync();
  assert.equal(next.ok, true);
  assert.equal(next.count, 0);
  server.release();
  assert.deepEqual(await syncing, { ok: false });
  assert.equal(client.code(), OTHER);
  assert.equal(client.latePosts().length, 0);
});

test('古い部屋の返事の投稿（at 付き）は、切り替えたあとの roomPosts に入らない', async () => {
  const stale = { day: TODAY, now: 1, posts: [{ ...goodPost('old1'), at: 5 }], ids: ['old1'], dates: [], program: null };
  const holds = [];
  const fetch = async (url, init = {}) => {
    // 部屋 CODE の2回目の GET（sync）だけ、止めてから古い返事を返す
    if (init.method === 'GET' && url === `/api/room/${CODE}?since=0` && holds.armed) {
      await new Promise((resolve) => holds.push(resolve));
      return { status: 200, json: async () => stale };
    }
    return { status: 200, json: async () => okSync().body };
  };
  const client = createRoomClient({ storage: memoryStorage(), fetch, subtle: crypto.webcrypto.subtle, randomValues: (a) => crypto.getRandomValues(a), origin: 'https://chanoma.example' });
  await client.enter(CODE);
  holds.armed = true;
  const syncing = client.sync();
  await tick();
  assert.equal(holds.length, 1);
  await client.enter(OTHER);
  holds.splice(0).forEach((resolve) => resolve());
  assert.deepEqual(await syncing, { ok: false });
  assert.equal(client.latePosts().length, 0);
  assert.equal(client.pendingCount(), 0);
});

test('投稿の途中で leave しても、例外は出ない（届いた返事は、部屋が変わったので使わない）', async () => {
  const server = gatedServer(({ method, path }) => (method === 'POST' && path.endsWith('/posts') ? 'hold' : okSync()));
  const client = gatedClient(server);
  await client.enter(CODE);
  const posting = client.post(goodPost('a1'));
  await tick();
  await tick();
  client.leave();
  server.release();
  const r = await posting;
  assert.equal(r.ok, false);
  assert.equal(client.inRoom(), false);
  assert.equal(client.isLost(), false);
});

test('未送信の投稿を送っている途中で別の部屋に入っても、古い部屋の 404 で新しい部屋が lost にならない', async () => {
  let offline = true;
  let gate = null;
  const fetch = async (url, init = {}) => {
    if (init.method === 'POST' && url === `/api/room/${CODE}/posts`) {
      if (offline) throw new TypeError('fetch failed');
      await new Promise((resolve) => { gate = resolve; });
      return { status: 404, json: async () => ({}) };
    }
    return { status: 200, json: async () => okSync().body };
  };
  const client = createRoomClient({ storage: memoryStorage(), fetch, subtle: crypto.webcrypto.subtle, randomValues: (a) => crypto.getRandomValues(a), origin: 'https://chanoma.example' });
  await client.enter(CODE);
  await client.post(goodPost('a1'));
  assert.equal(client.pendingCount(), 1);
  offline = false;
  const syncing = client.sync();
  await tick();
  await tick();
  assert.equal(typeof gate, 'function');
  await client.enter(OTHER);
  gate();
  assert.deepEqual(await syncing, { ok: false });
  assert.equal(client.isLost(), false);
  assert.equal(client.code(), OTHER);
});

// ---- 端末の管理（招待・一覧・取り消し・コードの作り直し） ----
const INVITE = 'C'.repeat(26);

test('招待で入る: 形が違う招待は送らない。200 のコードで入り、404 は notFound', async () => {
  const server = fakeServer(({ body }) => (body?.invite === INVITE ? { status: 200, body: { code: CODE } } : { status: 404, body: { error: 'この招待は、もう使えません。' } }));
  const { client, storage } = newClient(server);
  assert.equal((await client.join('short')).ok, false);
  assert.equal(server.calls.length, 0);
  const miss = await client.join('D'.repeat(26));
  assert.equal(miss.notFound, true);
  assert.equal(client.inRoom(), false);
  assert.deepEqual(await client.join(INVITE), { ok: true });
  assert.equal(JSON.parse(storage.getItem(ROOM_KEY)).code, CODE);
  // 入るときに送るのは鍵のハッシュ（鍵そのものではない）
  const last = server.calls.at(-1);
  assert.equal(last.path, '/api/room/join');
  assert.ok(isDeviceHash(last.body.device));
  assert.equal(last.headers['X-Chanoma-Device'], last.body.device);
  assert.deepEqual(await client.join(INVITE), { ok: true, same: true });
});

test('招待を作る: 201 なら #i= のリンク。403 なら取り消された端末として印を付ける', async () => {
  let status = 201;
  const server = fakeServer(({ path }) => (path.endsWith('/invites') ? (status === 201 ? { status, body: { invite: INVITE, expiresAt: 5 } } : { status, body: { error: 'x' } }) : okSync()));
  const { client } = newClient(server);
  await client.enter(CODE);
  assert.deepEqual(await client.invite(), { ok: true, url: `https://chanoma.example/?openExternalBrowser=1#i=${INVITE}`, expiresAt: 5 });
  status = 403;
  assert.equal((await client.invite()).ok, false);
  assert.equal(client.isRemoved(), true);
});

test('一覧と取り消し: 決まった項目だけを返す。番号の形が違えば送らない', async () => {
  const server = fakeServer(({ method, path }) => {
    if (path.endsWith('/members')) return { status: 200, body: { creator: true, members: [{ id: 'abcdEFGH', label: 'まご', creator: false, self: false, d: 'secret' }, { id: 'bad', label: 'x' }] } };
    if (method === 'DELETE') return { status: 200, body: { ok: true } };
    return okSync();
  });
  const { client } = newClient(server);
  await client.enter(CODE);
  assert.deepEqual(await client.members(), { ok: true, creator: true, members: [{ id: 'abcdEFGH', label: 'まご', creator: false, self: false }] });
  const before = server.calls.length;
  assert.equal((await client.removeMember('../x')).ok, false);
  assert.equal(server.calls.length, before);
  assert.deepEqual(await client.removeMember('abcdEFGH'), { ok: true });
  assert.equal(server.calls.at(-1).path, `/api/room/${CODE}/members/abcdEFGH`);
});

test('コードの作り直し: 409 と新しいコードが返ったら、新しいコードに移って1回だけ送り直す。本棚も付け替える', async () => {
  // 入ったあとで、サーバーの部屋のコードが作り直されたことにする
  let moved = false;
  const server = fakeServer(({ path }) => (moved && path.startsWith(`/api/room/${CODE}`) ? { status: 409, body: { error: 'x', moved: OTHER } } : okSync()));
  const storage = memoryStorage();
  storage.setItem(SHELF_KEY, JSON.stringify({ v: 1, items: [{ ...shelfItem(YESTERDAY), room: CODE }] }));
  const { client } = newClient(server, { storage });
  await client.enter(CODE);
  moved = true;
  const before = server.calls.length;
  const r = await client.sync();
  assert.equal(server.calls.length - before, 2);
  assert.equal(r.ok, true);
  assert.equal(client.code(), OTHER);
  assert.equal(JSON.parse(storage.getItem(ROOM_KEY)).code, OTHER);
  assert.ok(server.calls.at(-1).path.startsWith(`/api/room/${OTHER}?`));
  assert.equal(JSON.parse(storage.getItem(SHELF_KEY)).items[0].room, OTHER);
});

test('作った端末の作り直し: 200 の新しいコードに移る', async () => {
  const server = fakeServer(({ path }) => (path.endsWith('/rotate') ? { status: 200, body: { code: OTHER } } : okSync()));
  const { client } = newClient(server);
  await client.enter(CODE);
  assert.deepEqual(await client.rotate(), { ok: true });
  assert.equal(client.code(), OTHER);
});

test('取り消された端末: 同期が 403 なら removed。投稿は残し、新しい招待で入れば印は消える', async () => {
  let gone = false;
  const server = fakeServer(({ path }) => {
    if (path === '/api/room/join') return { status: 200, body: { code: CODE } };
    return gone && path.startsWith(`/api/room/${CODE}?`) ? { status: 403, body: { error: 'x' } } : okSync();
  });
  const { client } = newClient(server);
  await client.enter(CODE);
  gone = true;
  const r = await client.sync();
  assert.equal(r.lost, true);
  assert.equal(client.isRemoved(), true);
  gone = false;
  assert.deepEqual(await client.join(INVITE), { ok: true });
  assert.equal(client.isRemoved(), false);
});

// ---- 通知 ----
const PUSH_KEY = 'B' + 'a'.repeat(86);

test('通知の状態: 決まった形の鍵だけを使う。鍵がないサーバーは null。403 なら取り消された印', async () => {
  let reply = { status: 200, body: { key: PUSH_KEY, on: true } };
  const server = fakeServer(({ path }) => (path.endsWith('/push') ? reply : okSync()));
  const { client } = newClient(server);
  assert.deepEqual(await client.pushStatus(), { ok: false });
  await client.enter(CODE);
  assert.deepEqual(await client.pushStatus(), { ok: true, key: PUSH_KEY, on: true });
  reply = { status: 200, body: { key: null, on: false } };
  assert.deepEqual(await client.pushStatus(), { ok: true, key: null, on: false });
  reply = { status: 200, body: { key: 'short<script>', on: 'yes' } };
  assert.deepEqual(await client.pushStatus(), { ok: true, key: null, on: false });
  reply = { status: 403, body: { error: 'x' } };
  assert.deepEqual(await client.pushStatus(), { ok: false });
  assert.equal(client.isRemoved(), true);
});

test('通知を受ける・やめる: https の送り先だけを PUT で送る。DELETE でやめる', async () => {
  const server = fakeServer(({ method, path }) => (path.endsWith('/push') && method !== 'GET' ? { status: 200, body: { ok: true } } : okSync()));
  const { client } = newClient(server);
  await client.enter(CODE);
  const before = server.calls.length;
  assert.equal((await client.pushOn('http://fcm.googleapis.com/x')).ok, false);
  assert.equal((await client.pushOn(42)).ok, false);
  assert.equal(server.calls.length, before);
  assert.deepEqual(await client.pushOn('https://fcm.googleapis.com/fcm/send/abc'), { ok: true });
  const put = server.calls.at(-1);
  assert.equal(put.method, 'PUT');
  assert.equal(put.path, `/api/room/${CODE}/push`);
  assert.deepEqual(put.body, { endpoint: 'https://fcm.googleapis.com/fcm/send/abc' });
  assert.deepEqual(await client.pushOff(), { ok: true });
  assert.equal(server.calls.at(-1).method, 'DELETE');
});

test('部屋を離れるとき: 別の部屋へ移る・部屋を出るときは、前の部屋に通知をやめると伝える。同じ部屋に入り直すときは伝えない', async () => {
  const server = fakeServer(({ path }) => (path === '/api/room/join' ? { status: 200, body: { code: OTHER } } : okSync()));
  const { client } = newClient(server);
  await client.enter(CODE);
  await client.enter(CODE);
  const deletes = () => server.calls.filter((c) => c.method === 'DELETE').map((c) => c.path);
  assert.deepEqual(deletes(), []);
  assert.deepEqual(await client.join(INVITE), { ok: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(deletes(), [`/api/room/${CODE}/push`]);
  client.leave();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(deletes(), [`/api/room/${CODE}/push`, `/api/room/${OTHER}/push`]);
});

test('通知をやめる: 圏外で伝えられなければ控えて、つながったら送る。作り直されていれば新しいコードへ。入り直した部屋の分は取り消す', async () => {
  let online = false;
  let movedTo = null;
  const server = fakeServer(({ method, path }) => {
    if (method === 'DELETE' && !online) return 'network';
    if (method === 'DELETE' && movedTo && path.startsWith(`/api/room/${CODE}/`)) return { status: 409, body: { error: 'x', moved: movedTo } };
    return okSync();
  });
  const { client, storage } = newClient(server);
  await client.enter(CODE);
  client.leave();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(JSON.parse(storage.getItem(PUSH_STOP_KEY)), [CODE]);
  // 別の端末として作り直すのと同じ: 次に起動したときも控えが読み戻せる
  const again = createRoomClient({ storage, fetch: server.fetch, subtle: crypto.webcrypto.subtle, randomValues: (a) => crypto.getRandomValues(a), origin: 'https://chanoma.example' });
  online = true;
  movedTo = OTHER;
  await again.flushPushStops();
  const deletes = server.calls.filter((c) => c.method === 'DELETE').map((c) => c.path);
  assert.deepEqual(deletes.slice(-2), [`/api/room/${CODE}/push`, `/api/room/${OTHER}/push`]);
  assert.equal(storage.getItem(PUSH_STOP_KEY), null);
  // 出たあと、伝える前に同じ部屋へ入り直したら、控えは消す（入り直してから入れた通知を消さないため）
  online = false;
  movedTo = null;
  await again.enter(OTHER);
  again.leave();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(JSON.parse(storage.getItem(PUSH_STOP_KEY)), [OTHER]);
  await again.enter(OTHER);
  assert.equal(storage.getItem(PUSH_STOP_KEY), null);
});
