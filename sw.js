/* MINAMI PRISM Service Worker: 通知＋表示高速化キャッシュ＋オフライン対応 */
const CACHE = "prism-v19";
const SB_REST = "https://hsogdrmlonuxtknbwkuu.supabase.co/rest/v1/";

self.addEventListener("install", (event) => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET") return;
  // Supabaseの読み取りデータ: ネットワーク優先（常に最新）、失敗したら前回キャッシュで表示（山間部などのオフライン対応）
  if (event.request.url.indexOf(SB_REST) === 0) {
    event.respondWith(
      fetch(event.request)
        .then((res) => {
          if (res.status === 200) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(event.request, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() =>
          caches.match(event.request).then((hit) => hit || Response.error())
        )
    );
    return;
  }
  // 対象は同一オリジンのGETだけ（CDN等には触らない）
  if (url.origin !== self.location.origin) return;
  if (event.request.mode === "navigate") {
    // ページ本体: ネットワーク優先（更新を即反映）、失敗したら前回のキャッシュ
    event.respondWith(
      fetch(event.request)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put("/", copy));
          return res;
        })
        .catch(() => caches.match("/"))
    );
    return;
  }
  // 画像・マニフェスト等: キャッシュ優先で高速表示
  event.respondWith(
    caches.match(event.request).then((hit) =>
      hit || fetch(event.request).then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(event.request, copy));
        return res;
      })
    )
  );
});

self.addEventListener("push", (event) => {
  let data = { title: "MINAMI PRISM", body: "新しい投稿があります", url: "/" };
  try {
    if (event.data) data = Object.assign(data, event.data.json());
  } catch (e) { /* 本文がJSONでない場合は既定文を使う */ }
  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: "/image.png",
      badge: "/image.png",
      vibrate: [200, 100, 200],
      data: { url: data.url || "/" },
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || "/";
  event.waitUntil(
    clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      for (const c of list) {
        if ("focus" in c) return c.focus();
      }
      return clients.openWindow(url);
    })
  );
});
