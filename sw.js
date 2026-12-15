// Kraken — служебный файл (service worker): открытие без интернета и уведомления.
// Страница — из сети (свежая версия), без сети или за 4 секунды не ответила — из сохранённой копии.
// Значки и manifest — из копии. Проверка обновления (?upd=) и GitHub API сюда не попадают.
const CACHE = 'kraken-v1';
const FILES = ['./', 'manifest.webmanifest', 'apple-touch-icon.png', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith('kraken-') && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

function fromNetwork(req) {
  return fetch(req).then((r) => {
    if (r.ok && r.type === 'basic') { const copy = r.clone(); caches.open(CACHE).then((c) => c.put('./', copy)); }
    return r;
  });
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  if (url.searchParams.has('upd')) return;
  if (req.mode === 'navigate') {
    const net = fromNetwork(req);
    e.respondWith(new Promise((resolve) => {
      let done = false;
      const fallback = () => caches.match('./').then((c) => { if (c && !done) { done = true; resolve(c); } });
      const t = setTimeout(fallback, 4000);
      net.then((r) => { clearTimeout(t); if (!done) { done = true; resolve(r); } })
        .catch(() => { clearTimeout(t); caches.match('./').then((c) => { if (!done) { done = true; resolve(c || Response.error()); } }); });
    }));
    return;
  }
  const name = url.pathname.split('/').pop();
  if (FILES.includes(name)) e.respondWith(caches.match(name).then((c) => c || fetch(req)));
});

// уведомление: {t: заголовок, b: текст, n: цифра на иконке, g: метка (новое с той же меткой заменяет старое)}
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { t: 'Kraken', b: e.data ? e.data.text() : '' }; }
  const jobs = [self.registration.showNotification(d.t || 'Kraken', { body: d.b || '', tag: d.g || undefined, icon: 'icon-192.png', badge: 'icon-192.png', data: { url: './' } })];
  if (typeof d.n === 'number' && self.navigator && 'setAppBadge' in self.navigator) {
    jobs.push((d.n > 0 ? self.navigator.setAppBadge(d.n) : self.navigator.clearAppBadge()).catch(() => {}));
  }
  e.waitUntil(Promise.all(jobs));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    for (const c of list) if ('focus' in c) return c.focus();
    return self.clients.openWindow('./');
  }));
});
