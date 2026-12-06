// /screen を回線なしでも開けるようにするための Service Worker（仕様書 19章）。
// 登録するのは /screen だけで、効く範囲（scope）も /screen に絞る（src/lib/offline.ts）。観客のスマホの /vote には効かない。
//
// - 画面の入れ物（index.html）と JS・CSS・画像を、取れたときに保存し、回線がないときは保存した物を返す
// - /ws と /api/* は扱わない。/api/stages は答えを含むので、ここに保存してはいけない
// - 動画（blob: や Range 付きの取得）も扱わない
// - 画面の入れ物は1つの決まった名前で保存し、取得元の URL（?key= 付き）も残さないよう作り直して保存する

const PREFIX = "jushin-";
const CACHE = `${PREFIX}v1`;
// どのパス（/screen、/admin、/vote）も同じ index.html なので、1件だけ持つ
const SHELL_KEY = "/__offline-shell__";
// 回線が遅いときに待つ上限。過ぎたら保存した物を返す（保存が無ければそのまま待つ）
const TIMEOUT_MS = 4000;
// 画面の入れ物は長めに待つ。会場の Wi‑Fi が遅いだけで、デプロイ前の古い画面に切り替わらないように
const SHELL_TIMEOUT_MS = 10000;

self.addEventListener("install", (event) => {
  self.skipWaiting();
  // 最初に開いたときの読み込みはまだここを通らないので、入れ物だけ先に取っておく（失敗しても入れる）
  event.waitUntil(
    (async () => {
      try {
        const res = await fetch(new Request("/", { cache: "no-store" }));
        if (res.ok && !res.redirected) await (await caches.open(CACHE)).put(SHELL_KEY, await stripUrl(res));
      } catch {
        // 回線がなければ次に開いたときに保存する
      }
    })(),
  );
});

// 画面から「最初の読み込みで使ったファイル」の一覧を受け取り、保存する（src/lib/offline.ts）。
// 最初の読み込みはここを通っていないので、分割された JS などが保存されていないため
self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || data.type !== "cache-urls" || !Array.isArray(data.urls)) return;
  event.waitUntil(
    Promise.all(
      data.urls.map(async (u) => {
        let url;
        try {
          url = new URL(u, self.location.origin);
        } catch {
          return;
        }
        if (!cacheable(url)) return;
        const cache = await caches.open(CACHE);
        if (await cache.match(url.href, { ignoreVary: true })) return;
        try {
          const res = await fetch(new Request(url.href));
          if (res.ok && res.type === "basic" && res.status === 200) await cache.put(url.href, res);
        } catch {
          // 取れなかった物は諦める
        }
      }),
    ),
  );
});

/** 保存してよい URL か（同じサイトの、鍵・答え・WebSocket・動画以外） */
function cacheable(url) {
  if (url.origin !== self.location.origin) return false;
  if (url.pathname === "/ws" || url.pathname.startsWith("/api/")) return false;
  if (url.searchParams.has("key")) return false;
  if (/\.(mp4|webm|mov|m4v)$/i.test(url.pathname)) return false;
  return true;
}

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      // 版を上げたときに古い保存を消す（ほかのサイトの物には触らない）
      const names = await caches.keys();
      await Promise.all(names.filter((n) => n.startsWith(PREFIX) && n !== CACHE).map((n) => caches.delete(n)));
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.protocol !== "http:" && url.protocol !== "https:") return;
  if (url.origin !== self.location.origin) return;
  // 鍵や答えを含む通信は素通しにする
  if (url.pathname === "/ws" || url.pathname.startsWith("/api/")) return;
  // 動画・音声と、途中からの取得は扱わない
  if (req.headers.has("range") || req.destination === "video" || req.destination === "audio") return;

  if (req.mode === "navigate") {
    // /screen?key=… で開いても、保存の名前は SHELL_KEY なので鍵は残らない
    event.respondWith(navigation(req));
  } else if (url.searchParams.has("key")) {
    // 鍵の付いた URL は保存の名前にしない
    return;
  } else if (url.pathname.startsWith("/assets/")) {
    // 本番ビルドの /assets/ は名前に中身のハッシュが入っていて変わらない
    event.respondWith(cacheFirst(req));
  } else {
    // /title.png など、開発中の /src/... や /@vite/client もここ
    event.respondWith(networkFirst(req, req));
  }
});

/** 保存用に作り直す。Response は取得元の URL（/screen?key=… など）を持っているので、それを残さない */
async function stripUrl(res) {
  return new Response(await res.blob(), { status: res.status, statusText: res.statusText, headers: res.headers });
}

/** 画面の入れ物：回線優先。取れたら決まった名前で保存し、取れない・サーバーのエラー・遅すぎるときは保存した物 */
async function navigation(req) {
  const cache = await caches.open(CACHE);
  const saved = () => cache.match(SHELL_KEY, { ignoreVary: true });
  const res = await fetchOrSaved(req, SHELL_TIMEOUT_MS, saved);
  if (res.ok && !res.redirected && res.type === "basic") {
    await cache.put(SHELL_KEY, await stripUrl(res.clone()));
    return res;
  }
  // 5xx（Cloudflare のエラー画面など）でも、保存した画面があればそれで開く
  return (res.status >= 500 && (await saved())) || res;
}

/** 回線優先。取れたら保存し、取れない・遅いときは保存した物。保存が無ければ通信を待つ */
async function networkFirst(req, key) {
  const cache = await caches.open(CACHE);
  const res = await fetchOrSaved(req, TIMEOUT_MS, () => cache.match(key, { ignoreVary: true }));
  if (res.ok && res.type === "basic" && res.status === 200) {
    await cache.put(key, res.clone());
  }
  return res;
}

/**
 * 通信を始め、timeoutMs までに返らなければ保存した物を返す。保存が無ければ通信をそのまま待つ。
 * 通信が失敗したら保存した物、それも無ければ失敗を返す
 */
async function fetchOrSaved(req, timeoutMs, saved) {
  const network = fetch(req);
  let timer;
  const late = new Promise((resolve) => (timer = setTimeout(() => resolve("late"), timeoutMs)));
  try {
    const first = await Promise.race([network, late]);
    if (first !== "late") return first;
    const hit = await saved();
    if (hit) return hit;
    return await network;
  } catch (e) {
    const hit = await saved();
    if (hit) return hit;
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** 保存優先（中身の変わらない /assets/ 用） */
async function cacheFirst(req) {
  const cache = await caches.open(CACHE);
  const saved = await cache.match(req, { ignoreVary: true });
  if (saved) return saved;
  return networkFirst(req, req);
}
