// ちゃのまの Service Worker。電波がないときでも、画面だけは開けるようにする。
// - 画面のファイル（HTML と JS）は、まずサーバーから取り、取れないときだけ控え（キャッシュ）を使う。
//   控えを先に使うと、サーバーの入口を変えたあとも、古い画面が動き続けてしまうため
// - フォントは大きく、変わらないので、控えを先に使う
// - /api/ と、GET 以外の通信には触らない（投稿や番組を控えに残さない）

// 控えの名前。配るファイルの中身を大きく変えたら、数字を上げて古い控えを捨てる
const CACHE = 'chanoma-v1';
// 入れたときに控えておくファイル。server.mjs の STATIC_FILES にあるものだけを並べる
const SHELL = [
  '/',
  '/about',
  '/app.js',
  '/safe.js',
  '/sound.js',
  '/voice.js',
  '/sprites.js',
  '/pixel.js',
  '/effects.js',
  '/sample.js',
  '/room.js',
  '/level.js',
  '/chanoma-room.js',
  '/manifest.webmanifest',
  '/icon-192.png',
  '/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)));
});

// 古い名前の控えを捨てる
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // ほかのサイトへの通信と、部屋の入口は、そのまま通す
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  if (url.pathname.startsWith('/fonts/')) {
    event.respondWith(cacheFirst(req));
    return;
  }
  event.respondWith(networkFirst(req));
});

// 控えを先に見る。なければサーバーから取り、控えに足す
async function cacheFirst(req) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) cache.put(req, res.clone());
  return res;
}

// サーバーを先に見る。取れたら控えを新しくし、取れないときだけ控えを返す。
// 招待リンク（/#r=...）や ?付きの URL で開いても、画面は '/' の控えで開けるよう、検索の文字は見ずに探す
async function networkFirst(req) {
  const cache = await caches.open(CACHE);
  try {
    const res = await fetch(req);
    if (res.ok) cache.put(req, res.clone());
    return res;
  } catch (err) {
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    if (req.mode === 'navigate') {
      const shell = await cache.match('/');
      if (shell) return shell;
    }
    throw err;
  }
}

// 通知（中身なし）。サーバーは「番組ができた」ことだけを知らせるので、文はここで決めたものを出す。
// waitUntil の中で出さないと、ブラウザが代わりに決まった文の通知を出してしまう
self.addEventListener('push', (event) => {
  event.waitUntil(
    self.registration.showNotification('ちゃのま', { body: '今夜の番組ができました', icon: '/icon-192.png', tag: 'chanoma-program' }),
  );
});

// 通知を押したら、開いている画面があればそれを前に出し、なければ開く
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      const open = list.find((c) => new URL(c.url).origin === self.location.origin);
      return open ? open.focus() : clients.openWindow('/');
    }),
  );
});
