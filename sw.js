const CACHE = "shashlichnaya-v6";
const SHELL = [
  "/", "/index.html", "/manifest.webmanifest",
  "/assets/mascot.png", "/assets/qr-menu.png", "/assets/icon-192.png", "/assets/icon-512.png",
  "/assets/food/hero.jpg", "/assets/food/set.jpg", "/assets/food/lyulya.jpg",
  "/assets/food/shaurma.jpg", "/assets/food/ryba.jpg", "/assets/food/stoly.jpg",
  "/assets/food/napitki.jpg",
  "/assets/food/mangal-hero.jpg", "/assets/food/interior-hall.jpg", "/assets/food/set-board.jpg", "/assets/food/coals-bg.jpg"
];
self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", e => {
  const url = new URL(e.request.url);
  if (url.pathname.startsWith("/api/")) return; // API — только сеть
  e.respondWith(
    caches.match(e.request).then(hit =>
      hit || fetch(e.request).then(res => {
        const copy = res.clone();
        caches.open(CACHE).then(c => c.put(e.request, copy));
        return res;
      }).catch(() => caches.match("/index.html"))
    )
  );
});
// Web Push: статус заказа гостю
self.addEventListener("push", e => {
  let data = {};
  try { data = e.data ? e.data.json() : {}; } catch (err) { data = { body: e.data ? e.data.text() : "" }; }
  const title = data.title || "Шашлычная №1";
  e.waitUntil(self.registration.showNotification(title, {
    body: data.body || "Статус вашего заказа обновился.",
    icon: data.icon || "/assets/icon-192.png",
    badge: "/assets/icon-192.png",
    tag: data.tag || "sh1-order",
    data: { url: data.url || "/" }
  }));
});
self.addEventListener("notificationclick", e => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || "/";
  e.waitUntil(clients.matchAll({ type: "window", includeUncontrolled: true }).then(list => {
    for (const c of list) { if ("focus" in c) return c.focus(); }
    return clients.openWindow(url);
  }));
});
