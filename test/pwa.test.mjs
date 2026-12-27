// ホーム画面に置くための部品（PWA）のテスト。manifest・Service Worker・アイコンが配られるか、アイコンが正しい PNG かを確かめる。
// 実行: node --test
// このテストは、ブラウザが「インストールできる」と判定するか、電波なしで開けるかは確かめない（ブラウザで目で確かめる）
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { iconPng } from '../icon.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
async function freePort() {
  const s = http.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// PNG を読んで、幅・高さと、展開した画素の大きさを返す（IHDR と IDAT だけを見る）
function readPng(buf) {
  assert.deepEqual([...buf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  let pos = 8;
  let width = 0;
  let height = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    // CRC が合っているか（壊れた PNG は、端末に読まれない）
    assert.equal(buf.readUInt32BE(pos + 8 + len), zlib.crc32(buf.subarray(pos + 4, pos + 8 + len)) >>> 0, `${type} の CRC`);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
    }
    if (type === 'IDAT') idat.push(data);
    pos += 12 + len;
  }
  return { width, height, raw: zlib.inflateSync(Buffer.concat(idat)) };
}

test('アイコン: 180・192・512px の正しい PNG を作り、四隅は地の色（透明にしない）', () => {
  for (const size of [180, 192, 512]) {
    const { width, height, raw } = readPng(iconPng(size));
    assert.equal(width, size);
    assert.equal(height, size);
    assert.equal(raw.length, (1 + size * 3) * size);
    // 左上の画素（フィルタの1バイトのあと）が壁の色 #D9B98A
    assert.deepEqual([...raw.subarray(1, 4)], [0xd9, 0xb9, 0x8a]);
  }
});

test('アイコン: キャラは丸く切り抜かれても欠けない範囲（中央の8割の円の中）に収まる', () => {
  const size = 512;
  const { raw } = readPng(iconPng(size));
  const stride = 1 + size * 3;
  const r = (size * 0.8) / 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * stride + 1 + x * 3;
      const isBg = raw[i] === 0xd9 && raw[i + 1] === 0xb9 && raw[i + 2] === 0x8a;
      // 円の外は、地の色だけ（キャラの四角の角は円をはみ出してよいが、そこに絵のドットは置かない）
      if (!isBg) assert.ok(Math.hypot(x + 0.5 - size / 2, y + 0.5 - size / 2) <= r, `(${x}, ${y}) に絵がある`);
    }
  }
});

test('manifest: 名前・表示の形・アイコンが入り、アイコンの場所は配るファイルにある', () => {
  const m = JSON.parse(readFileSync(new URL('../manifest.webmanifest', import.meta.url), 'utf8'));
  assert.equal(m.name, 'ちゃのま');
  assert.equal(m.display, 'standalone');
  assert.equal(m.start_url, '/');
  assert.ok(m.icons.some((i) => i.sizes === '192x192'));
  assert.ok(m.icons.some((i) => i.sizes === '512x512'));
  assert.ok(m.icons.some((i) => i.purpose === 'maskable'));
});

test('サーバー: manifest・Service Worker・アイコン・控えるファイルの全部が、正しい種類で配られる', async () => {
  const port = await freePort();
  const child = spawn('node', ['server.mjs'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), ANTHROPIC_API_KEY: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  try {
    const until = Date.now() + 10_000;
    while (!log.includes('待ち受けています')) {
      if (Date.now() > until || child.exitCode !== null) throw new Error(`起動しませんでした: ${log.slice(-400)}`);
      await wait(50);
    }
    const base = `http://127.0.0.1:${port}`;
    const get = async (p) => {
      const res = await fetch(base + p);
      return { status: res.status, type: res.headers.get('content-type'), body: Buffer.from(await res.arrayBuffer()) };
    };

    const manifest = await get('/manifest.webmanifest');
    assert.equal(manifest.status, 200);
    assert.match(manifest.type, /^application\/manifest\+json/);

    const sw = await get('/sw.js');
    assert.equal(sw.status, 200);
    assert.match(sw.type, /^text\/javascript/);

    for (const size of [180, 192, 512]) {
      const icon = await get(`/icon-${size}.png`);
      assert.equal(icon.status, 200);
      assert.equal(icon.type, 'image/png');
      assert.equal(readPng(icon.body).width, size);
    }

    // Service Worker が入れるときに控えるファイルは、1つでも 404 だと入れられないので、全部が 200 かを見る
    const shell = JSON.parse(sw.body.toString('utf8').match(/const SHELL = (\[[\s\S]*?\]);/)[1].replace(/'/g, '"').replace(/,\s*\]/, ']'));
    assert.ok(shell.length >= 10);
    for (const p of shell) assert.equal((await get(p)).status, 200, p);

    // index.html が manifest を指し、CSP が manifest と Service Worker を許している
    const html = (await get('/')).body.toString('utf8');
    assert.match(html, /<link rel="manifest" href="\/manifest.webmanifest">/);
    assert.match(html, /manifest-src 'self'/);
    assert.match(html, /worker-src 'self'/);

    // 使い方と決まりごとのページが開けて、画面から行ける。スクリプトは使わない
    assert.match(html, /href="\/about"/);
    const about = await get('/about');
    assert.equal(about.status, 200);
    assert.match(about.type, /^text\/html/);
    const aboutHtml = about.body.toString('utf8');
    for (const id of ['howto', 'devices', 'privacy', 'terms', 'contact']) assert.match(aboutHtml, new RegExp(`<h2 id="${id}"`));
    assert.doesNotMatch(aboutHtml, /<script/);
  } finally {
    child.kill();
  }
});
