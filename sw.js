// Kraken — служебный файл (service worker): уведомления и обновление. Приложение открывается с устройства сразу, даже без сети,
// а новая версия скачивается в фоне и включается, когда приложение свернули или открыли заново.
// - У каждой версии своя копия файлов. Метку версии сюда и в index.html ставит tools/stamp.py, она одна и та же.
// - Новая копия принимается только целиком и только если страница в ней — той же версии: сразу после выкладки серверы
//   несколько минут отдают то новые файлы, то прежние. Не сошлось — работает прежняя копия, попробуем в следующий раз.
// - Копию на устройстве стёрли (целиком или частично) — при открытии с интернетом она докачивается сама (repair).
// - Когда новая версия включена, страница узнаёт об этом по событию controllerchange (блок «обновление в фоне» в index.html).
const BUILD = '2026-12-24·99ef8136';
// Все файлы сайта, кроме самого sw.js. './' — это index.html. Добавили картинку — впишите сюда.
const FILES = ['./', 'manifest.webmanifest', 'touch-icon.png', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png'];

// Адрес github.io общий для всех приложений, поэтому имя копии берём из адреса приложения. Вручную не прописывать.
const BASE = new URL(self.registration.scope).pathname; // например, /drobi/
const MINE = 'app:' + BASE + ':';
const CACHE = MINE + BUILD;
const HOME = new URL('./', self.registration.scope).href;
const URLS = new Set(FILES.map((f) => new URL(f, HOME).href));

async function load(cache, url) {
  // метка в адресе — чтобы не получить прежний файл из кэша браузера или GitHub Pages
  const r = await fetch(new Request(url + '?v=' + encodeURIComponent(BUILD), { cache: 'reload' }));
  if (r.status !== 200) throw new Error(url + ': ' + r.status);
  if (url === HOME) {
    const text = await r.clone().text();
    if (!text.includes('<meta name="app-build" content="' + BUILD + '">')) throw new Error('страница другой версии');
  }
  await cache.put(url, r);
}
async function install() {
  try {
    const cache = await caches.open(CACHE);
    await Promise.all([...URLS].map((u) => load(cache, u)));
  } catch (e) {
    await caches.delete(CACHE);
    throw e;
  }
  await self.skipWaiting();
}
// Каких-то файлов своей версии на устройстве нет — докачиваем. Сначала страница: если на сайте уже другая версия,
// load остановится на сверке меток и ничего не запишет. Нет связи — тоже ничего страшного: попробуем при следующем открытии.
let repairing = null;
async function repair() {
  const cache = await caches.open(CACHE);
  const have = await Promise.all([...URLS].map((u) => cache.match(u)));
  const lost = [...URLS].filter((u, i) => !have[i]);
  if (!lost.length) return;
  await load(cache, HOME);
  await Promise.all(lost.filter((u) => u !== HOME).map((u) => load(cache, u)));
}
self.addEventListener('install', (e) => e.waitUntil(install()));
self.addEventListener('activate', (e) => {
  // удаляем только свои прежние копии (kraken-v2 — так они назывались до версии 12); чужие не трогаем
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => (k.startsWith(MINE) && k !== CACHE) || /^kraken-v\d+$/.test(k)).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
// страница спрашивает, какая версия лежит на устройстве
self.addEventListener('message', (e) => { if (e.data === 'build' && e.ports[0]) e.ports[0].postMessage(BUILD); });

self.addEventListener('fetch', (e) => {
  const req = e.request;
  // Range — звук и видео: Safari ждёт от них ответ по частям, поэтому такие запросы идут в сеть
  if (req.method !== 'GET' || req.headers.has('range')) return;
  const u = new URL(req.url);
  if (u.searchParams.has('upd')) return; // так проверяли обновление прежние версии шаблона — им нужен ответ сайта
  let url = u.origin + u.pathname;
  if (url === HOME + 'index.html') url = HOME;
  if (!URLS.has(url)) return; // не наш файл — из сети
  const answer = caches.open(CACHE).then((c) => c.match(url)).catch(() => null).then((r) => r || fetch(req));
  e.respondWith(answer);
  // приложение открыли: сначала отдаём страницу, потом проверяем, цела ли копия, — открытие не ждёт
  if (req.mode === 'navigate' && url === HOME) {
    e.waitUntil(answer.catch(() => {}).then(() => (repairing = repairing || repair().catch(() => {}).then(() => { repairing = null; }))));
  }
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
