// 中身なしの Web Push（番組ができたことだけを知らせる）。Node 標準の crypto と fetch だけで送る。
// 中身を送らないので、通知の暗号化は要らない。送り先の URL と、VAPID（送り主を名乗るための鍵）の署名だけを使う。
// このファイルはサーバーだけが読む（配るファイルの一覧には入れない）
import crypto from 'node:crypto';

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const B64U_PATTERN = /^[A-Za-z0-9_-]+$/;

// VAPID の鍵の組を作る。公開鍵は P-256 の点（65バイト）、秘密鍵は 32バイトを、それぞれ base64url にする
export function generateVapidKeys() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const pub = publicKey.export({ format: 'jwk' });
  const priv = privateKey.export({ format: 'jwk' });
  const point = Buffer.concat([Buffer.from([4]), Buffer.from(pub.x, 'base64url'), Buffer.from(pub.y, 'base64url')]);
  return { publicKey: b64u(point), privateKey: priv.d };
}

// 環境変数の鍵を読む。足りない・形が違う・組になっていないときは { error } を返す（値そのものは返さず、変数名だけを返す）
export function loadVapid({ publicKey, privateKey, subject }) {
  if (!publicKey) return { error: 'CHANOMA_VAPID_PUBLIC がありません' };
  if (!privateKey) return { error: 'CHANOMA_VAPID_PRIVATE がありません' };
  if (!subject) return { error: 'CHANOMA_VAPID_SUBJECT がありません' };
  if (!/^(mailto:|https:\/\/)/.test(subject) || subject.length > 200) return { error: 'CHANOMA_VAPID_SUBJECT は mailto: か https:// で始めてください' };
  if (!B64U_PATTERN.test(publicKey) || !B64U_PATTERN.test(privateKey)) return { error: 'CHANOMA_VAPID_PUBLIC か CHANOMA_VAPID_PRIVATE の形が正しくありません' };
  const point = Buffer.from(publicKey, 'base64url');
  const d = Buffer.from(privateKey, 'base64url');
  if (point.length !== 65 || point[0] !== 4 || d.length !== 32) return { error: 'CHANOMA_VAPID_PUBLIC か CHANOMA_VAPID_PRIVATE の長さが正しくありません' };
  let key;
  let pub;
  try {
    const jwk = { kty: 'EC', crv: 'P-256', x: b64u(point.subarray(1, 33)), y: b64u(point.subarray(33, 65)) };
    key = crypto.createPrivateKey({ key: { ...jwk, d: b64u(d) }, format: 'jwk' });
    pub = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  } catch {
    return { error: 'CHANOMA_VAPID_PUBLIC か CHANOMA_VAPID_PRIVATE を鍵として読めません' };
  }
  // 公開鍵と秘密鍵が組になっているかを、署名して確かめる（組でないと、送り先に黙って断られるため）
  const probe = Buffer.from('chanoma-vapid-check');
  const sig = crypto.sign('sha256', probe, { key, dsaEncoding: 'ieee-p1363' });
  if (!crypto.verify('sha256', probe, { key: pub, dsaEncoding: 'ieee-p1363' }, sig)) return { error: 'CHANOMA_VAPID_PUBLIC と CHANOMA_VAPID_PRIVATE が組になっていません' };
  return { publicKey, key, subject };
}

// 通知の送り先として受け付ける場所。ブラウザの通知の窓口（Chrome・Firefox・Edge・Safari）だけにして、
// サーバーから好きな場所へ問い合わせさせない（SSRF を防ぐ）。完全一致か、「.」を前に付けた後ろの一致で比べる
const PUSH_HOSTS = ['fcm.googleapis.com', 'web.push.apple.com'];
const PUSH_HOST_SUFFIXES = ['.push.services.mozilla.com', '.notify.windows.com', '.push.apple.com'];
const MAX_ENDPOINT_CHARS = 1024;

// testOrigin は、公開しない形のテストだけで使う（偽の送り先を、ローカルに立てるため）
export function isPushEndpoint(endpoint, { testOrigin = '' } = {}) {
  if (typeof endpoint !== 'string' || endpoint.length === 0 || endpoint.length > MAX_ENDPOINT_CHARS) return false;
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.username || url.password || url.hash) return false;
  if (testOrigin && url.origin === testOrigin) return true;
  if (url.protocol !== 'https:' || url.port !== '') return false;
  const host = url.hostname.toLowerCase();
  return PUSH_HOSTS.includes(host) || PUSH_HOST_SUFFIXES.some((s) => host.endsWith(s) && host.length > s.length);
}

// 送り主を名乗る署名（JWT）。aud は送り先の origin、期限は12時間
export function vapidAuthorization(endpoint, vapid, nowMs) {
  const header = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const claims = b64u(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(nowMs / 1000) + 12 * 3600, sub: vapid.subject }));
  const data = `${header}.${claims}`;
  const sig = crypto.sign('sha256', Buffer.from(data), { key: vapid.key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${data}.${b64u(sig)}, k=${vapid.publicKey}`;
}

// 中身なしの通知を1件送り、送り先の答えの状態コードを返す（通信できなければ 0）。
// 転送（リダイレクト）はたどらない。届くまで待つのは決まった時間だけ
export async function sendPush(endpoint, vapid, { nowMs = Date.now(), timeoutMs = 10_000, fetchImpl = fetch } = {}) {
  try {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { Authorization: vapidAuthorization(endpoint, vapid, nowMs), TTL: String(6 * 3600), Urgency: 'normal', 'Content-Length': '0' },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    await res.arrayBuffer().catch(() => null);
    return res.status;
  } catch {
    return 0;
  }
}
