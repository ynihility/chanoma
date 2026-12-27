// ちゃのまのサーバー。画面のファイルを配り、Claude に番組を組んでもらう。
// 起動の形は2つ。ローカル（既定）は 1台での実演用で、POST /api/news で番組を作る。
// 公開（CHANOMA_PUBLIC=1）は家族の「部屋」だけを出し、/api/news は出さない。部屋は /api/room 以下にある。
// 外部ライブラリは使わず、Node の標準モジュールと組み込みの fetch だけで書く。
import http from 'node:http';
import crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
// 投稿と番組の検査は、画面でも使う safe.js に一本化している
import {
  CORNERS, FEATURES, REASONS, MAX_POSTS, MAX_PROGRAM_BYTES,
  cleanPosts, cleanPost, cleanDate, checkNews, checkPostWords, checkShelfProgram, isRoomCode, isDeviceHash, isDateKey,
  isInviteCode, isMemberId,
} from './safe.js';
import { makeHouseNews } from './house-news.mjs';
import { iconPng } from './icon.mjs';
import { openStore } from './store.mjs';
import { openSupabaseStore } from './supabase-store.mjs';
import { loadVapid, isPushEndpoint, sendPush } from './push.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
// 公開の形かどうか。公開では、ほかの端末（家族のスマホ）から届くように 0.0.0.0 で待ち受ける。
// ローカルでは、1台での実演が前提なので、ほかのパソコンからは届かないように 127.0.0.1 だけで待ち受ける
const PUBLIC = process.env.CHANOMA_PUBLIC === '1';
const HOST = PUBLIC ? '0.0.0.0' : '127.0.0.1';
const PORT = Number(process.env.PORT) || 8787;
// テストでは偽の API サーバーに向けられるように、送り先を環境変数で差し替えられるようにしている。
// Claude Code などが設定する ANTHROPIC_BASE_URL は、あえて読まない（本物の API に送るつもりが、別の接続先に
// 向いてしまうのを防ぐため）。テスト専用の名前 CHANOMA_API_BASE を指定したときだけ、差し替わる
const API_BASE = process.env.CHANOMA_API_BASE || 'https://api.anthropic.com';
const MODEL = 'claude-opus-5-5';
// AI（Claude）で番組を作るか。CHANOMA_AI=1 のときだけ使う。ふだんは、費用のかからないアプリの決まった言葉で作る（house-news.mjs）。
// API キーがあるだけでは使わない（キーを入れたままの置き場所で、知らないうちに料金がかからないように）
const AI_ON = process.env.CHANOMA_AI === '1';
const SYSTEM_PROMPT = await readFile(path.join(ROOT, 'prompt.txt'), 'utf8');

// 配ってよいファイルだけを並べる。.env やサーバーのコードを URL から読まれないようにするため
const STATIC_FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  // 使い方・プライバシーポリシー・利用のきまり・問い合わせ先
  '/about': ['about.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/safe.js': ['safe.js', 'text/javascript; charset=utf-8'],
  '/sound.js': ['sound.js', 'text/javascript; charset=utf-8'],
  '/voice.js': ['voice.js', 'text/javascript; charset=utf-8'],
  '/sprites.js': ['sprites.js', 'text/javascript; charset=utf-8'],
  '/pixel.js': ['pixel.js', 'text/javascript; charset=utf-8'],
  '/effects.js': ['effects.js', 'text/javascript; charset=utf-8'],
  '/sample.js': ['sample.js', 'text/javascript; charset=utf-8'],
  '/room.js': ['room.js', 'text/javascript; charset=utf-8'],
  '/level.js': ['level.js', 'text/javascript; charset=utf-8'],
  '/chanoma-room.js': ['chanoma-room.js', 'text/javascript; charset=utf-8'],
  // ホーム画面に置くための部品（PWA）。Service Worker は、サイト全体を受け持てるよう、いちばん上の場所から配る
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json; charset=utf-8'],
  '/sw.js': ['sw.js', 'text/javascript; charset=utf-8'],
  // 同梱フォントと、そのライセンス全文（OFL では、フォントと一緒にライセンスを配る決まり）
  '/fonts/ReggaeOne-Regular.ttf': ['fonts/ReggaeOne-Regular.ttf', 'font/ttf'],
  '/fonts/DotGothic16-Regular.ttf': ['fonts/DotGothic16-Regular.ttf', 'font/ttf'],
  '/fonts/ChanomaDot-Regular.ttf': ['fonts/ChanomaDot-Regular.ttf', 'font/ttf'],
  '/fonts/OFL-ReggaeOne.txt': ['fonts/OFL-ReggaeOne.txt', 'text/plain; charset=utf-8'],
  '/fonts/OFL-DotGothic16.txt': ['fonts/OFL-DotGothic16.txt', 'text/plain; charset=utf-8'],
  '/fonts/LICENSE-ChanomaDot.txt': ['fonts/LICENSE-ChanomaDot.txt', 'text/plain; charset=utf-8'],
};
// 配るファイルは、起動時に1回だけ読み、同じ Buffer を使い回す。要求のたびに読むと、受け取らない接続の数だけ
// フォント（約2MB）の写しがメモリに残るため。起動時に読めなかったファイルは、起動を止めずに 404 のままにする。
// ファイルを直したときは、サーバーを起動し直すと反映される
const STATIC_CACHE = new Map();
for (const [urlPath, [file]] of Object.entries(STATIC_FILES)) {
  try {
    let body = await readFile(path.join(ROOT, file));
    // AI を使うかどうかを画面に伝える。画面の説明（投稿の送り先など）を、実際の動きに合わせるため
    if (AI_ON && file === 'index.html') body = Buffer.from(body.toString('utf8').replace('<html lang="ja">', '<html lang="ja" data-ai="1">'));
    STATIC_CACHE.set(urlPath, body);
  } catch {
    // 読めないファイルは入れない（handleStatic が 404 を返す）
  }
}
// ホーム画面のアイコンは、画像ファイルを置かず、起動時に sprites.js のドット絵から作る（icon.mjs）。
// 180px は iPhone のホーム画面用（apple-touch-icon）
for (const size of [180, 192, 512]) {
  const urlPath = `/icon-${size}.png`;
  STATIC_FILES[urlPath] = [null, 'image/png'];
  STATIC_CACHE.set(urlPath, iconPng(size));
}
// 画面のファイルの応答で、接続に動きがないまま（受け取りが止まったまま）この長さがたったら、接続を切る。
// 送りの途中で少しずつ受け取っている端末の扱いは、置き場所の OS では確かめていないので、遅い回線でも約2MBが届く長さにしている。
// テストでは短い値に差し替えられる
const STATIC_SEND_TIMEOUT_MS = Number(process.env.CHANOMA_STATIC_SEND_TIMEOUT_MS) || 60_000;

// 30件 × 200文字のひとことが、日本語（1文字3バイト）で約22KBになる。それより余裕をもたせた上限
const MAX_BODY_BYTES = 32 * 1024;
// 同時に Claude を呼べる数。万一ほかから呼ばれ続けても、API の料金が一気に減らないようにする
const MAX_IN_FLIGHT = 3;
let inFlight = 0;
// 時間あたりの呼び出し上限。撮影スクリプトの暴走や連打で、API の料金を使い切らないようにする。
// テストでは少ない回数で上限に届くように、環境変数で差し替えられる
const RATE_PER_MINUTE = Number(process.env.CHANOMA_RATE_PER_MINUTE) || 10;
const RATE_PER_DAY = Number(process.env.CHANOMA_RATE_PER_DAY) || 100;
const RATE_LIMITED = '番組を作る回数が上限に達しました。しばらく待ってから、もう一度お試しください。';
// Claude を呼んだ時刻を古い順に持つ。24時間より前のものは捨てる。
// 時刻は Date.now() ではなく、戻らない時計の performance.now()（サーバーを起動してからのミリ秒）で数える。
// パソコンの時計を合わせ直されても（進んでも戻っても）、上限の数え方が狂わないようにするため
const callTimes = [];

// Claude への1回の問い合わせを待つ長さ
const API_TIMEOUT_MS = 90_000;
// 画面（app.js）が番組を待つ長さ。作り直しはこの中に収める
const CLIENT_WAIT_MS = 100_000;
// 1回目にこれより長くかかったら、作り直しは間に合わないので頼まない
const RETRY_WITHIN_MS = 45_000;
// 作り直しの待ち時間は、画面が待つ時間の残り（CLIENT_WAIT_MS - 1回目にかかった時間 - 余裕の5秒）で決まる。
// RETRY_WITHIN_MS を長くしすぎると、作り直しに回せる時間が足りなくなる。最低でも10秒は残る範囲かを起動時に確かめ、
// 守られていなければ、そのまま動かさずに止める
if (RETRY_WITHIN_MS > CLIENT_WAIT_MS - 15_000) {
  throw new Error('RETRY_WITHIN_MS は CLIENT_WAIT_MS - 15_000 以下にしてください（作り直しの待ち時間が足りなくなります）');
}
const NOT_BUILT = '番組をうまく組み立てられませんでした。もう一度お試しください。';
// 作り直しを頼むときの言い方。検査の理由には、返事の断片（投稿の文が写っていることもある）が入りうる。
// それを投稿の囲みの外に置くと、投稿に仕込まれた指示が格上げされるので、理由の文字列は渡さず、この一覧の決まった言い方だけを選ぶ
const RETRY_HINTS = [
  ['番組の形が違う', '返事は、決められた番組の JSON の形だけにしてください。'],
  ['segments の', 'すべての投稿を、1回ずつ、投稿にある id で使ってください。'],
  ['使われていない投稿', 'すべての投稿を、1回ずつ、投稿にある id で使ってください。'],
  ['投稿にないIDか', 'すべての投稿を、1回ずつ、投稿にある id で使ってください。'],
  ['コーナーの順番', 'コーナーは、ひとこと、むかし、つぎ の順に並べてください。'],
  ['投稿とコーナーが合わない', 'つぎに会う日の希望は「つぎ」に、今日の投稿はそれ以外のコーナーに入れてください。'],
  ['の長さや型が違う', 'つなぎの言葉とあいさつは、決められた長さの中で書いてください。'],
  ['見えない文字', '見えない文字や改行を入れないでください。'],
  ['HTML', '記号、URL、絵文字を入れないでください。'],
  ['順位づけ', '順位をつけたり、比べたりする言葉を使わないでください。'],
  ['健康や孤独', '健康や孤独にふれる言葉を使わないでください。'],
  ['助言や指図', '助言や指図にあたる言葉を使わないでください。'],
  ['催促や返事', '催促や返事を求める言葉を使わないでください。'],
  ['残り日数', '残り日数を言わないでください。'],
  ['日付や曜日', '日付や曜日を言わないでください。'],
  ['投稿にない家族のよびかた', '投稿にない人の呼び方や名前を足さないでください。'],
  ['投稿にない名前らしい言葉', '投稿にない人の呼び方や名前を足さないでください。'],
  ['投稿にないカタカナ語', '投稿に出てこない言葉を足さないでください。'],
  ['投稿にない英字', '投稿に出てこない言葉を足さないでください。'],
  ['投稿の本文を写している', '投稿の本文を、つなぎの言葉の中でくり返さないでください。'],
  ['なつかしいを選んだ今日の投稿', '見出しが「なつかしい」か札が「なつかしいもの」の、今日のことの投稿は、むかし のコーナーに入れてください。'],
  ['スタンプ', 'スタンプの投稿は、ひとこと のコーナーに入れて、つなぎの言葉にスタンプの名前をひらがなで入れてください。'],
  ['特集名', '今夜の特集名は、説明にある条件に合うものを選んでください。'],
  ['編成のわけ', '編成のわけは、そのコーナーに入れた投稿に当てはまるものを選んでください。'],
  ['lineup', 'lineup には、segments に出てくるコーナーを、出てくる順に1つずつ入れてください。'],
];
// 検査の理由の「…」の中には、返事や投稿の断片（家族の名前など）が入りうる。
// 断片に」が混ざっていても漏れないように、最後の」までまとめて対象にする
const FRAGMENT = /「.*」/gs;
// サーバーの記録に断片が残らないよう、「…」の中を伏せる（例: 投稿にない名前らしい言葉「…」がある）
const maskFragments = (reason) => reason.replace(FRAGMENT, '「…」');
// 作り直しの頼み方は、断片と、先頭の場所の印（host(p1): など）を取り除いた理由で選ぶ。
// 断片や投稿のIDに HTML などの言葉が入っていても、別の頼み方に取り違えないようにするため
const plainReason = (reason) => reason.replace(FRAGMENT, '').replace(/^(?:host\([^)]*\)|opening|closing): /, '');
const retryHint = (reason) => {
  const plain = plainReason(reason);
  return RETRY_HINTS.find(([key]) => plain.includes(key))?.[1] ?? 'ほかの決まりに合うように作り直してください。';
};

// 上限の中なら今回の分を数えて true、上限を超えるなら数えずに false を返す
function takeRateSlot(now = performance.now()) {
  while (callTimes.length > 0 && callTimes[0] <= now - 86_400_000) callTimes.shift();
  const lastMinute = callTimes.filter((t) => t > now - 60_000).length;
  if (callTimes.length >= RATE_PER_DAY || lastMinute >= RATE_PER_MINUTE) return false;
  callTimes.push(now);
  return true;
}
// CHANOMA_ORIGIN（カンマ区切りで複数可。例: https://xxx.onrender.com）を、https://名前 の形（Origin）にそろえる。
// 形が違うものがあれば、そのまま動かさずに止める（許可の書き間違いに気づけるように）
function parseOrigins(raw) {
  const origins = new Set();
  for (const item of String(raw ?? '').split(',')) {
    const text = item.trim();
    if (!text) continue;
    let url;
    try {
      url = new URL(text);
    } catch {
      throw new Error('CHANOMA_ORIGIN に、URL ではない値があります');
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('CHANOMA_ORIGIN は http か https の URL にしてください');
    origins.add(url.origin);
  }
  return origins;
}
const PUBLIC_ORIGINS = PUBLIC ? parseOrigins(process.env.CHANOMA_ORIGIN) : new Set();
// 公開で許可する Origin が1つもないと、画面から呼べないか、だれからでも呼べる状態になる。どちらも避けるため、止める
if (PUBLIC && PUBLIC_ORIGINS.size === 0) {
  throw new Error('CHANOMA_PUBLIC=1 のときは、CHANOMA_ORIGIN（例: https://xxx.onrender.com）を指定してください');
}
// 自分のアドレスあてのリクエストだけ受ける。外のサイトの名前が一時的に自分のパソコンを指すようにして
// 呼びつける攻撃（DNS リバインディング）では、Host がそのサイト名になるので弾ける。
// 公開では、Host も CHANOMA_ORIGIN の名前から作る（置き場所の名前で届くため）
const ALLOWED_HOSTS = PUBLIC
  ? new Set([...PUBLIC_ORIGINS].map((o) => new URL(o).host))
  : new Set([`${HOST}:${PORT}`, `localhost:${PORT}`]);
const ALLOWED_ORIGINS = PUBLIC ? PUBLIC_ORIGINS : new Set([`http://${HOST}:${PORT}`, `http://localhost:${PORT}`]);

// Claude に返してもらう番組の形。本文は返させず、from で元の投稿を指してもらう。
// 特集名とわけは、safe.js の一覧から選ばせる（自由な文にしない）。
// 長さや件数の制約はスキーマに書かず、safe.js で確かめる。出てくる順は、ここに書いた順（すべて必須）
const NEWS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['feature', 'opening', 'segments', 'lineup', 'closing'],
  properties: {
    // 今夜の特集名。opening より前に置き、あいさつで特集にふれるときに食い違わないようにする
    feature: { type: 'string', enum: FEATURES },
    opening: { type: 'string' },
    segments: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['corner', 'from', 'host'],
        properties: {
          corner: { type: 'string', enum: CORNERS },
          from: { type: 'string' },
          host: { type: 'string' },
        },
      },
    },
    // コーナーごとの、並べたわけ。segments に出てくるコーナーを、出てくる順に1つずつ
    lineup: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['corner', 'reason'],
        properties: {
          corner: { type: 'string', enum: CORNERS },
          reason: { type: 'string', enum: REASONS },
        },
      },
    },
    closing: { type: 'string' },
  },
};

// 理由をつけて処理を止めるための例外。message は画面にそのまま出してよい文だけにする
class PublicError extends Error {
  // extra は、画面に返す補足の項目（理由の分類など）。message と同じく、画面に出してよいものだけを入れる
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

// 画面のファイルにも JSON の返事にも付ける守りのヘッダー。他のサイトの枠（iframe）に入れられない・参照元を送らない・マイクは自分のページだけ（音声入力のため）
const SECURITY_HEADERS = {
  'Content-Security-Policy': "frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'microphone=(self)',
  // 公開では、次からは必ず https で開かせる（http で開いた最初の通信を、途中で書き換えられないように）
  ...(PUBLIC ? { 'Strict-Transport-Security': 'max-age=31536000' } : {}),
};

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...SECURITY_HEADERS,
    // 大きすぎる本文を送られたときは、返事を返したあとで接続を閉じて、残りを読み続けない
    ...(status === 413 ? { Connection: 'close' } : {}),
  });
  res.end(JSON.stringify(data));
}

const TOO_LARGE = '投稿の量が多すぎます。ひとことを短くして、もう一度お試しください。';

function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (done) return;
      // 上限を超えたら、すぐ断る。届いた分は捨てて、これ以上ためない
      if (size > limit) {
        done = true;
        chunks.length = 0;
        reject(new PublicError(413, TOO_LARGE));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!done) resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

// API キーを環境変数から取り出す。未設定のときは、内部の事情は画面に出さず、サーバーの記録にだけ残して 500 で断る
function requireApiKey() {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.error('[news] ANTHROPIC_API_KEY が設定されていません');
    throw new PublicError(500, 'サーバーの準備ができていません。管理する人に確認してください。');
  }
  return apiKey;
}

// AI を使わずに番組を作る（通信なし、費用なし）
function houseNews(data) {
  const made = makeHouseNews(data.posts);
  if (!made.ok) {
    console.error(`[news] 決まった言葉の番組が、決まりに合いませんでした: ${maskFragments(made.reason)}`);
    throw new PublicError(500, NOT_BUILT);
  }
  return made.news;
}

// 番組を作る。検査で弾いた番組は、決まった言い方の理由を添えて1回だけ作り直させる。
// API のエラーや、Claude が断った・途中で終わったときは作り直さない（費用と時間を増やさないため）
// signal は、画面側が途中でやめたときに Claude への問い合わせも止めるためのもの。
// apiKey は、handleNews が回数の枠を数える前に requireApiKey で確かめたもの
async function askClaude(apiKey, data, signal) {
  // 経過時間も、パソコンの時計を合わせ直しても狂わないよう、戻らない時計（performance.now）で測る
  const started = performance.now();
  const first = await callClaude(apiKey, data, signal, '', API_TIMEOUT_MS);
  if (first.ok) return first.news;
  console.error(`[news] 返ってきた番組が決まりに合いませんでした: ${maskFragments(first.reason)}`);
  const elapsed = performance.now() - started;
  if (elapsed > RETRY_WITHIN_MS) {
    console.error('[news] 時間が足りないため、作り直しは頼みません');
    throw new PublicError(502, NOT_BUILT);
  }
  // 作り直しも1回の呼び出しとして数える。上限に届いていたら頼まない
  if (!takeRateSlot()) {
    console.error('[news] 回数の上限に届いたため、作り直しは頼みません');
    throw new PublicError(502, NOT_BUILT);
  }
  console.log('[news] 作り直しを1回だけ頼みます');
  // 作り直しを待つ長さは、画面が待つ時間の残りに収める。下限（1秒）を付けるのは、0 だと通信がすぐ打ち切られ、
  // 負の値だと待ち時間の指定そのものが失敗する（RangeError）ため。通常は、起動時の確かめで10秒以上が残る
  const retryTimeout = Math.max(1_000, Math.min(API_TIMEOUT_MS, CLIENT_WAIT_MS - elapsed - 5_000));
  const second = await callClaude(apiKey, data, signal, retryHint(first.reason), retryTimeout);
  if (second.ok) return second.news;
  console.error(`[news] 作り直した番組も決まりに合いませんでした: ${maskFragments(second.reason)}`);
  throw new PublicError(502, NOT_BUILT);
}

// Claude に1回だけ問い合わせ、検査に通れば {ok:true, news}、通らなければ {ok:false, reason} を返す。
// hint は作り直しのときだけ渡す、RETRY_HINTS の決まった言い方
async function callClaude(apiKey, data, signal, hint, timeoutMs) {
  // この1回の問い合わせにかかった時間を、成功の記録に残すために測る（戻らない時計 performance.now で）
  const started = performance.now();
  // 投稿の中に </posts> と書かれていても囲みが崩れないように、< を JSON のエスケープに置き換える
  const postsJson = JSON.stringify({ posts: data.posts, nextDate: data.nextDate }).replace(/</g, '\\u003c');
  const body = {
    model: MODEL,
    max_tokens: 16000,
    // 並べてつなぎの言葉を付けるだけの作業なので、考える深さは標準のまま明示しておく
    output_config: {
      effort: 'medium',
      format: { type: 'json_schema', schema: NEWS_SCHEMA },
    },
    // 安全のための判定で断られたときに、別のモデルで自動でやり直してもらう
    fallbacks: 'default',
    system: SYSTEM_PROMPT,
    messages: [
      {
        role: 'user',
        content: `今夜の番組の材料です。\n<posts>\n${postsJson}\n</posts>`
          + (hint ? `\n\n前に作った番組は、決まりに合わなかったため使えませんでした。${hint}ほかの決まりも、これまでどおり守ってください。` : ''),
      },
    ],
  };

  let apiRes;
  try {
    apiRes = await fetch(`${API_BASE}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2026-10-21',
        'anthropic-beta': 'server-side-fallback-2026-07-01',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]),
    });
  } catch (err) {
    console.error('[news] API に接続できませんでした:', err.name);
    throw new PublicError(502, '番組を作れませんでした。通信を確かめて、もう一度お試しください。');
  }

  if (!apiRes.ok) {
    // 返ってきた本文はキーなどを含まないが、念のため種類と状態だけを記録する
    let type = '';
    try {
      type = (await apiRes.json())?.error?.type || '';
    } catch {}
    console.error(`[news] API がエラーを返しました: ${apiRes.status} ${type}`);
    const message = apiRes.status === 429 || apiRes.status === 529
      ? '番組の準備が混み合っています。少し待ってから、もう一度お試しください。'
      : '番組を作れませんでした。もう一度お試しください。';
    throw new PublicError(502, message);
  }

  let result;
  try {
    // 本文を読む途中で時間切れになったり、JSON ではなかったりしたときも、502 として扱う
    result = await apiRes.json();
  } catch (err) {
    console.error('[news] API の返事を読めませんでした:', err.name);
    throw new PublicError(502, '番組を作れませんでした。もう一度お試しください。');
  }
  if (result?.stop_reason !== 'end_turn') {
    console.error(`[news] 番組が最後まで作られませんでした: ${result?.stop_reason}`);
    throw new PublicError(502, '番組を作れませんでした。投稿を見直して、もう一度お試しください。');
  }
  const textBlock = Array.isArray(result.content) ? result.content.find((b) => b.type === 'text') : null;
  let news;
  try {
    news = JSON.parse(textBlock?.text ?? '');
  } catch {
    news = null;
  }
  const checked = checkNews(news, data.posts);
  // 理由はサーバーの記録にだけ残す（画面には出さない）。作り直すかどうかは呼ぶ側が決める
  if (!checked.ok) return { ok: false, reason: checked.reason };
  // 選んだ特集名とわけは、決まった一覧の言葉だけなので、投稿の中身は記録に残らない。番組づくりの成功率や選び方の偏りを調べるのに使う
  const { feature, lineup } = checked.news;
  const plan = feature ? `、特集 ${feature}、わけ ${(lineup ?? []).map((l) => `${l.corner}=${l.reason}`).join(' / ')}` : '';
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  console.log(`[news] 番組を作りました（${checked.news.segments.length}件、出力 ${result.usage?.output_tokens ?? '?'} トークン、${seconds}秒${plan}${hint ? '、作り直し' : ''}）`);
  return { ok: true, news: checked.news };
}

// ブラウザから送られるときは Origin が付く。自分の画面以外から来たものは断る（本文のない GET や DELETE でも確かめる）
function checkOrigin(req) {
  const origin = req.headers.origin;
  if (origin !== undefined && !ALLOWED_ORIGINS.has(origin)) throw new PublicError(403, '送り方が正しくありません。');
}

// 本文が JSON のリクエストを受け取って、読んだ値を返す。確かめる順番は、種類 → Origin → 大きさ → 読む → JSON
async function readJson(req, limit = MAX_BODY_BYTES) {
  // JSON 以外を断ると、ほかのサイトからフォーム送信で呼ばれるのも防げる
  const type = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') {
    throw new PublicError(415, '送り方が正しくありません。');
  }
  checkOrigin(req);
  // 本文の大きさを先に申告してくるので、上限を超えるなら読み始める前に断る
  if (Number(req.headers['content-length']) > limit) throw new PublicError(413, TOO_LARGE);
  const raw = await readBody(req, limit);
  try {
    return JSON.parse(raw);
  } catch {
    throw new PublicError(400, '投稿の形が正しくありません。');
  }
}

async function handleNews(req, res) {
  const input = await readJson(req);
  const data = cleanPosts(input);
  if (!data.ok) throw new PublicError(400, data.error);
  if (!AI_ON) {
    sendJson(res, 200, houseNews(data));
    return;
  }
  if (inFlight >= MAX_IN_FLIGHT) throw new PublicError(429, '番組の準備が混み合っています。少し待ってから、もう一度お試しください。');
  // キーの未設定は、回数の枠を数える前に断る。数えたあとに断ると、キーが無いまま送り続けただけで上限に届き、
  // 本当の原因（キーの未設定）が分からない 429 に変わってしまうため
  const apiKey = requireApiKey();
  // 同時数の確認のあとに数える。混雑で断った分は、回数に入れない
  if (!takeRateSlot()) throw new PublicError(429, RATE_LIMITED);
  // 画面側が途中でやめた（接続が切れた）ら、Claude への問い合わせも止める
  const abort = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) abort.abort();
  });
  inFlight++;
  try {
    sendJson(res, 200, await askClaude(apiKey, data, abort.signal));
  } finally {
    inFlight--;
  }
}

// ---- 部屋（家族でつながる） ----
// 部屋はサーバーのメモリにだけ置く（サーバーが寝ると忘れる。番組は各端末の本棚から戻せる）。
// { posts: [{ post, key, at, day }], programs: Map<日付, 番組>, generating, touchedAt, lastAt }
// key は端末の鍵のハッシュ。投稿を消せる端末を確かめるためだけに持ち、どの返事にも、番組の写しにも、Claude への送り物にも入れない

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
// 部屋の上限と、さわられていない部屋を消すまでの長さ
const MAX_ROOMS = 100;
const ROOM_TTL_MS = 3 * DAY_MS;
// まだ一度も投稿も番組もない部屋は、この長さでかたづける（作っただけの部屋で、100室の枠を埋められないように）。
// 一度でも投稿があった部屋は、朝の掃除で投稿が消えても、こちらではなく ROOM_TTL_MS で数える。テストでは差し替えられる（3日より長くはならない）
const EMPTY_ROOM_TTL_MS = Number(process.env.CHANOMA_EMPTY_ROOM_TTL_MS) || 6 * HOUR_MS;
// 部屋ごとに持つ番組の数（サーバーで作ったものも、端末から差し出されたものも含む）。1本は48KB以内なので、全体で約144MBが上限
const MAX_PROGRAMS_PER_ROOM = 30;
// 本棚に差し出せる日付は、きょうから何日前までか
const SHELF_DAYS = 60;
// 本棚の取得は1回に何本までか
const MAX_SHELF_FETCH = 10;
// 本棚の差し出しは、番組（48KB）に包みの分を足した大きさまで読む
const MAX_SHELF_BODY_BYTES = MAX_PROGRAM_BYTES + 16 * 1024;
const ROOM_FULL_TODAY = `きょうは${MAX_POSTS}件までです。`;
// 部屋ごとの番組づくりの試行は、1日（日付の鍵ごと）に何回までか。失敗した試行も数える（失敗が続いても費用が膨らまないように）
const MAX_NEWS_TRIES_PER_ROOM_PER_DAY = 3;
const NEWS_TRIES_USED = 'きょうの番組は作れませんでした。あした、もう一度お試しください。';
const ROOM_NOT_FOUND = 'この部屋は見つかりません。';
// 参加している端末と招待の決まり。招待は24時間で使えなくなる（テストでは短くできる）
const INVITE_TTL_MS = Number(process.env.CHANOMA_INVITE_TTL_MS) || DAY_MS;
const MAX_MEMBERS = 20;
const MAX_INVITES = 5;
const NOT_MEMBER = 'この端末は、この部屋に入っていません。部屋の人に、新しい招待のリンクを送ってもらってください。';
const CREATOR_ONLY = 'これは、部屋を作った端末だけができます。';
const INVITE_GONE = 'この招待は、期限が切れたか、使えなくなっています。部屋の人に、新しい招待を送ってもらってください。';
const ROOM_MOVED = '部屋のコードが新しくなりました。';
const BAD_REQUEST = '送り方が正しくありません。';
const TOO_MANY = '短い間に送りすぎです。少し待ってから、もう一度お試しください。';

// 回数の上限。テストでは少ない回数で上限に届くように、環境変数で差し替えられる（CHANOMA_RATE_* と同じ流儀）
const ROOMS_PER_IP_PER_DAY = Number(process.env.CHANOMA_ROOMS_PER_IP_PER_DAY) || 5;
// 送り元 IP は X-Forwarded-For を送る側が偽れるので、IP に頼らない上限も置く。サーバー全体で、部屋を作れるのは1時間に何室までか
const ROOMS_PER_HOUR = Number(process.env.CHANOMA_ROOMS_PER_HOUR) || 20;
const ROOM_READS_PER_MINUTE = Number(process.env.CHANOMA_ROOM_READS_PER_MINUTE) || 60;
const ROOM_WRITES_PER_MINUTE = Number(process.env.CHANOMA_ROOM_WRITES_PER_MINUTE) || 60;
const POSTS_PER_DEVICE_PER_MINUTE = 10;
// 掃除の間隔（既定は1時間）
const SWEEP_MS = Number(process.env.CHANOMA_SWEEP_MS) || HOUR_MS;

// 部屋の日付と掃除の基準になる時計。公開では、いつも本物の時計を使う。
// テストでは、CHANOMA_FAKE_NOW（例 2026-11-05T03:00:00Z）から数え始め、CHANOMA_FAKE_SPEED 倍の速さで進められる。
// 経過は、戻らない時計（performance.now）で測る
const FAKE_NOW = PUBLIC ? Number.NaN : Date.parse(process.env.CHANOMA_FAKE_NOW ?? '');
const FAKE_SPEED = Number(process.env.CHANOMA_FAKE_SPEED) || 1;
const CLOCK_START = performance.now();
const now = () => (Number.isNaN(FAKE_NOW) ? Date.now() : Math.floor(FAKE_NOW + (performance.now() - CLOCK_START) * FAKE_SPEED));

// 日付の鍵。サーバーが JST（UTC+9）を固定で計算し、4時間引いた日付にする（翌朝 4:00 が境目）。端末の時計は使わない
const dayKeyOf = (ms) => new Date(ms + 9 * HOUR_MS - 4 * HOUR_MS).toISOString().slice(0, 10);

// 回数の窓。key ごとに、数えた時刻を古い順に持つ。時刻は、パソコンの時計を合わせ直されても狂わない performance.now で数える
function hitCount(map, key, windowMs) {
  const list = map.get(key);
  if (!list) return 0;
  const edge = performance.now() - windowMs;
  while (list.length > 0 && list[0] <= edge) list.shift();
  if (list.length === 0) map.delete(key);
  return list.length;
}
// 表ごとの、前回の掃除の時刻。掃除は表の全件を調べるので、1分に1回までにする（毎回やると、偽の送り元を大量に送られたとき、そのたびに全件を調べて遅くなる）
const lastPurgeAt = new WeakMap();
const PURGE_EVERY_MS = 60_000;
const HITS_PURGE_AT = 5_000;
const HITS_MAX = 10_000;
// windowMs は、その表の窓の長さ。窓より古い記録だけが期限切れになるので、表ごとの長さで掃除する
function addHit(map, key, windowMs) {
  // 偽の送り元を大量に作られても、記録が増え続けないように、たまったら期限切れを捨てる
  if (map.size > HITS_PURGE_AT) {
    const t = performance.now();
    const last = lastPurgeAt.get(map);
    if (last === undefined || t - last >= PURGE_EVERY_MS) {
      lastPurgeAt.set(map, t);
      purgeHits(map, windowMs);
    }
    // 窓のなかの記録だけで上限を超えているときは、期限切れを待てないので、いちばん古い送り元（先に入れたもの）から捨てる
    for (const oldest of map.keys()) {
      if (map.size <= HITS_MAX) break;
      map.delete(oldest);
    }
  }
  const list = map.get(key);
  if (list) list.push(performance.now());
  else map.set(key, [performance.now()]);
}
// 上限の中なら数えて true、超えるなら数えずに false
function takeHit(map, key, limit, windowMs) {
  if (hitCount(map, key, windowMs) >= limit) return false;
  addHit(map, key, windowMs);
  return true;
}
function purgeHits(map, windowMs) {
  for (const key of [...map.keys()]) hitCount(map, key, windowMs);
}
const roomCreateHits = new Map(); // 送り元 IP → 部屋を作った時刻（1日）
const roomCreateAllHits = new Map(); // 'all' → サーバー全体で部屋を作った時刻（1時間）。IP に頼らない上限
const roomReadHits = new Map(); // 送り元 IP → 読みに来た時刻（1分）
const roomWriteHits = new Map(); // 送り元 IP → 書きに来た時刻（1分）
const deviceHits = new Map(); // 端末の鍵のハッシュ → 投稿した時刻（1分）
// 端末の鍵のハッシュ → 部屋のコードを作り直した時刻（1日）。作り直しを繰り返して、古いコードの記録を増やし続けられないようにする
const rotateHits = new Map();
const ROTATES_PER_DEVICE_PER_DAY = 5;

// X-Forwarded-For の右から何番目を送り元とするか。置き場所の前に並ぶ中継の段数に合わせる（Render で実測して決める。既定は1段）
const TRUSTED_HOPS = Math.max(1, Math.floor(Number(process.env.CHANOMA_TRUSTED_HOPS)) || 1);
// CHANOMA_LOG_XFF=1 のとき、最初の5リクエストだけ、X-Forwarded-For の値の数を記録する（段数を実測するため。IP の値そのものは記録しない）
const LOG_XFF = process.env.CHANOMA_LOG_XFF === '1';
let xffLogged = 0;

// 送り元 IP。公開では置き場所の中継を通って届くので、X-Forwarded-For の右から TRUSTED_HOPS 番目を使う。
// 中継は、受け取った値の右に自分が見た相手のアドレスを足していくので、送る側が先頭に足した値は右から数えれば無視される。N は置き場所の中継の段数
// （段数の設定が実際とちがうと、IP ごとの上限は回避されたり共有されたりする。費用の上限は IP に頼らない）。
// ローカルでは、ヘッダーは信じず、つながってきた相手のアドレスを使う
function clientIp(req) {
  if (PUBLIC) {
    const forwarded = req.headers['x-forwarded-for'];
    const values = typeof forwarded === 'string' ? forwarded.split(',').map((v) => v.trim()).filter((v) => v !== '') : [];
    if (LOG_XFF && xffLogged < 5) {
      xffLogged++;
      console.log(`[room] X-Forwarded-For の値の数: ${values.length}（右から ${TRUSTED_HOPS} 番目を使用）`);
    }
    if (values.length > 0) {
      const picked = values.length >= TRUSTED_HOPS ? values[values.length - TRUSTED_HOPS] : values[values.length - 1];
      if (picked.length <= 64) return picked;
    }
  }
  return req.socket.remoteAddress ?? 'unknown';
}

// 部屋の保存先。次のどちらかを指定したときだけ、変わるたびに書き、起動のときに読み戻す。
// - CHANOMA_DB: SQLite のファイルの場所（ディスクを持てる置き場所向け）
// - CHANOMA_SUPABASE_URL と CHANOMA_SUPABASE_SECRET_KEY: Supabase の Postgres（Render の Free のように、ディスクを持てない置き場所向け）
// どちらもなければ store は null で、部屋はメモリだけに置く（サーバーが止まると忘れる）
// 画面に貼るときに前後に付いた空白や改行は、取り除く
const supabaseConfig = { url: (process.env.CHANOMA_SUPABASE_URL ?? '').trim(), key: (process.env.CHANOMA_SUPABASE_SECRET_KEY ?? '').trim() };
if (process.env.CHANOMA_DB && (supabaseConfig.url || supabaseConfig.key)) {
  throw new Error('CHANOMA_DB と CHANOMA_SUPABASE_URL は、どちらか一方だけを指定してください');
}
// テストで、ローカルに立てた偽の Supabase（http）を使うときだけ http を許し、やり直しの待ち時間を短くする。公開の形では使わない
const SUPABASE_TEST = !PUBLIC && process.env.CHANOMA_SUPABASE_TEST === '1';
const store = process.env.CHANOMA_DB
  ? await openStore(process.env.CHANOMA_DB)
  : await openSupabaseStore(supabaseConfig, SUPABASE_TEST ? { allowHttp: true, retryWaitsMs: [20, 20, 20] } : {});
// 通知（Web Push）。鍵の組がそろい、組になっているときだけ使う。ログには変数名だけを出し、値は出さない
const vapid = loadVapid({ publicKey: process.env.CHANOMA_VAPID_PUBLIC, privateKey: process.env.CHANOMA_VAPID_PRIVATE, subject: process.env.CHANOMA_VAPID_SUBJECT });
if (vapid.error) console.log(`[push] 通知は使いません（${vapid.error}）`);
// テストで、ローカルに立てた偽の通知の送り先を許す。公開の形では使わない
const PUSH_TEST_ORIGIN = PUBLIC ? '' : process.env.CHANOMA_PUSH_TEST_ORIGIN ?? '';
const PUSH_OFF = 'このサーバーでは、通知を使えません。';
const rooms = new Map();
// 起動のときに読み戻す。外の DB に届かないときは何回か待ってやり直し、それでも読めなければ起動をやめる
// （空のまま起動して、保存してある部屋を上書きしないように）
async function loadSaved() {
  if (!store) return null;
  const waits = SUPABASE_TEST ? [20, 20, 20] : [2_000, 5_000, 10_000];
  for (let i = 0; ; i++) {
    try {
      return await store.load();
    } catch (err) {
      if (i >= waits.length) {
        console.log('[store] 保存してある部屋を読めないので、起動をやめます');
        // 通信の後片づけの途中で止めると、Windows の Node が異常終了し、終了コードが変わることがあるので、少し待つ
        await new Promise((r) => setTimeout(r, 200));
        process.exit(1);
      }
      await new Promise((r) => setTimeout(r, waits[i]));
    }
  }
}
const loaded = await loadSaved();
if (loaded) {
  for (const [code, saved] of loaded.rooms) {
    // 保存した中身に、足りない項目があっても動くように、決まった形にそろえる。作りかけの番組（generating）は持ち越さない
    rooms.set(code, {
      code,
      posts: Array.isArray(saved.posts) ? saved.posts : [],
      programs: saved.programs,
      generating: null,
      tries: saved.tries ?? { day: '', count: 0 },
      touchedAt: Number(saved.touchedAt) || now(),
      lastAt: Number(saved.lastAt) || 0,
      members: Array.isArray(saved.members) ? saved.members : [],
      invites: Array.isArray(saved.invites) ? saved.invites : [],
      notifiedDay: typeof saved.notifiedDay === 'string' ? saved.notifiedDay : '',
    });
  }
  console.log(`[store] 保存してある部屋を ${rooms.size} 室読み戻しました`);
}
// 作り直す前の部屋のコード → { code: 新しいコード, at: 作り直した時刻 }。参加している端末だけに、新しいコードを教えるために持つ
const moves = loaded ? loaded.moves : new Map();
// 部屋の、番組以外の中身を保存する（保存先がないときは何もしない）
const saveRoom = (room) => store?.saveRoom(room.code, room);
const BASE62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
// 部屋のコード。英数字22字（62文字から22字で約131ビット）を、暗号用の乱数から作る。
// 256 は 62 で割り切れないので、偏りが出ないように、248（= 62 × 4）以上の値は捨てて引き直す
// 招待のコード（26字）と、参加している端末の番号（8字）も、同じ作り方で長さだけ変える
function randomCode(length) {
  let code = '';
  while (code.length < length) {
    for (const byte of crypto.randomBytes(32)) {
      if (byte < 248 && code.length < length) code += BASE62[byte % 62];
    }
  }
  return code;
}
const newRoomCode = () => randomCode(22);
// 記録には、部屋のコードの先頭4字だけを出す（コードは家族だけの鍵なので、全部は残さない）
const shortCode = (code) => `${code.slice(0, 4)}…`;

// ほかの人の端末の鍵と同じかを、時間の差から当てられないように比べる（どちらも検査ずみの64字の16進数）
const sameKey = (a, b) => crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));

// 3日さわられていない部屋と、まだ一度も投稿も番組もないまま EMPTY_ROOM_TTL_MS たった部屋を消す。消した数を返す。
// lastAt は最初の投稿で 0 でなくなり、投稿を消しても朝の掃除でも 0 に戻らないので、「一度でも投稿があったか」の印に使う。
// 空の部屋の長さを大きく設定しても、3日（ROOM_TTL_MS）より長くは残さない
function evictStaleRooms() {
  const t = now();
  let count = 0;
  for (const [code, room] of rooms) {
    const ttl = room.lastAt === 0 && room.programs.size === 0 ? Math.min(EMPTY_ROOM_TTL_MS, ROOM_TTL_MS) : ROOM_TTL_MS;
    if (t - room.touchedAt > ttl) {
      rooms.delete(code);
      store?.deleteRoom(code);
      for (const [old, move] of moves) if (move.code === code) moves.delete(old);
      count++;
    }
  }
  return count;
}

// 掃除。きょうより前の日付の投稿と、使われていない部屋（evictStaleRooms）を消す。画面の返事は、きょうの投稿しか返さないので、
// 掃除の間隔が空いても、古い投稿が見えることはない
function sweep() {
  const staleRooms = evictStaleRooms();
  const today = dayKeyOf(now());
  let oldPosts = 0;
  for (const room of rooms.values()) {
    const before = room.posts.length;
    room.posts = room.posts.filter((e) => e.day >= today);
    oldPosts += before - room.posts.length;
    // 期限の切れた招待も、ここで外す
    const invites = room.invites.length;
    dropExpiredInvites(room);
    // 消した投稿と招待は、保存先からも消す
    if (room.posts.length !== before || room.invites.length !== invites) saveRoom(room);
  }
  // 作り直す前のコードは、3日たったら忘れる（そのあいだに同期しなかった端末は、招待を送り直してもらう）
  for (const [old, move] of moves) {
    if (now() - move.at > ROOM_TTL_MS) {
      moves.delete(old);
      store?.deleteMove(old);
    }
  }
  purgeHits(roomCreateHits, DAY_MS);
  purgeHits(roomCreateAllHits, HOUR_MS);
  purgeHits(roomReadHits, 60_000);
  purgeHits(roomWriteHits, 60_000);
  purgeHits(deviceHits, 60_000);
  purgeHits(rotateHits, DAY_MS);
  if (oldPosts > 0 || staleRooms > 0) console.log(`[room] 掃除: 前の日の投稿 ${oldPosts} 件、使われていない部屋 ${staleRooms} 室を消しました`);
}

// コードから部屋を取り出す。形が違えば 400、なければ 404。
// 読み（GET）だけでは「さわられた」ことにしない（読み続けるだけで部屋を居座らせられないように）。
// さわられた時刻は、投稿・番組づくり・本棚の差し出しが成功したときだけ、touchRoom で新しくする
// device を渡したときは、その端末が部屋に参加しているかも確かめる（していなければ 403）。
// コードが作り直されていたときは、参加している端末にだけ、新しいコードを 409 で教える。参加していなければ、ふつうの 404
function findRoom(code, device) {
  if (!isRoomCode(code)) throw new PublicError(400, 'この部屋のコードの形が正しくありません。');
  const room = rooms.get(code);
  if (!room) {
    const moved = currentCodeAfterMove(code);
    const target = moved ? rooms.get(moved) : null;
    if (target && device && memberOf(target, device)) throw new PublicError(409, ROOM_MOVED, { moved });
    throw new PublicError(404, ROOM_NOT_FOUND);
  }
  if (device !== undefined && !memberOf(room, device)) throw new PublicError(403, NOT_MEMBER);
  return room;
}
// 作り直しが続いたときも、いまのコードまでたどる（同じコードを二度通ったら止める）
function currentCodeAfterMove(code) {
  const seen = new Set();
  let at = code;
  while (moves.has(at) && !seen.has(at)) {
    seen.add(at);
    at = moves.get(at).code;
  }
  return at === code ? null : at;
}
// 参加している端末を探す。鍵のハッシュは、時間の差から当てられないように比べる
function memberOf(room, device) {
  if (!isDeviceHash(device)) return null;
  return room.members.find((m) => sameKey(m.d, device)) ?? null;
}
// 部屋を作った端末だけに許す操作で使う
function requireCreator(room, device) {
  if (!memberOf(room, device)?.creator) throw new PublicError(403, CREATOR_ONLY);
}
// 期限の切れた招待を外す
function dropExpiredInvites(room) {
  const t = now();
  room.invites = room.invites.filter((i) => i.exp > t);
}
// ヘッダーで受け取る端末の鍵のハッシュ。形が違えば 400
function headerDevice(req) {
  const device = req.headers['x-chanoma-device'];
  if (!isDeviceHash(device)) throw new PublicError(400, BAD_REQUEST);
  return device;
}
const touchRoom = (room) => {
  room.touchedAt = now();
};

// 画面に返す投稿。端末の鍵は入れない
const publicPost = (entry) => ({ ...entry.post, at: entry.at });
// 画面に返す番組。作ったときの投稿の写しと一緒に返す（検査も表示も、この写しで行う）
const publicProgram = (date, p) => ({
  date,
  news: p.news,
  posts: p.posts,
  ...(p.nextDate ? { nextDate: p.nextDate } : {}),
  madeAt: p.madeAt,
  source: p.source,
});
// きょうの投稿（古い日の分は、ここで落とす）
const todaysPosts = (room, today) => room.posts.filter((e) => e.day === today);

// 番組を部屋に置く。部屋の上限（30本）に達していたら、いちばん古い日付のものを捨てる
// （きょうの番組が作れなくならないように。差し出された番組のときは、呼ぶ前に断っている）
// 保存先があれば、保存先の番組も同じように入れ替える
function storeProgram(room, date, program) {
  if (!room.programs.has(date) && room.programs.size >= MAX_PROGRAMS_PER_ROOM) {
    const oldest = [...room.programs.keys()].sort()[0];
    room.programs.delete(oldest);
    store?.deleteProgram(room.code, oldest);
  }
  room.programs.set(date, program);
  store?.saveProgram(room.code, date, program);
}

// POST /api/room: 部屋を作り、コードを返す
async function createRoom(req, res, ip) {
  const input = await readJson(req);
  // 部屋を作った端末を、最初の参加者にする（端末の取り消しと、コードの作り直しができる端末）
  if (!input || typeof input !== 'object' || !isDeviceHash(input.device)) throw new PublicError(400, BAD_REQUEST);
  if (hitCount(roomCreateHits, ip, DAY_MS) >= ROOMS_PER_IP_PER_DAY) {
    throw new PublicError(429, 'きょうは作れる部屋の数に達しました。あした、もう一度お試しください。');
  }
  // 送り元を偽られても守れるように、IP に頼らないサーバー全体の上限を、IP ごとの上限の次に確かめる
  if (hitCount(roomCreateAllHits, 'all', HOUR_MS) >= ROOMS_PER_HOUR) {
    throw new PublicError(429, 'いま、新しい部屋を作れません。しばらくしてから、もう一度お試しください。');
  }
  if (rooms.size >= MAX_ROOMS) evictStaleRooms();
  if (rooms.size >= MAX_ROOMS) throw new PublicError(429, 'いま、新しい部屋を作れません。しばらくしてから、もう一度お試しください。');
  let code = newRoomCode();
  while (rooms.has(code)) code = newRoomCode();
  const room = {
    code, posts: [], programs: new Map(), generating: null, tries: { day: '', count: 0 }, touchedAt: now(), lastAt: 0,
    members: [{ d: input.device, m: randomCode(8), at: now(), creator: true, label: '' }],
    invites: [], notifiedDay: '',
  };
  rooms.set(code, room);
  saveRoom(room);
  addHit(roomCreateHits, ip, DAY_MS);
  addHit(roomCreateAllHits, 'all', HOUR_MS);
  console.log(`[room] 部屋を作りました（${shortCode(code)}、いま ${rooms.size} 室）`);
  sendJson(res, 201, { code });
}

// GET /api/room/:code?since=<時刻>: きょうの投稿、番組の日付の一覧、きょうの番組があればそれ
function getRoom(url, code, res, device) {
  const room = findRoom(code, device);
  const sinceText = url.searchParams.get('since');
  if (sinceText !== null && !/^\d{1,16}$/.test(sinceText)) throw new PublicError(400, BAD_REQUEST);
  const since = sinceText === null ? 0 : Number(sinceText);
  const today = dayKeyOf(now());
  const todays = todaysPosts(room, today);
  const program = room.programs.get(today);
  sendJson(res, 200, {
    // 端末の時計は使わない決まりなので、「きょう」と今の時刻は、ここから知らせる
    day: today,
    now: now(),
    // since より後に届いた投稿だけ。ids は、きょうの投稿の全部のID（ほかの端末で消された投稿に気づくため）
    posts: todays.filter((e) => e.at > since).map(publicPost),
    ids: todays.map((e) => e.post.id),
    dates: [...room.programs.keys()].sort(),
    program: program ? publicProgram(today, program) : null,
  });
}

// POST /api/room/:code/posts: 投稿を1件足す。{ post, device }（device は端末の鍵のハッシュ）
async function addPost(req, code, res) {
  const input = await readJson(req);
  if (!input || typeof input !== 'object' || !isDeviceHash(input.device)) throw new PublicError(400, '投稿の形が正しくありません。');
  const device = input.device;
  const room = findRoom(code, device);
  const cleaned = cleanPost(input.post);
  if (!cleaned.ok) throw new PublicError(400, cleaned.error);
  // 本文は書き換えない。禁止の言葉があれば、送る前に止める
  const words = checkPostWords(cleaned.post);
  if (!words.ok) throw new PublicError(422, 'この言葉は使えません。', { reason: words.reason });
  const today = dayKeyOf(now());
  room.posts = todaysPosts(room, today);
  // 同じ ID が来たとき。同じ端末からの送り直し（圏外で送れなかったものの再送）なら、足さずに前のものを返す。
  // ちがう端末なら断る（IDが重なると、番組を作るときに投稿の束が検査で落ち、その日は番組が作れなくなるため）
  const same = room.posts.find((e) => e.post.id === cleaned.post.id);
  if (same) {
    if (!sameKey(same.key, device)) throw new PublicError(409, 'この投稿の番号は、すでに使われています。');
    sendJson(res, 200, { post: publicPost(same), count: room.posts.length });
    return;
  }
  if (room.posts.length >= MAX_POSTS) throw new PublicError(409, ROOM_FULL_TODAY);
  if (!takeHit(deviceHits, device, POSTS_PER_DEVICE_PER_MINUTE, 60_000)) throw new PublicError(429, TOO_MANY);
  // 届いた順を、時刻で決める。同じ時刻に2件届いても、since で取りこぼさないように、必ず前より大きくする
  const at = Math.max(now(), room.lastAt + 1);
  room.lastAt = at;
  const entry = { post: cleaned.post, key: device, at, day: today };
  room.posts.push(entry);
  // 参加している端末の一覧で、どの端末かが分かるよう、最後に送った投稿のよびかたを覚える
  memberOf(room, device).label = cleaned.post.who;
  touchRoom(room);
  saveRoom(room);
  sendJson(res, 200, { post: publicPost(entry), count: room.posts.length });
}

// DELETE /api/room/:code/posts/:id: 自分の端末で送った投稿を消す。鍵のハッシュは X-Chanoma-Device ヘッダーで受ける
function deletePost(req, code, id, res) {
  const device = headerDevice(req);
  const room = findRoom(code, device);
  const today = dayKeyOf(now());
  room.posts = todaysPosts(room, today);
  const index = room.posts.findIndex((e) => e.post.id === id);
  if (index < 0) throw new PublicError(404, '投稿が見つかりません。');
  if (!sameKey(room.posts[index].key, device)) throw new PublicError(403, 'この投稿は、送った端末からだけ消せます。');
  room.posts.splice(index, 1);
  saveRoom(room);
  sendJson(res, 200, { ok: true });
}

// 番組を作る約束（Promise）を待つ。待つ人が全員いなくなったら、Claude への問い合わせを止める。
// 1人が切れただけでは止めない（ほかの人が待っているし、作った番組は部屋に残って、みんなが使えるため）
function waitForProgram(gen, res) {
  gen.waiters++;
  res.on('close', () => {
    if (res.writableFinished) return;
    gen.waiters--;
    if (gen.waiters <= 0 && !gen.done) gen.abort.abort();
  });
  return gen.promise;
}

// POST /api/room/:code/news: きょうの番組を返す。なければ、部屋の投稿で作る。{ nextDate? }
async function makeRoomNews(req, code, res) {
  const input = await readJson(req);
  const requester = headerDevice(req);
  const room = findRoom(code, requester);
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new PublicError(400, '投稿の形が正しくありません。');
  const dateCheck = cleanDate(input.nextDate);
  if (!dateCheck.ok) throw new PublicError(400, dateCheck.error);
  const today = dayKeyOf(now());
  const existing = room.programs.get(today);
  // きょうの番組がもうあれば、作らずに返す（二重に作らない。費用が増えないようにする）
  if (existing) {
    sendJson(res, 200, { made: false, program: publicProgram(today, existing) });
    return;
  }
  let gen = room.generating;
  if (!gen || gen.day !== today) {
    // 番組の材料は、部屋のきょうの投稿の写し（端末から送り直させない）
    room.posts = todaysPosts(room, today);
    const data = cleanPosts({ posts: room.posts.map((e) => e.post), ...(dateCheck.value ? { nextDate: dateCheck.value } : {}) });
    if (!data.ok) throw new PublicError(400, 'きょうの投稿がまだありません。');
    // 部屋の試行の上限は、全体の枠より先に確かめる（上限に達した部屋が、全体の枠を使わないように）。日付が変われば数え直す
    if (room.tries.day !== today) room.tries = { day: today, count: 0 };
    if (room.tries.count >= MAX_NEWS_TRIES_PER_ROOM_PER_DAY) throw new PublicError(429, NEWS_TRIES_USED);
    // 確かめる順番は /api/news と同じ。同時数 → キー → 回数。あとから来て同じ約束を待つ人は、枠を使わない
    // AI を使わないときは費用がかからないので、同時数と全体の回数の枠は数えない
    if (AI_ON && inFlight >= MAX_IN_FLIGHT) throw new PublicError(429, '番組の準備が混み合っています。少し待ってから、もう一度お試しください。');
    const apiKey = AI_ON ? requireApiKey() : '';
    if (AI_ON && !takeRateSlot()) throw new PublicError(429, RATE_LIMITED);
    // 全体の枠を取れた時点で、問い合わせを始めたことになる。成功でも失敗でも、この試行は数える
    room.tries.count++;
    saveRoom(room);
    gen = { day: today, waiters: 0, done: false, abort: new AbortController(), promise: null };
    // 約束を作る前に置く。AI を使わないときは、下の処理がその場で最後まで進むので、あとから置くと、終わった約束が部屋に残ってしまう
    room.generating = gen;
    inFlight++;
    gen.promise = (async () => {
      try {
        const news = AI_ON ? await askClaude(apiKey, data, gen.abort.signal) : houseNews(data);
        const program = {
          news,
          posts: data.posts,
          ...(data.nextDate ? { nextDate: data.nextDate } : {}),
          madeAt: now(),
          source: 'server',
        };
        storeProgram(room, today, program);
        touchRoom(room);
        saveRoom(room);
        console.log(`[room] きょうの番組を置きました（${shortCode(code)}、${data.posts.length}件）`);
        notifyRoom(room, today, requester);
        return program;
      } finally {
        // 失敗した約束を残すと、その部屋はその日、作り直せなくなる。成功でも失敗でも、約束は外す
        gen.done = true;
        inFlight--;
        if (room.generating === gen) room.generating = null;
      }
    })();
  }
  const program = await waitForProgram(gen, res);
  sendJson(res, 200, { made: true, program: publicProgram(gen.day, program) });
}

// きょうの番組ができたことを、通知を受ける端末に知らせる。部屋ごとに1日1回だけで、番組を頼んだ端末には送らない。
// 送り終わりは待たない（番組の返事を遅らせないため）。送り先の失敗で、サーバーを止めない
function notifyRoom(room, today, requester) {
  if (vapid.error || room.notifiedDay === today) return;
  room.notifiedDay = today;
  saveRoom(room);
  for (const member of room.members.filter((m) => m.push && !sameKey(m.d, requester))) {
    const endpoint = member.push;
    sendPush(endpoint, vapid)
      .then((status) => {
        // 送り先がもう無い（購読が切れた）ときは、その端末の送り先を忘れる。部屋が消えていたら保存しない
        // 401・403 は、この送り先が別の鍵で作られた（鍵を入れ替えた）ときにも返る。そのままでは届かないので、同じく忘れる
        // （端末で、もう一度「番組ができたら知らせる」を押せば、いまの鍵で作り直す）
        if (status === 404 || status === 410 || status === 401 || status === 403) {
          if (member.push === endpoint) delete member.push;
          if (rooms.get(room.code) === room) saveRoom(room);
          if (status === 401 || status === 403) console.log('[push] 通知を断られました。鍵を入れ替えたあとなら、端末で通知を入れ直してもらってください');
        } else if (status < 200 || status >= 300) {
          console.log(`[push] 通知を送れませんでした（${status}）`);
        }
      })
      .catch(() => {});
  }
}

// GET /api/room/:code/push: 通知の公開鍵と、この端末が通知を受けるか。{ key, on }（通知を使わないサーバーでは key が null）
function getPush(req, code, res) {
  const device = headerDevice(req);
  const room = findRoom(code, device);
  sendJson(res, 200, { key: vapid.error ? null : vapid.publicKey, on: Boolean(memberOf(room, device).push) });
}
// PUT /api/room/:code/push: この端末の通知の送り先を置く。{ endpoint }。送り先は、ブラウザの通知の窓口だけを受け付ける
async function putPush(req, code, res) {
  const input = await readJson(req);
  const device = headerDevice(req);
  const room = findRoom(code, device);
  if (vapid.error) throw new PublicError(404, PUSH_OFF);
  if (!input || typeof input !== 'object' || !isPushEndpoint(input.endpoint, { testOrigin: PUSH_TEST_ORIGIN })) {
    throw new PublicError(400, 'この通知の送り先は使えません。');
  }
  memberOf(room, device).push = input.endpoint;
  saveRoom(room);
  sendJson(res, 200, { ok: true });
}
// DELETE /api/room/:code/push: この端末の通知をやめる
function deletePush(req, code, res) {
  const device = headerDevice(req);
  const room = findRoom(code, device);
  const member = memberOf(room, device);
  if (member.push) {
    delete member.push;
    saveRoom(room);
  }
  sendJson(res, 200, { ok: true });
}

// GET /api/room/:code/shelf?dates=2026-11-01,2026-11-02: 本棚の番組を取る（1回10本まで）。あるものだけ返す
function getShelf(req, url, code, res) {
  const room = findRoom(code, headerDevice(req));
  const text = url.searchParams.get('dates');
  if (!text) throw new PublicError(400, BAD_REQUEST);
  const dates = [...new Set(text.split(','))];
  if (dates.length > MAX_SHELF_FETCH || !dates.every(isDateKey)) throw new PublicError(400, BAD_REQUEST);
  const programs = dates.filter((d) => room.programs.has(d)).map((d) => publicProgram(d, room.programs.get(d)));
  sendJson(res, 200, { programs });
}

// PUT /api/room/:code/shelf/:date: 本棚に番組を差し出す。{ news, posts, madeAt, nextDate? }
// きょうより前で、60日以内で、その日付がまだないときだけ。検査を通ったものだけを、検査で作り直した形で置く
async function putShelf(req, code, date, res) {
  const today = dayKeyOf(now());
  if (!isDateKey(date)) throw new PublicError(400, '日付の形が正しくありません。');
  if (date >= today) throw new PublicError(400, 'きょうの番組は、差し出せません。');
  if (date < dayKeyOf(now() - SHELF_DAYS * DAY_MS)) throw new PublicError(400, `${SHELF_DAYS}日より前の番組は、差し出せません。`);
  const input = await readJson(req, MAX_SHELF_BODY_BYTES);
  const room = findRoom(code, headerDevice(req));
  // 状態の確かめと置く処理は、間に待ちを挟まずに続けて行う（同時に来た2件が、両方通らないように）
  if (room.programs.has(date)) throw new PublicError(409, 'この日の番組は、もう本棚にあります。');
  if (room.programs.size >= MAX_PROGRAMS_PER_ROOM) throw new PublicError(409, 'この部屋の本棚は、いっぱいです。');
  const checked = checkShelfProgram(input);
  if (!checked.ok) {
    // 記録には、理由の分類だけを残す（番組や投稿の断片は、「…」に伏せる）
    console.error(`[room] 差し出された番組を断りました（${shortCode(code)}）: ${maskFragments(checked.reason ?? checked.error)}`);
    throw new PublicError(422, checked.error);
  }
  storeProgram(room, date, { ...checked.program, source: 'device' });
  touchRoom(room);
  saveRoom(room);
  sendJson(res, 200, { ok: true });
}

// POST /api/room/join: 招待のコードで部屋に入る。{ invite, device } → { code }
// 招待は、期限（24時間）のあいだなら、何人でも使える（家族のグループに1つのリンクを送れるように）
async function joinByInvite(req, res) {
  const input = await readJson(req);
  if (!input || typeof input !== 'object' || !isInviteCode(input.invite) || !isDeviceHash(input.device)) throw new PublicError(400, BAD_REQUEST);
  const t = now();
  const room = [...rooms.values()].find((r) => r.invites.some((i) => i.t === input.invite && i.exp > t));
  if (!room) throw new PublicError(404, INVITE_GONE);
  if (!memberOf(room, input.device)) {
    if (room.members.length >= MAX_MEMBERS) throw new PublicError(409, `1つの部屋に入れる端末は、${MAX_MEMBERS}台までです。`);
    room.members.push({ d: input.device, m: randomCode(8), at: t, creator: false, label: '' });
    saveRoom(room);
    console.log(`[room] 招待で端末が入りました（${shortCode(room.code)}、いま ${room.members.length} 台）`);
  }
  sendJson(res, 200, { code: room.code });
}

// POST /api/room/:code/invites: 招待のコードを作る（参加している端末なら、だれでも）。→ { invite, expiresAt }
async function createInvite(req, code, res) {
  await readJson(req);
  const room = findRoom(code, headerDevice(req));
  dropExpiredInvites(room);
  // 招待を作りすぎたときは、いちばん古いものから使えなくする
  while (room.invites.length >= MAX_INVITES) room.invites.shift();
  const invite = { t: randomCode(26), exp: now() + INVITE_TTL_MS };
  room.invites.push(invite);
  saveRoom(room);
  sendJson(res, 201, { invite: invite.t, expiresAt: invite.exp });
}

// GET /api/room/:code/members: 参加している端末の一覧。鍵のハッシュは返さず、画面で指すための番号だけを返す
function listMembers(req, code, res) {
  const device = headerDevice(req);
  const room = findRoom(code, device);
  const self = memberOf(room, device);
  sendJson(res, 200, {
    creator: self.creator,
    members: room.members.map((m) => ({ id: m.m, label: m.label, creator: m.creator, self: m === self, joinedAt: m.at })),
  });
}

// DELETE /api/room/:code/members/:id: 端末を取り消す（部屋を作った端末だけ。作った端末そのものは取り消せない）
// 取り消した端末が、手元に残った招待のリンクで入り直せないよう、まだ使われていない招待もすべて使えなくする
function removeMember(req, code, id, res) {
  const device = headerDevice(req);
  const room = findRoom(code, device);
  requireCreator(room, device);
  if (!isMemberId(id)) throw new PublicError(400, BAD_REQUEST);
  const index = room.members.findIndex((m) => m.m === id);
  if (index < 0) throw new PublicError(404, 'この端末は、もう部屋にいません。');
  if (room.members[index].creator) throw new PublicError(409, '部屋を作った端末は、取り消せません。');
  room.members.splice(index, 1);
  room.invites = [];
  saveRoom(room);
  sendJson(res, 200, { ok: true });
}

// コードを作り直している最中の部屋（保存先の書き換えを待っている間）
const rotating = new Set();

// POST /api/room/:code/rotate: 部屋のコードを作り直す（部屋を作った端末だけ）。古いコードは、すぐ使えなくなる。
// 参加している端末には、次の同期で新しいコードを教える。まだ使われていない招待も、すべて使えなくする（外に漏れた招待を止めるため）
async function rotateRoom(req, code, res) {
  await readJson(req);
  const device = headerDevice(req);
  const room = findRoom(code, device);
  requireCreator(room, device);
  if (rotating.has(room.code)) throw new PublicError(409, '部屋のコードを作り直しているところです。少し待ってから、もう一度お試しください。');
  if (hitCount(rotateHits, device, DAY_MS) >= ROTATES_PER_DEVICE_PER_DAY) {
    throw new PublicError(429, `部屋のコードを作り直せるのは、1日${ROTATES_PER_DEVICE_PER_DAY}回までです。あした、もう一度お試しください。`);
  }
  addHit(rotateHits, device, DAY_MS);
  let next = newRoomCode();
  while (rooms.has(next) || moves.has(next)) next = newRoomCode();
  const t = now();
  // 保存先を先に書き換える。失敗したら、メモリは元のまま（500 を返す）で、保存先と食い違わない
  // （Supabase のときは書き終わるまで待つ。待っている間に同じ部屋をもう一度作り直さないように、印を付けておく）
  rotating.add(code);
  try {
    await store?.renameRoom(code, next, t);
  } finally {
    rotating.delete(code);
  }
  rooms.delete(code);
  room.code = next;
  room.invites = [];
  rooms.set(next, room);
  for (const move of moves.values()) if (move.code === code) move.code = next;
  moves.set(code, { code: next, at: t });
  saveRoom(room);
  console.log(`[room] 部屋のコードを作り直しました（${shortCode(code)} → ${shortCode(next)}）`);
  sendJson(res, 200, { code: next });
}

// /api/room 以下の入口を、道筋と方法で振り分ける
async function handleRoom(req, res, pathname, url) {
  const segs = pathname.split('/').slice(3); // ['', 'api', 'room', ...] の、room より後ろ
  if (segs.length > 0 && segs.some((s) => s === '')) throw new PublicError(404, '見つかりません。');
  const isRead = req.method === 'GET';
  // 送り元ごとの回数の上限。コードの総当たりを防ぐため、部屋を探す前（コードが合うかを答える前）に数える
  const ip = clientIp(req);
  const bucket = isRead ? roomReadHits : roomWriteHits;
  if (!takeHit(bucket, ip, isRead ? ROOM_READS_PER_MINUTE : ROOM_WRITES_PER_MINUTE, 60_000)) throw new PublicError(429, TOO_MANY);
  if (isRead || req.method === 'DELETE') checkOrigin(req);

  const [code, part, third] = segs;
  const expect = (...methods) => {
    if (!methods.includes(req.method)) throw new PublicError(405, BAD_REQUEST);
  };
  if (segs.length === 0) {
    expect('POST');
    return createRoom(req, res, ip);
  }
  if (segs.length === 1 && code === 'join') {
    expect('POST');
    return joinByInvite(req, res);
  }
  if (segs.length === 1) {
    expect('GET');
    return getRoom(url, code, res, headerDevice(req));
  }
  if (part === 'invites' && segs.length === 2) {
    expect('POST');
    return createInvite(req, code, res);
  }
  if (part === 'members' && segs.length === 2) {
    expect('GET');
    return listMembers(req, code, res);
  }
  if (part === 'members' && segs.length === 3) {
    expect('DELETE');
    return removeMember(req, code, third, res);
  }
  if (part === 'rotate' && segs.length === 2) {
    expect('POST');
    return rotateRoom(req, code, res);
  }
  if (part === 'posts' && segs.length === 2) {
    expect('POST');
    return addPost(req, code, res);
  }
  if (part === 'posts' && segs.length === 3) {
    expect('DELETE');
    return deletePost(req, code, third, res);
  }
  if (part === 'news' && segs.length === 2) {
    expect('POST');
    return makeRoomNews(req, code, res);
  }
  if (part === 'push' && segs.length === 2) {
    expect('GET', 'PUT', 'DELETE');
    if (req.method === 'GET') return getPush(req, code, res);
    if (req.method === 'PUT') return putPush(req, code, res);
    return deletePush(req, code, res);
  }
  if (part === 'shelf' && segs.length === 2) {
    expect('GET');
    return getShelf(req, url, code, res);
  }
  if (part === 'shelf' && segs.length === 3) {
    expect('PUT');
    return putShelf(req, code, third, res);
  }
  throw new PublicError(404, '見つかりません。');
}

async function handleStatic(pathname, res) {
  const entry = STATIC_FILES[pathname];
  const file = entry ? STATIC_CACHE.get(pathname) : undefined;
  if (!file) throw new PublicError(404, '見つかりません。');
  // 送りが進まない接続は切る。この応答の間だけの設定（次の要求が来ると、Node が接続の待ち時間を戻す）
  res.setTimeout(STATIC_SEND_TIMEOUT_MS, () => res.destroy());
  res.writeHead(200, {
    'Content-Type': entry[1],
    // フォントは大きい（約2MB）うえに変わらないので、1日は端末に保存させる。ほかは、起動し直して直したものがすぐ届くよう保存させない
    'Cache-Control': entry[1].startsWith('font/') ? 'public, max-age=86400' : 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...SECURITY_HEADERS,
  });
  res.end(file);
}

const server = http.createServer(async (req, res) => {
  try {
    if (!ALLOWED_HOSTS.has(req.headers.host)) throw new PublicError(403, '送り方が正しくありません。');
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      throw new PublicError(404, '見つかりません。');
    }
    const pathname = url.pathname;
    if (pathname === '/api/news') {
      // 公開の形では、1台実演用の入口は出さない（だれでも Claude を呼べてしまうため）
      if (PUBLIC) throw new PublicError(404, '見つかりません。');
      if (req.method !== 'POST') throw new PublicError(405, '送り方が正しくありません。');
      await handleNews(req, res);
    } else if (pathname === '/api/room' || pathname.startsWith('/api/room/')) {
      await handleRoom(req, res, pathname, url);
    } else if (req.method === 'GET') {
      await handleStatic(pathname, res);
    } else {
      throw new PublicError(405, '送り方が正しくありません。');
    }
  } catch (err) {
    if (err instanceof PublicError) {
      if (!res.headersSent) sendJson(res, err.status, { error: err.message, ...err.extra });
      return;
    }
    // 想定外のエラーは中身を画面に出さず、サーバーの記録にだけ残す
    console.error('[server] 想定外のエラー:', err);
    if (!res.headersSent) sendJson(res, 500, { error: 'うまく動きませんでした。もう一度お試しください。' });
  }
});

// ゆっくり送って接続を握り続けるやり方を防ぐため、受け取りの待ち時間を短くする
server.headersTimeout = 10_000;
server.requestTimeout = 30_000;

// 起動のときにも、1回掃除する。無料の置き場所は、使われないとすぐ止まるので、1時間ごとの掃除だけでは一度も回らず、
// 消すと約束した前の日の投稿・期限の切れた招待・使われていない部屋が、保存先に残り続けるため
if (loaded) {
  try {
    sweep();
  } catch (err) {
    console.log(`[room] 掃除に失敗しました（${err?.code ?? 'error'}）`);
  }
}
// 部屋の掃除。タイマーは、これだけでは終了を止めないようにしておく（unref）
// 掃除で保存先（SQLite）が例外を出しても、サーバーは止めない（記録には種類だけを出す）
setInterval(() => {
  try {
    sweep();
  } catch (err) {
    console.log(`[room] 掃除に失敗しました（${err?.code ?? 'error'}）`);
  }
}, SWEEP_MS).unref();

// 止めるように言われたら（Render は入れ替えや休止のときに SIGTERM を送る）、並んでいる保存を送り切ってから終わる
let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, async () => {
    if (stopping) return;
    stopping = true;
    server.close();
    try {
      const done = store?.pendingWrites ? await store.close(20_000) : (store?.close(), true);
      if (!done) console.log('[store] 送り切れなかった保存があります');
    } catch {
      console.log('[store] 終わるときの保存に失敗しました');
    }
    process.exit(0);
  });
}

server.listen(PORT, HOST, () => {
  console.log(PUBLIC
    ? `ちゃのま: 公開の形で待ち受けています（ポート ${PORT}、許可する Origin ${PUBLIC_ORIGINS.size} 件）。/api/news は出しません`
    : `ちゃのま: http://${HOST}:${PORT}/ で待ち受けています`);
  // どこに送るかを、起動のたびに見えるようにする（撮影の前に、本物の API だと確かめられる）
  const isReal = API_BASE === 'https://api.anthropic.com';
  if (!AI_ON) console.log('番組: アプリの決まった言葉で作ります（AI は使いません。使うときは CHANOMA_AI=1）');
  else console.log(isReal ? '送り先: 本物の Anthropic API' : `送り先: テスト用の接続先（${API_BASE}）。本物の API ではありません`);
});
