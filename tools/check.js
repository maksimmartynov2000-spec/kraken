// Проверка «Kraken»: вид на iPhone 15 и iPad Pro 11 (обе ориентации), светлая и тёмная тема,
// вход по ключу, задания и отметки, фото (отправка и очередь без связи), пометки, вкладки, самообновление.
// GitHub подменяется: запросы к api.github.com отвечает сама проверка (репозиторий в памяти).
// Запуск: node tools/check.js            — всё
//         node tools/check.js quick      — только iPhone 15 и iPad Pro 11 стоя
//         node tools/check.js --data=../kraken-data  — вместо вымышленных данных взять папку (только для своих скриншотов)
// Скриншоты — в .work/ (в git не попадают).
const { chromium } = require('playwright');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const WORK = path.join(ROOT, '.work');
fs.mkdirSync(WORK, { recursive: true });
const QUICK = process.argv.includes('quick');
const DATA = (process.argv.find((a) => a.startsWith('--data=')) || '').slice(7);

const SITE = path.join(WORK, 'site');
fs.mkdirSync(SITE, { recursive: true });
const SRC = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const put = (build) => {
  fs.writeFileSync(path.join(SITE, 'index.html'), SRC.replace(/(name="app-build" content=")[^"]*/, '$1' + build));
  for (const f of ['manifest.webmanifest', 'apple-touch-icon.png', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'sw.js']) fs.copyFileSync(path.join(ROOT, f), path.join(SITE, f));
};
const TYPES = { '.js': 'text/javascript; charset=utf-8', '.html': 'text/html; charset=utf-8', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const server = http.createServer((req, res) => {
  const p = path.join(SITE, decodeURIComponent(req.url.split('?')[0]).replace(/\/$/, '/index.html'));
  if (!p.startsWith(SITE) || !fs.existsSync(p)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(p)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  res.end(fs.readFileSync(p));
});

let fails = 0;
const ok = (cond, what) => { console.log((cond ? '  ✓ ' : '  ✗ ') + what); if (!cond) fails++; };

// ---------- поддельный GitHub ----------
const TOKEN = 'github_pat_TESTTOKEN_1234567890abcdefXYZ';
const PREFIX = '/repos/maksimmartynov2000-spec/kraken-data';
const balDate = (shift) => new Date(Date.now() + 8 * 3600e3 + (shift || 0) * 86400e3).toISOString().slice(0, 10);
const gitSha = (buf) => crypto.createHash('sha1').update('blob ' + buf.length + '\0').update(buf).digest('hex');

function makeRepo(files) {
  const repo = { files: new Map(), puts: [], offline: false, slowPut: 0 };
  for (const [p, b] of Object.entries(files)) repo.files.set(p, Buffer.isBuffer(b) ? b : Buffer.from(typeof b === 'string' ? b : JSON.stringify(b, null, 2)));
  repo.json = (p) => JSON.parse(repo.files.get(p).toString());
  return repo;
}
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept', 'Access-Control-Allow-Methods': 'GET, PUT, OPTIONS' };
async function ghRoute(repo, route) {
  const req = route.request();
  if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
  if (repo.offline) return route.abort('internetdisconnected');
  const u = new URL(req.url());
  const send = (status, body, type) => route.fulfill({ status, headers: Object.assign({ 'Content-Type': type || 'application/json' }, CORS), body: Buffer.isBuffer(body) ? body : JSON.stringify(body) });
  if ((req.headers().authorization || '') !== 'Bearer ' + TOKEN) return send(401, { message: 'Bad credentials' });
  if (!u.pathname.startsWith(PREFIX)) return send(404, { message: 'Not Found' });
  const p = u.pathname.slice(PREFIX.length);
  if (p === '' && req.method() === 'GET') return send(200, { name: 'kraken-data', private: true, default_branch: 'main' });
  if (p === '/git/trees/main') return send(200, { truncated: false, tree: [...repo.files].map(([path, b]) => ({ path, type: 'blob', sha: gitSha(b), size: b.length })) });
  let m;
  if ((m = p.match(/^\/git\/blobs\/([0-9a-f]+)$/))) {
    for (const b of repo.files.values()) if (gitSha(b) === m[1]) return send(200, b, 'application/octet-stream');
    return send(404, { message: 'Not Found' });
  }
  if ((m = p.match(/^\/contents\/(.+)$/))) {
    const fp = decodeURIComponent(m[1]);
    const cur = repo.files.get(fp);
    if (req.method() === 'GET') return cur ? send(200, { path: fp, sha: gitSha(cur) }) : send(404, { message: 'Not Found' });
    if (req.method() === 'PUT') {
      const body = JSON.parse(req.postData());
      if (cur && !body.sha) return send(422, { message: '"sha" wasn\'t supplied.' });
      if (cur && body.sha !== gitSha(cur)) return send(409, { message: 'conflict' });
      if (repo.slowPut) await new Promise((r) => setTimeout(r, repo.slowPut));
      const buf = Buffer.from(body.content, 'base64');
      repo.files.set(fp, buf); repo.puts.push(fp);
      return send(cur ? 200 : 201, { content: { path: fp, sha: gitSha(buf) } });
    }
  }
  return send(404, { message: 'Not Found' });
}

// вымышленные данные: Кракен-образец, вчерашний разбор с пометками и 3 фото
async function fixture(browser) {
  if (DATA) {
    const files = {};
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => {
      if (e.name.startsWith('.')) return;
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f); else files[path.relative(DATA, f)] = fs.readFileSync(f);
    });
    walk(path.resolve(DATA));
    return files;
  }
  const page = await browser.newPage();
  const jpgs = await page.evaluate(() => [0, 1, 2].map((k) => {
    const c = document.createElement('canvas'); c.width = 900; c.height = 1200; const g = c.getContext('2d');
    g.fillStyle = ['#e9e4da', '#dfe7e1', '#ece6dc'][k]; g.fillRect(0, 0, 900, 1200);
    g.fillStyle = '#c9a46d'; g.fillRect(260, 760, 380, 330);
    g.fillStyle = '#3c8d50';
    for (let i = -3; i <= 3; i++) { g.beginPath(); g.moveTo(450 - 30, 780); g.lineTo(450 + i * 90 + k * 10, 300 + Math.abs(i) * 90); g.lineTo(450 + 30, 780); g.fill(); }
    return c.toDataURL('image/jpeg', 0.8).split(',')[1];
  }));
  await page.close();
  const y = balDate(-1);
  const ph = (i) => `photos/${y}/1000${i}0-ab${i}c.jpg`;
  return {
    'plant.json': { name: 'Кракен', species: 'Алоэ вера', latin: 'Aloe vera', since: balDate(-1), now: [{ k: 'Горшок', v: 'Пакет из питомника', tone: 'warn' }, { k: 'Листья', v: 'Плотные и упругие', tone: 'ok' }],
      care: [{ icon: 'sun', title: 'Свет', text: 'Яркий свет.', why: 'Иначе листья ложатся.' }, { icon: 'drop', title: 'Полив', text: 'Когда земля сухая.', why: 'Корни гниют от лишней воды.' }],
      events: [{ date: balDate(-1), kind: 'start', text: 'Первый день.' }], lastWater: null, lastRepot: null },
    'gallery.json': { before: ph(0), after: null, picks: [{ path: ph(0), date: y, why: 'Первый день' }, { path: ph(1), date: y, why: 'Сверху' }] },
    [`days/${y}.json`]: { date: y, day: 1, status: 'watch', statusText: 'Здоров, но условия надо поменять', summary: 'Листья плотные. Пересадить и дать больше света.',
      observations: [{ text: 'Листья плотные.', tone: 'ok' }, { text: 'Пакет из питомника.', tone: 'warn' }],
      tasks: [{ id: 'photo-scar', kind: 'photo', title: 'Сфоткать лист со шрамом', how: 'Сверху и снизу.', why: 'Чтобы исключить вредителей.' },
        { id: 'fan', kind: 'other', title: 'Отодвинуть вентилятор', how: '15–20 см.', why: 'Лист трётся.' },
        { id: 'shopping', kind: 'buy', title: 'Купить грунт и горшок', how: '1) Грунт\n2) Пемза\n3) Горшок', why: 'Пересадка.' }],
      rules: 'Сегодня не поливать.', best: ph(0), nextPhotos: 'Общий вид и лист крупно.',
      marks: { [ph(0)]: [{ type: 'ellipse', cx: 0.5, cy: 0.5, rx: 0.15, ry: 0.1, tone: 'warn', text: 'Листья ложатся.' }, { type: 'arrow', x1: 0.4, y1: 0.3, x2: 0.8, y2: 0.25, tone: 'info', text: 'Ближе к окну.' }, { type: 'box', x: 0.3, y: 0.65, w: 0.4, h: 0.25, tone: 'bad', text: 'Пакет.' }] } },
    [ph(0)]: Buffer.from(jpgs[0], 'base64'), [ph(1)]: Buffer.from(jpgs[1], 'base64'), [ph(2)]: Buffer.from(jpgs[2], 'base64')
  };
}

// ---------- поддельный сервер уведомлений (push/worker.js) ----------
const PUSH = 'https://kraken-push.maksimmartynov2000.workers.dev';
async function pushRoute(pushLog, route) {
  const req = route.request();
  const pcors = Object.assign({}, CORS, { 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' });
  if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: pcors });
  const u = new URL(req.url());
  const body = req.postData() ? JSON.parse(req.postData()) : null;
  pushLog.push({ path: u.pathname, body });
  const send = (status, b) => route.fulfill({ status, headers: Object.assign({ 'Content-Type': 'application/json' }, pcors), body: JSON.stringify(b) });
  if (u.pathname === '/api/key') return send(200, { publicKey: 'BBI4YsIZgcs3OVV9GzqP3eNus-X3VgydGkZTd_7gbSC25ySyEUjhmDqyQUsA11cqxSzjG7pN78y7RVtK8LMqZ7s' });
  if (body && body.token !== TOKEN) return send(401, { error: 'token' });
  if (u.pathname === '/api/test' && !pushLog.some((x) => x.path === '/api/subscribe')) return send(404, { error: 'device' });
  return send(200, { ok: true });
}
// подписка и цифра на иконке в Chromium без настоящей службы уведомлений — заглушки
const PUSH_STUB = () => {
  window.__badgeLog = [];
  // headless Chromium всегда отвечает «запрещено» — разрешение подменяем: сначала «не спрашивали», после вопроса — «разрешено»
  let perm = 'default';
  window.Notification = function () {};
  Object.defineProperty(window.Notification, 'permission', { get: () => perm });
  window.Notification.requestPermission = () => { perm = 'granted'; window.__asked = true; return Promise.resolve(perm); };
  navigator.setAppBadge = (n) => { window.__badgeLog.push(n); return Promise.resolve(); };
  navigator.clearAppBadge = () => { window.__badgeLog.push(0); return Promise.resolve(); };
  if (window.PushManager) {
    let sub = null;
    const mk = () => ({ endpoint: 'https://web.push.apple.com/QTEST', toJSON: () => ({ endpoint: 'https://web.push.apple.com/QTEST', keys: { p256dh: 'BPk', auth: 'au' } }), unsubscribe: () => { sub = null; window.__unsub = true; return Promise.resolve(true); } });
    PushManager.prototype.getSubscription = function () { return Promise.resolve(sub); };
    PushManager.prototype.subscribe = function (o) { window.__subOpts = { uvo: o.userVisibleOnly, keyLen: o.applicationServerKey.length }; sub = mk(); return Promise.resolve(sub); };
  }
};

async function newPage(browser, repo, opts) {
  const { pushLog, splash, hold, ...rest } = opts || {};
  const ctx = await browser.newContext(Object.assign({ deviceScaleFactor: 1, hasTouch: true, serviceWorkers: 'block' }, rest));
  // заставку проверяет свой блок; в остальных она не нужна
  if (!splash) await ctx.addInitScript(() => { window.__noSplash = true; });
  // hold: приложение «ещё грузится», пока проверка сама не вызовет window.__release()
  if (hold) await ctx.addInitScript(() => { let f = null; Object.defineProperty(window, '__splashReady', { configurable: true, get: () => () => {}, set: (v) => { f = v; } }); window.__release = () => f && f(); });
  await ctx.route('https://api.github.com/**', (r) => ghRoute(repo, r));
  if (pushLog) { await ctx.route(PUSH + '/**', (r) => pushRoute(pushLog, r)); await ctx.addInitScript(PUSH_STUB); }
  const page = await ctx.newPage();
  page.errs = [];
  page.on('pageerror', (e) => page.errs.push(String(e)));
  return { ctx, page };
}
const until = async (fn, what, ms) => { const t0 = Date.now(); while (Date.now() - t0 < (ms || 10000)) { try { if (fn()) return true; } catch (e) { /* ещё нет */ } await new Promise((r) => setTimeout(r, 100)); } return false; };
const idle = (page) => page.waitForFunction(() => window.__k.S.queue.length === 0 && !window.__k.flushing, null, { timeout: 10000 });
const login = async (page, url) => {
  await page.goto(url);
  await page.fill('#tok', TOKEN);
  await page.click('[data-act="login"]');
  await page.waitForSelector('.task', { timeout: 8000 });
  await page.waitForTimeout(300);
};
async function layoutCheck(page, name, w) {
  const r = await page.evaluate(() => {
    const vis = (el) => el.offsetParent !== null || getComputedStyle(el).position === 'fixed';
    const small = [...document.querySelectorAll('main *, .tabbar *')].filter((el) => vis(el) && [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()) && parseFloat(getComputedStyle(el).fontSize) < 12).map((el) => el.textContent.trim().slice(0, 20));
    const tiny = [...document.querySelectorAll('main button, .tabbar button')].filter((b) => { const r = b.getBoundingClientRect(); return vis(b) && r.width > 0 && (r.height < 43.5 || r.width < 43.5) && !b.classList.contains('tile'); }).map((b) => b.textContent.trim().slice(0, 20) || b.className);
    return { sw: document.documentElement.scrollWidth, small, tiny };
  });
  ok(r.sw <= w, `${name}: нет прокрутки вбок (${r.sw} ≤ ${w})`);
  ok(r.small.length === 0, `${name}: нет текста мельче 12px ${r.small.join(' | ')}`);
  ok(r.tiny.length === 0, `${name}: кнопки не меньше 44px ${r.tiny.join(' | ')}`);
}

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const browser = await chromium.launch();
  put('2026-01-01·aaaaaaaa');
  const files = await fixture(browser);
  const y = balDate(-1), today = balDate(0);
  const dayFile = DATA ? null : `days/${y}.json`;

  // ---------- вход ----------
  console.log('Вход по ключу:');
  {
    const repo = makeRepo(files);
    const { ctx, page } = await newPage(browser, repo, { viewport: { width: 393, height: 852 } });
    await page.goto(url);
    ok(await page.isVisible('#tok'), 'без ключа — экран входа');
    ok(await page.isHidden('#tabbar'), 'меню скрыто до входа');
    await page.screenshot({ path: path.join(WORK, 'login.png') });
    await page.fill('#tok', 'abc'); await page.click('[data-act="login"]');
    ok(/github_pat_/.test(await page.textContent('#tokerr')), 'не ключ — подсказка');
    await page.fill('#tok', 'github_pat_WRONG_1234567890abcdefXYZ'); await page.click('[data-act="login"]');
    await page.waitForFunction(() => /не подошёл/.test(document.querySelector('#tokerr').textContent));
    ok(true, 'чужой ключ — «не подошёл»');
    await page.fill('#tok', '  ' + TOKEN + ' '); await page.click('[data-act="login"]');
    await page.waitForSelector('.task', { timeout: 8000 });
    ok(true, 'верный ключ (с пробелами по краям) — вход, задания на экране');
    ok(page.errs.length === 0, 'без ошибок JS ' + page.errs.join('; '));
    await ctx.close();
  }

  // ---------- задания, заметка, фото, очередь ----------
  if (!DATA) {
    console.log('Задания и отметки:');
    const repo = makeRepo(files);
    const { ctx, page } = await newPage(browser, repo, { viewport: { width: 393, height: 852 } });
    await login(page, url);
    ok((await page.$$('.task')).length === 3, 'три задания из разбора');
    ok(/Разбор от/.test(await page.textContent('main')), 'разбор вчерашний — подписан «Разбор от …»');
    await page.click('[data-task="fan"] [data-act="expand"]');
    ok(await page.isVisible('[data-task="fan"] .tbody'), '«Как и почему» раскрывается');
    await page.click('[data-task="fan"] [data-act="toggle"]');
    ok(await until(() => repo.json(`checks/${y}.json`).done.fan), 'отметка ушла в checks/ДАТА.json');
    await idle(page);
    await page.fill(`[data-note="${y}"]`, 'Земля сухая, вентилятор отодвинул');
    await page.locator(`[data-note="${y}"]`).blur();
    ok(await until(() => repo.json(`checks/${y}.json`).note === 'Земля сухая, вентилятор отодвинул' && repo.json(`checks/${y}.json`).done.fan), 'заметка ушла, отметка не потерялась');
    await idle(page);
    await page.reload(); await page.waitForSelector('.task');
    ok(await page.$eval('[data-task="fan"]', (e) => e.classList.contains('done')), 'после перезапуска отметка на месте');
    ok(await page.inputValue(`[data-note="${y}"]`) === 'Земля сухая, вентилятор отодвинул', 'после перезапуска заметка на месте');

    console.log('Пометки на фото:');
    await page.locator('.marked .ph').first().scrollIntoViewIfNeeded();
    await page.waitForSelector('.marked svg.mk', { timeout: 8000, state: 'attached' });
    ok(await page.$$eval('.marked svg.mk ellipse', (x) => x.length) === 2 && await page.$$eval('.marked svg.mk rect', (x) => x.length) === 2, 'овал, стрелка и рамка нарисованы');
    ok(await page.$$eval('.marked .legend li', (x) => x.length) === 3, 'под фото — три пояснения с номерами');
    await page.locator('.marked .ph').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(WORK, 'marks.png') });
    await page.click('.marked .ph');
    await page.waitForSelector('#viewer.on .slide svg.mk', { timeout: 8000 });
    ok(await page.evaluate(() => window.__upd.busy()), 'открыт просмотр — приложение «занято»');
    await page.screenshot({ path: path.join(WORK, 'viewer.png') });
    await page.click('#vmarks');
    ok(await page.$eval('#viewer', (v) => v.classList.contains('nomk')), 'пометки можно скрыть');
    await page.click('[data-v="close"]');

    console.log('Фото:');
    const jpg = files[Object.keys(files).find((k) => k.endsWith('.jpg'))];
    fs.writeFileSync(path.join(WORK, 'test.jpg'), jpg);
    await page.setInputFiles('#fgal', [path.join(WORK, 'test.jpg'), path.join(WORK, 'test.jpg')]);
    await page.waitForFunction(() => window.__k.S.queue.length === 0 && !window.__k.flushing && document.querySelectorAll('.grid .tile').length >= 2, null, { timeout: 10000 });
    const sent = repo.puts.filter((p) => p.startsWith('photos/' + today + '/'));
    ok(sent.length === 2, 'два фото ушли в photos/' + today + '/');
    ok(sent.every((p) => /\/\d{6}-[a-z0-9]{4}\.jpg$/.test(p)), 'имена файлов: ЧЧММСС-xxxx.jpg');
    ok(await page.$$eval('.grid .tile .st', (x) => x.length) === 2, 'на плитках — отметка «отправлено»');

    console.log('Без связи:');
    repo.offline = true;
    await page.setInputFiles('#fgal', path.join(WORK, 'test.jpg'));
    await page.waitForFunction(() => window.__k.S.queue.length === 1 && !window.__k.flushing, null, { timeout: 8000 });
    await page.click('[data-task="shopping"] [data-act="toggle"]');
    await page.waitForTimeout(2500);
    await page.waitForFunction(() => !window.__k.flushing, null, { timeout: 8000 });
    ok(await page.evaluate(() => window.__k.S.queue.length) === 2, 'фото и отметка ждут в очереди на устройстве');
    ok(/Нет связи/.test(await page.textContent('#net')), 'видно «Нет связи»');
    await page.screenshot({ path: path.join(WORK, 'offline.png') });
    await page.reload(); await page.waitForSelector('.task');
    ok(await page.evaluate(() => window.__k.S.queue.length) === 2, 'после перезапуска очередь цела');
    ok(await page.$eval('[data-task="shopping"]', (e) => e.classList.contains('done')), 'отметка без связи видна');
    repo.offline = false;
    await page.evaluate(() => window.__k.flush());
    await page.waitForFunction(() => window.__k.S.queue.length === 0 && !window.__k.flushing, null, { timeout: 10000 });
    ok(repo.puts.filter((p) => p.startsWith('photos/' + today + '/')).length === 3, 'связь вернулась — фото отправлено');
    ok(repo.json(`checks/${y}.json`).done.shopping && repo.json(`checks/${y}.json`).done.fan, 'отметка отправлена, прежние не потерялись');

    console.log('Конфликт записи:');
    // Claude (или другое устройство) поменял файл отметок — приложение берёт свежий sha и пишет поверх
    repo.files.set(`checks/${y}.json`, Buffer.from(JSON.stringify({ date: y, done: { fan: 'x', shopping: 'y' }, note: 'старое' })));
    await page.click('[data-task="photo-scar"] [data-act="toggle"]');
    ok(await until(() => repo.json(`checks/${y}.json`).done['photo-scar']), 'файл изменился на сервере — запись всё равно прошла');
    await idle(page);

    console.log('Вкладки:');
    await page.click('[data-tab="diary"]');
    ok((await page.$$('.dcard')).length === 2, 'дневник: два дня (вчера и сегодня)');
    await page.click(`.dcard[data-day="${y}"]`);
    ok(await page.isVisible('[data-act="back"]') && (await page.$$('.task')).length === 3, 'день открывается: задания и фото');
    await page.click('[data-act="back"]');
    await page.click('[data-tab="gallery"]');
    await page.waitForSelector('.ba .tile img.on', { timeout: 8000 });
    ok((await page.$$('.ba figure')).length === 2, 'коллаж: было / сейчас');
    ok((await page.$$('.mosaic .tile')).length === 2, 'коллаж: лучшие кадры');
    await page.click('[data-tab="plant"]');
    ok(/Свет/.test(await page.textContent('main')) && await page.isVisible('.hero svg'), 'Кракен: паспорт, уход, рисунок');
    await page.click('[data-theme-set="dark"]');
    ok(await page.evaluate(() => document.documentElement.dataset.theme === 'dark'), 'тема переключается');
    ok(page.errs.length === 0, 'без ошибок JS ' + page.errs.join('; '));
    await ctx.close();
  }

  // ---------- заставка ----------
  if (!DATA) {
    console.log('Заставка:');
    const splashState = (page) => page.evaluate(() => { const e = document.getElementById('splash'); return e ? (e.classList.contains('out') ? 'out' : e.classList.contains('tap') ? 'tap' : 'on') : 'gone'; });
    for (const scheme of ['light', 'dark']) {
      const repo = makeRepo(files);
      const { ctx, page } = await newPage(browser, repo, { viewport: { width: 393, height: 852 }, colorScheme: scheme, splash: true });
      await login(page, url);              // ключ сохранён — дальше обычный запуск
      const t0 = Date.now();
      await page.reload();
      ok(await splashState(page) === 'on', `${scheme}: при запуске — заставка`);
      const cover = await page.$eval('#splash', (e) => { const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, h: innerHeight, bg: getComputedStyle(e).backgroundImage }; });
      ok(cover.top <= 0 && cover.bottom >= cover.h && /gradient/.test(cover.bg), `${scheme}: фон заставки до низа экрана`);
      for (const ms of [400, 1300, 2300, 3300, 4600, 5600]) {
        const wait = ms - (Date.now() - t0); if (wait > 0) await page.waitForTimeout(wait);
        if (ms === 2300) ok(await splashState(page) === 'on', `${scheme}: до 3-й секунды «Коснитесь» нет`);
        if (ms === 3300) ok(await splashState(page) === 'tap', `${scheme}: после 3-й секунды — «Коснитесь, чтобы начать»`);
        await page.screenshot({ path: path.join(WORK, `splash-${scheme}-${String(ms).padStart(4, '0')}.png`) });
      }
      await page.waitForTimeout(Math.max(0, 6500 - (Date.now() - t0)));
      ok(['out', 'gone'].includes(await splashState(page)), `${scheme}: через 6 секунд заставка ушла сама`);
      await page.waitForTimeout(500);
      ok(await splashState(page) === 'gone' && (await page.$$('.task')).length === 3, `${scheme}: дальше — приложение, задания на месте`);
      ok(page.errs.length === 0, `${scheme}: без ошибок JS ` + page.errs.join('; '));
      await ctx.close();
    }
    {
      const repo = makeRepo(files);
      const { ctx, page } = await newPage(browser, repo, { viewport: { width: 393, height: 852 }, splash: true });
      await login(page, url);
      await page.reload();
      await page.waitForTimeout(3400);
      await page.click('#splash');
      await page.waitForTimeout(450);
      ok(await splashState(page) === 'gone', 'касание после 3-й секунды — сразу приложение');
      await page.reload();
      await page.waitForTimeout(1200);
      await page.click('#splash').catch(() => {});
      ok(await splashState(page) === 'on', 'касание до 3-й секунды заставку не закрывает');
      await page.goto(url + '?v=x');
      ok(await splashState(page) === 'gone', 'после самообновления (?v=) заставки нет');
      ok(page.errs.length === 0, 'без ошибок JS ' + page.errs.join('; '));
      await ctx.close();
    }
    {
      const repo = makeRepo(files);
      const { ctx, page } = await newPage(browser, repo, { viewport: { width: 393, height: 852 }, splash: true, hold: true });
      await page.goto(url);
      await page.waitForTimeout(7000);
      ok(await splashState(page) === 'on', 'загрузка не закончилась — заставка держится и после 6 секунд, без «Коснитесь»');
      await page.evaluate(() => window.__release());
      await page.waitForTimeout(300);
      ok(['out', 'gone'].includes(await splashState(page)), 'загрузилось после 6 секунд — заставка уходит сразу');
      await ctx.close();
    }
    {
      const repo = makeRepo(files);
      const { ctx, page } = await newPage(browser, repo, { viewport: { width: 393, height: 852 }, splash: true, reducedMotion: 'reduce' });
      await page.goto(url);
      await page.waitForTimeout(150);
      const fin = await page.evaluate(() => [...document.querySelectorAll('#splash .lf, #splash .pot, #splash .soil')].every((e) => getComputedStyle(e).opacity === '1' && getComputedStyle(e).transform === 'none'));
      ok(fin, '«Уменьшение движения» — сразу последний кадр');
      await page.screenshot({ path: path.join(WORK, 'splash-reduced.png') });
      await ctx.close();
    }
    for (const [name, w, h] of [['ipadpro11', 834, 1194], ['ipadpro11-land', 1194, 834], ['iphone-land', 852, 393]]) {
      const repo = makeRepo(files);
      const { ctx, page } = await newPage(browser, repo, { viewport: { width: w, height: h }, splash: true, reducedMotion: 'reduce' });
      await page.goto(url);
      await page.waitForTimeout(3300);
      const fit = await page.$eval('#splash', (e) => [...e.children].every((c) => { const r = c.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth; }));
      ok(fit, `${name}: заставка целиком на экране`);
      await page.screenshot({ path: path.join(WORK, `splash-${name}.png`) });
      await ctx.close();
    }
  }

  // ---------- уведомления, цифра на иконке, без интернета ----------
  if (!DATA) {
    console.log('Уведомления:');
    const repo = makeRepo(files);
    const pushLog = [];
    const { ctx, page } = await newPage(browser, repo, { viewport: { width: 393, height: 852 }, serviceWorkers: 'allow', permissions: ['notifications'], pushLog });
    await login(page, url);
    ok(await page.isVisible('main [data-act="push-on"]'), 'на «Сегодня» — карточка «Включить уведомления»');
    await layoutCheck(page, 'iphone15 карточка уведомлений', 393);
    await page.screenshot({ path: path.join(WORK, 'push-card.png') });
    await page.click('main .card [data-act="push-on"]');
    ok(await until(() => pushLog.some((x) => x.path === '/api/subscribe')), 'подписка ушла на сервер');
    const sub = (pushLog.find((x) => x.path === '/api/subscribe') || {}).body || {};
    ok(sub.token === TOKEN && /^d[a-z0-9]+$/.test(sub.device) && sub.sub && sub.sub.endpoint === 'https://web.push.apple.com/QTEST', 'в подписке — ключ, номер устройства и адрес');
    ok(await page.evaluate(() => window.__asked === true), 'разрешение спрошено по нажатию');
    ok(await page.evaluate(() => window.__subOpts && window.__subOpts.uvo === true && window.__subOpts.keyLen === 65), 'ключ сервера передан в подписку (65 байт)');
    await page.waitForFunction(() => window.__k.pushState() === 'on', null, { timeout: 5000 }).catch(() => {});
    ok(await page.evaluate(() => window.__k.pushState()) === 'on', 'уведомления включены');
    await page.waitForTimeout(300);
    ok(!(await page.isVisible('main [data-act="push-on"]')), 'карточка «Включить» исчезла');
    ok(await page.evaluate(() => window.__badge) === 3, 'на иконке — 3 (заданий не отмечено)');
    await page.click('[data-task="fan"] [data-act="toggle"]');
    await page.waitForTimeout(300);
    ok(await page.evaluate(() => window.__badge === 2 && window.__badgeLog[window.__badgeLog.length - 1] === 2), 'отметил задание — на иконке 2');
    await page.click('[data-tab="plant"]');
    ok(/Уведомления\s*включены/.test(await page.textContent('main')), 'в «Кракене» — «Уведомления: включены»');
    await page.click('[data-act="push-test"]');
    ok(await until(() => pushLog.some((x) => x.path === '/api/test' && x.body.device === sub.device)), '«Прислать проверочное» — запрос на сервер');
    await page.screenshot({ path: path.join(WORK, 'push-on.png'), fullPage: true });
    await page.click('[data-act="push-off"]');
    ok(await until(() => pushLog.some((x) => x.path === '/api/unsubscribe')), '«Выключить» — сервер забыл устройство');
    await page.waitForFunction(() => window.__k.pushState() === 'off', null, { timeout: 5000 }).catch(() => {});
    ok(await page.evaluate(() => window.__unsub === true && window.__k.pushState() === 'off'), 'подписка на устройстве снята');
    ok(await page.evaluate(() => window.__badgeLog[window.__badgeLog.length - 1] === 0), 'цифра на иконке убрана');
    await page.click('[data-tab="today"]');
    await page.click('main [data-act="push-hide"]');
    await page.waitForTimeout(200);
    ok(!(await page.isVisible('main [data-act="push-on"]')), '«Не сейчас» — карточка скрыта');

    console.log('Без интернета:');
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.reload();
    await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 8000 }).catch(() => {});
    ok(await page.evaluate(() => !!navigator.serviceWorker.controller), 'служебный файл (sw.js) работает');
    await ctx.setOffline(true);
    repo.offline = true;
    await page.reload().catch(() => {});
    await page.waitForSelector('.task', { timeout: 8000 }).catch(() => {});
    ok((await page.$$('.task')).length === 3, 'без интернета приложение открывается, задания на месте');
    ok(await page.isVisible('#tabbar'), 'меню на месте');
    await ctx.setOffline(false);
    ok(page.errs.length === 0, 'без ошибок JS ' + page.errs.join('; '));
    await ctx.close();
  }

  // ---------- вид ----------
  console.log('Вид:');
  const sizes = [['iphone15', 393, 852], ['ipadpro11', 834, 1194], ['ipadpro11-land', 1194, 834]];
  if (QUICK) sizes.pop();
  for (const [name, w, h] of sizes) {
    for (const scheme of ['light', 'dark']) {
      const repo = makeRepo(files);
      const { ctx, page } = await newPage(browser, repo, { viewport: { width: w, height: h }, colorScheme: scheme });
      await login(page, url);
      for (const t of ['today', 'diary', 'gallery', 'plant']) {
        await page.click(`[data-tab="${t}"]`);
        await page.waitForTimeout(t === 'today' ? 200 : 400);
        // прокрутить вниз, чтобы подгрузились все фото (они грузятся по мере прокрутки), и вернуться наверх
        for (let yy = 0; yy < await page.evaluate(() => document.body.scrollHeight); yy += h / 2) { await page.evaluate((v) => window.scrollTo(0, v), yy); await page.waitForTimeout(60); }
        await page.waitForFunction(() => [...document.querySelectorAll('main [data-img] img')].every((i) => i.classList.contains('on')), null, { timeout: 15000 }).catch(() => {});
        ok(await page.evaluate(() => [...document.querySelectorAll('main [data-img] img')].every((i) => i.classList.contains('on'))), `${name} ${scheme} ${t}: все фото загрузились`);
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.waitForTimeout(200);
        await layoutCheck(page, `${name} ${scheme} ${t}`, w);
        await page.screenshot({ path: path.join(WORK, `${name}-${scheme}-${t}.png`), fullPage: true });
      }
      ok(page.errs.length === 0, `${name} ${scheme}: без ошибок JS ${page.errs.join('; ')}`);
      await ctx.close();
    }
  }

  // ---------- самообновление ----------
  console.log('Самообновление:');
  {
    const repo = makeRepo(files);
    const { ctx, page } = await newPage(browser, repo, { viewport: { width: 393, height: 852 } });
    put('2026-01-01·aaaaaaaa');
    await login(page, url);
    await page.waitForTimeout(2000);
    ok(await page.evaluate(() => window.__upd.on && window.__upd.found === null), 'та же сборка — ничего не происходит');
    put('2026-01-02·bbbbbbbb');
    await page.evaluate(() => window.__upd.check());
    await page.waitForFunction(() => window.__upd && window.__upd.build === '2026-01-02·bbbbbbbb', null, { timeout: 5000 }).catch(() => {});
    ok(await page.evaluate(() => window.__upd.build) === '2026-01-02·bbbbbbbb', 'новая сборка, человек свободен — обновилось само');
    ok(!/[?&]v=/.test(page.url()), 'адрес после обновления чистый');
    if (dayFile) {
      await page.waitForSelector(`[data-note="${y}"]`);
      await page.focus(`[data-note="${y}"]`);
      await page.keyboard.type('пишу');
      put('2026-01-03·cccccccc');
      await page.evaluate(() => window.__upd.check());
      await page.waitForTimeout(500);
      ok(await page.evaluate(() => window.__upd.build) === '2026-01-02·bbbbbbbb', 'человек печатает заметку — не перезагрузилось');
      ok(await page.isVisible('#updbar'), 'показана плашка «Обновить»');
      await page.waitForTimeout(600);
      await page.click('#updbar [data-upd="go"]');
      await page.waitForFunction(() => window.__upd && window.__upd.build === '2026-01-03·cccccccc', null, { timeout: 5000 }).catch(() => {});
      ok(await page.evaluate(() => window.__upd.build) === '2026-01-03·cccccccc', 'кнопка «Обновить» — обновилось');
      await page.waitForSelector(`[data-note="${y}"]`);
      ok(await page.inputValue(`[data-note="${y}"]`) === 'пишу', 'заметка сохранилась');
    }
    await ctx.close();
  }

  await browser.close();
  server.close();
  console.log(fails ? `\nНе прошло: ${fails}` : '\nВсё прошло. Скриншоты — в .work/');
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
