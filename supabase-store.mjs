// 部屋の保存先（Supabase の Postgres）。CHANOMA_SUPABASE_URL と CHANOMA_SUPABASE_SECRET_KEY を指定したときだけ使う。
// 無料の置き場所（Render の Free）はディスクを持てず、止まるたびにメモリの部屋を忘れるので、外の DB に残すための形。
// store.mjs（SQLite）と同じ名前の関数を持つ。外部ライブラリは使わず、Supabase の REST の窓口（PostgREST）に fetch で送る。
// - 書き込みは、呼ばれた順に1本の列に並べて、1件ずつ送る（順番が入れ替わって、古い中身で上書きしないように）
// - 送れないときは、少し待って3回までやり直す。それでもだめなら記録に出して、次の書き込みに進む
// - 部屋の保存だけは、あとで（1分ごとに）いまの中身を送り直す。端末の取り消しが保存されないまま再起動すると、
//   取り消したはずの端末と招待が生き返るため
// - 部屋のコードの作り直し（renameRoom）だけは、終わるまで待てるように Promise を返す（失敗したら、呼んだ側が 500 にする）
// - サーバーが止まるときは close() で、並んでいる書き込みを送り切ってから終わる
// 秘密の鍵（sb_secret_...）は apikey のヘッダーだけで送る。鍵の値は、記録にもエラーの文にも出さない。

const META_KEYS = ['posts', 'tries', 'touchedAt', 'lastAt', 'members', 'invites', 'notifiedDay'];
const metaOf = (room) => Object.fromEntries(META_KEYS.filter((k) => room[k] !== undefined).map((k) => [k, room[k]]));

const PAGE = 500;
const RETRY_WAITS_MS = [500, 2_000, 5_000];
const RESAVE_MS = 60_000;
const REQUEST_TIMEOUT_MS = 15_000;

// Postgres の jsonb は、半分に切れた絵文字（組になっていないサロゲート）と U+0000 を受け付けず、行をまるごと断る。
// 1文字のせいで部屋全体が保存されなくなるのを防ぐため、送る前に、切れた絵文字は U+FFFD に置き換え、U+0000 は取り除く
const forPostgres = (key, value) => (typeof value === 'string' ? value.toWellFormed().replaceAll('\u0000', '') : value);

// 設定を確かめる。問題があれば { error }（値は返さず、変数名だけを返す）。allowHttp はテストで偽の窓口を使うときだけ
export function checkSupabaseConfig({ url, key }, { allowHttp = false } = {}) {
  if (!url && !key) return { off: true };
  if (!url) return { error: 'CHANOMA_SUPABASE_URL がありません' };
  if (!key) return { error: 'CHANOMA_SUPABASE_SECRET_KEY がありません' };
  let u;
  try {
    u = new URL(url);
  } catch {
    return { error: 'CHANOMA_SUPABASE_URL を URL として読めません' };
  }
  if (u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) {
    return { error: 'CHANOMA_SUPABASE_URL は https://<プロジェクト>.supabase.co の形で入れてください' };
  }
  const okHttps = u.protocol === 'https:' && u.port === '' && /^[a-z0-9-]+\.supabase\.co$/.test(u.hostname);
  if (!okHttps && !(allowHttp && u.protocol === 'http:')) {
    return { error: 'CHANOMA_SUPABASE_URL は https://<プロジェクト>.supabase.co の形で入れてください' };
  }
  if (!/^[A-Za-z0-9._-]{20,400}$/.test(key)) return { error: 'CHANOMA_SUPABASE_SECRET_KEY の形が正しくありません' };
  return { base: `${u.origin}/rest/v1` };
}

export async function openSupabaseStore({ url, key }, { allowHttp = false, fetchImpl = fetch, retryWaitsMs = RETRY_WAITS_MS, resaveMs = RESAVE_MS, log = console.log } = {}) {
  const cfg = checkSupabaseConfig({ url, key }, { allowHttp });
  if (cfg.off) return null;
  if (cfg.error) throw new Error(cfg.error);
  const base = cfg.base;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // 1回の問い合わせ。2xx 以外は、状態コードだけを持ったエラーにする（返ってきた本文は記録に出さない）
  async function call(method, pathAndQuery, { body, prefer } = {}) {
    const headers = { apikey: key, Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (prefer) headers.Prefer = prefer;
    const res = await fetchImpl(`${base}${pathAndQuery}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body, forPostgres),
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      const err = new Error(`status ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return text ? JSON.parse(text) : null;
  }

  // やり直す値打ちのある失敗か（通信できない、時間切れ、429、5xx）。401・403・404・400 などは、やり直しても同じ
  const retryable = (err) => !err.status || err.status === 408 || err.status === 429 || err.status >= 500;

  async function withRetry(label, fn) {
    for (let i = 0; ; i++) {
      try {
        return await fn();
      } catch (err) {
        if (i >= retryWaitsMs.length || !retryable(err)) {
          log(`[store] Supabase への${label}に失敗しました（${err.status ? `状態 ${err.status}` : '通信できません'}）`);
          throw err;
        }
        await sleep(retryWaitsMs[i]);
      }
    }
  }

  // 書き込みの列。前の書き込みが失敗しても、列は止めない
  let tail = Promise.resolve();
  let pending = 0;
  function enqueue(label, fn) {
    pending++;
    const p = tail.then(() => withRetry(label, fn)).finally(() => {
      pending--;
    });
    tail = p.catch(() => {});
    return p;
  }
  // 結果を待たない書き込み（失敗は withRetry が記録に出す）
  const fireAndForget = (label, fn) => {
    enqueue(label, fn).catch(() => {});
  };

  const enc = encodeURIComponent;

  // コードを作り直している間（renameRoom を待っている間）に、古いコードで並んだ書き込みがあっても、
  // 作り直しが済んだあとは新しいコードの行に書く。古いコードで行を作り直してしまわないように、実行するときにコードを決める
  const aliases = new Map(); // 古いコード → 新しいコード（作り直しが済んだものだけ）
  const resolve = (code) => {
    let c = code;
    for (let i = 0; i < 20 && aliases.has(c); i++) c = aliases.get(c);
    return c;
  };

  // すべての行を、決まった順に少しずつ読む（PostgREST は1回に返す行数に上限があるため）
  async function readAll(table, select, order) {
    const rows = [];
    for (let offset = 0; ; offset += PAGE) {
      const page = await withRetry('読み込み', () => call('GET', `/${table}?select=${select}&order=${order}&limit=${PAGE}&offset=${offset}`));
      rows.push(...page);
      if (page.length < PAGE) return rows;
    }
  }

  // 保存できていない部屋（いまのコード → 部屋）と、消した部屋のコード（送り直しで、消した部屋を作り直さないため）
  const unsaved = new Map();
  const deleted = new Set();
  let resaveTimer = null;
  function resaveUnsaved() {
    clearTimeout(resaveTimer);
    resaveTimer = null;
    const list = [...unsaved];
    unsaved.clear();
    for (const [code, room] of list) saveRoom(code, room);
  }
  function saveRoom(code, room) {
    const meta = metaOf(room);
    enqueue('部屋の保存', () => call('POST', '/rooms?on_conflict=code', { body: [{ code: resolve(code), meta }], prefer: 'resolution=merge-duplicates,return=minimal' })).then(
      () => unsaved.delete(resolve(code)),
      (err) => {
        // 断られたもの（400 など）は、送り直しても同じなので、控えない
        if (!retryable(err) || deleted.has(resolve(code))) return;
        unsaved.set(resolve(code), room);
        resaveTimer ??= setTimeout(resaveUnsaved, resaveMs).unref();
      },
    );
  }

  return {
    saveRoom,
    deleteRoom(code) {
      deleted.add(resolve(code));
      unsaved.delete(resolve(code));
      fireAndForget('部屋の削除', () => call('POST', '/rpc/chanoma_delete_room', { body: { p_code: resolve(code) }, prefer: 'return=minimal' }));
    },
    saveProgram(code, date, program) {
      fireAndForget('番組の保存', () => call('POST', '/programs?on_conflict=code,date', { body: [{ code: resolve(code), date, data: program }], prefer: 'resolution=merge-duplicates,return=minimal' }));
    },
    deleteProgram(code, date) {
      fireAndForget('番組の削除', () => call('DELETE', `/programs?code=eq.${enc(resolve(code))}&date=eq.${enc(date)}`, { prefer: 'return=minimal' }));
    },
    // これだけは待てる。列の前の書き込みが終わってから、1回の取引（DB の関数）で書き換える
    renameRoom(oldCode, newCode, at) {
      return enqueue('部屋のコードの作り直し', async () => {
        await call('POST', '/rpc/chanoma_rename_room', { body: { p_old: oldCode, p_new: newCode, p_at: at }, prefer: 'return=minimal' });
        aliases.set(oldCode, newCode);
      });
    },
    deleteMove(oldCode) {
      fireAndForget('移り先の削除', () => {
        aliases.delete(oldCode);
        return call('DELETE', `/moves?old=eq.${enc(oldCode)}`, { prefer: 'return=minimal' });
      });
    },
    // 起動のときに、保存してある部屋をすべて読む。読めない行は飛ばす
    async load() {
      const rooms = new Map();
      for (const row of await readAll('rooms', 'code,meta', 'code.asc')) {
        if (typeof row.code !== 'string' || !row.meta || typeof row.meta !== 'object') {
          log('[store] 読めない部屋の行を飛ばしました');
          continue;
        }
        rooms.set(row.code, { ...row.meta, programs: new Map() });
      }
      for (const row of await readAll('programs', 'code,date,data', 'code.asc,date.asc')) {
        const room = rooms.get(row.code);
        if (!room) continue;
        if (!row.data || typeof row.data !== 'object') {
          log('[store] 読めない番組の行を飛ばしました');
          continue;
        }
        room.programs.set(row.date, row.data);
      }
      const moves = new Map();
      for (const row of await readAll('moves', 'old,code,at', 'old.asc')) {
        moves.set(row.old, { code: row.code, at: Number(row.at) });
      }
      return { rooms, moves };
    },
    // 並んでいる書き込みを送り切る。待つのは timeoutMs まで
    async close(timeoutMs = 20_000) {
      resaveUnsaved();
      if (pending === 0) return true;
      let timer;
      const done = await Promise.race([
        tail.then(() => true),
        new Promise((r) => {
          timer = setTimeout(() => r(false), timeoutMs);
        }),
      ]);
      clearTimeout(timer);
      return done;
    },
    pendingWrites: () => pending,
  };
}
