// AI を使わない番組づくりのテスト。どんな投稿でも検査に通る番組ができること、外へ通信しないことを確かめる
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { makeHouseNews } from '../house-news.mjs';
import { ANIMALS, DEFAULT_ROLES, HEADLINES, NEXT_TOPICS, STAMPS, TODAY_TOPICS, WISH_DATE_TOPIC, checkNews, cleanPosts } from '../safe.js';
import { SAMPLE_POSTS } from '../sample.js';

const make = (posts) => {
  const cleaned = cleanPosts({ posts });
  assert.ok(cleaned.ok, cleaned.error);
  const r = makeHouseNews(cleaned.posts);
  assert.ok(r.ok, `${r.reason} ${JSON.stringify(posts)}`);
  return { news: r.news, posts: cleaned.posts };
};

test('見本の投稿で、全部の投稿が1回ずつ出る番組ができ、アプリが作った印が付く', () => {
  const { news, posts } = make(SAMPLE_POSTS);
  assert.equal(news.by, 'app');
  assert.deepEqual(news.segments.map((s) => s.from).sort(), posts.map((p) => p.id).sort());
  assert.equal(news.feature, 'そら特集');
  // もう一度検査しても印が残る（本棚と部屋を通っても、表示が変わらないように）
  assert.equal(checkNews(news, posts).news.by, 'app');
  assert.equal(checkNews({ ...news, by: 'x' }, posts).news.by, undefined);
});

test('ばらばらの投稿 2000 回で、いつも検査に通る', () => {
  let seed = 7;
  const rnd = (n) => (seed = (seed * 48271) % 2147483647) % n;
  const pick = (a) => a[rnd(a.length)];
  const names = ['', 'ゆき', 'ばあば♪', 'Baba_1', 'じぃじ', '田中'];
  for (let i = 0; i < 2000; i++) {
    const posts = Array.from({ length: 1 + rnd(i % 50 === 0 ? 30 : 7) }, (_, n) => {
      const base = { id: `p${n}`, who: pick([...DEFAULT_ROLES, 'ひいおばあちゃん', 'ポチ', 'たろう']), animal: pick(ANIMALS), name: pick(names) };
      if (rnd(5) === 0) return { ...base, kind: 'stamp', stamp: pick(STAMPS) };
      const topic = pick([...TODAY_TOPICS, ...NEXT_TOPICS]);
      return {
        ...base, topic, headline: pick(['', ...HEADLINES]), card: pick(['', 'なつかしいもの', 'こうえん']), text: pick(['', 'カレーを作った', 'おやすみなさい', 'こんばんは']),
        ...(topic === WISH_DATE_TOPIC ? { wishDate: '2027-01-03' } : {}),
      };
    });
    make(posts);
  }
});

test('投稿が司会の決まった文と同じでも、言いかえて番組ができる', () => {
  for (const text of ['こんばんは', 'おやすみなさい', 'テレ吉です', 'ごはんのお話です', 'つづいての投稿です', '今夜の番組は、ここまでです']) {
    const { news } = make([{ id: 'a', who: 'まご', topic: 'ごはん', text }]);
    assert.ok(![news.opening, news.closing, news.segments[0].host].some((s) => s.includes(text)), text);
  }
});

test('よびかたが長くても番組ができる', () => {
  make([{ id: 'a', who: 'あ'.repeat(10), name: 'い'.repeat(10), topic: 'そら' }]);
});

test('サーバー: ふだんは、API キーがあっても Claude を呼ばずに番組を返す', async () => {
  let calls = 0;
  const fake = http.createServer((req, res) => { calls++; res.end('{}'); }).listen(0, '127.0.0.1');
  await once(fake, 'listening');
  // ほかのテストとぶつからないよう、空いている番号を先に調べて使う
  const probe = http.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((r) => probe.close(r));
  const env = { ...process.env, PORT: String(port), CHANOMA_API_BASE: `http://127.0.0.1:${fake.address().port}`, ANTHROPIC_API_KEY: 'FAKE_TEST_KEY_NOT_A_REAL_KEY' };
  delete env.CHANOMA_AI;
  const child = spawn('node', ['server.mjs'], { cwd: fileURLToPath(new URL('..', import.meta.url)), env, stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    let log = '';
    child.stdout.on('data', (d) => (log += d));
    while (!log.includes('番組:')) await once(child.stdout, 'data');
    const base = `http://127.0.0.1:${port}`;
    const res = await fetch(`${base}/api/news`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ posts: SAMPLE_POSTS }) });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).by, 'app');
    assert.doesNotMatch(await (await fetch(`${base}/`)).text(), /data-ai="1"/);
    assert.equal(calls, 0);
  } finally {
    child.kill();
    fake.close();
  }
});
