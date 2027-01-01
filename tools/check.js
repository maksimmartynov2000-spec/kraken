// Проверка «Kraken»: вид на iPhone 15 и iPad Pro 11 (обе ориентации), светлая и тёмная тема,
// вход по ключу, задания и отметки, фото (отправка и очередь без связи), пометки, вкладки, обновление в фоне, старые сохранения (tools/saves.json),
// погода и геопозиция, окно с Кракеном. GitHub, Open-Meteo и сервер уведомлений подменяются: отвечает сама проверка.
// Запуск: node tools/check.js            — всё (части идут одновременно)
//         node tools/check.js quick      — только iPhone 15 и iPad Pro 11 стоя
//         node tools/check.js part=splash — одна часть: app (работа приложения), view (вид), wx (погода и окно), splash (заставка),
//                                  upd (номер версии, обновление в фоне, переход с версии 11, старые сохранения),
//                                  fix (отметки с двух устройств, обрывы связи, очередь, длинный архив, переход с версии 12)
//         node tools/check.js part=fix --app=../папка — проверить другую копию приложения, например прежнюю версию: новые проверки на ней должны падать
//         node tools/check.js --data=../kraken-data  — вместо вымышленных данных взять папку (только для своих скриншотов)
// Скриншоты — в .work/ (в git не попадают).
const { chromium } = require('playwright');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const leaves = require('./leaves.js');

const WORK = path.join(__dirname, '..', '.work');
const ROOT = path.resolve((process.argv.find((a) => a.startsWith('--app=')) || '').slice(6) || path.join(__dirname, '..'));
fs.mkdirSync(WORK, { recursive: true });
const QUICK = process.argv.includes('quick');
const DATA = (process.argv.find((a) => a.startsWith('--data=')) || '').slice(7);
const PART = (process.argv.find((a) => a.startsWith('part=')) || '').slice(5);
const part = (p) => !PART || PART === p;
if (!PART && !DATA) { // части — отдельными процессами: так быстрее, вывод — по порядку
  const { spawn } = require('child_process');
  Promise.all(['app', 'view', 'wx', 'splash', 'upd', 'fix'].map((x) => new Promise((done) => {
    let out = ''; const c = spawn(process.execPath, [__filename, 'part=' + x, ...process.argv.slice(2)], { stdio: ['ignore', 'pipe', 'pipe'] });
    c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { out += d; }); c.on('close', (code) => done({ out, code }));
  }))).then((r) => { r.forEach((x) => process.stdout.write(x.out)); const bad = r.filter((x) => x.code).length; console.log(bad ? '\nИТОГ: есть ошибки' : '\nИТОГ: всё прошло. Скриншоты — в .work/'); process.exit(bad ? 1 : 0); });
  return;
}

const SITE = path.join(WORK, 'site' + (PART && '-' + PART));
fs.mkdirSync(SITE, { recursive: true });
const SRC = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const SW = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
const RX_META = /(<meta name="app-build" content=")([^"]*)/, RX_BUILD = /^(const BUILD = ')([^']*)/m;
const FILES = [...SW.match(/^const FILES = \[(.*?)\];$/m)[1].matchAll(/'(.+?)'/g)].map((m) => m[1]).filter((f) => f !== './');
const put = (build) => {   // выложить версию: одна метка в index.html и sw.js
  fs.writeFileSync(path.join(SITE, 'index.html'), SRC.replace(RX_META, (_, a) => a + build));
  fs.writeFileSync(path.join(SITE, 'sw.js'), SW.replace(RX_BUILD, (_, a) => a + build));
  for (const f of FILES) fs.copyFileSync(path.join(ROOT, f), path.join(SITE, f));
};
const TYPES = { '.js': 'text/javascript; charset=utf-8', '.html': 'text/html; charset=utf-8', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const server = http.createServer((req, res) => {
  const p = path.join(SITE, decodeURIComponent(req.url.split('?')[0]).replace(/\/$/, '/index.html'));
  if (!p.startsWith(SITE) || !fs.existsSync(p)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(p)] || 'application/octet-stream', 'Cache-Control': 'max-age=600' });   // как GitHub Pages: браузеру разрешено держать файл 10 минут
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
    for (const b of [...repo.files.values(), ...(repo.past || [])]) if (gitSha(b) === m[1]) return send(200, b, 'application/octet-stream');
    return send(404, { message: 'Not Found' });
  }
  if ((m = p.match(/^\/contents\/(.+)$/))) {
    const fp = decodeURIComponent(m[1]);
    const cur = repo.files.get(fp);
    if (req.method() === 'GET' && repo.afterGet) { if (cur) (repo.past = repo.past || []).push(cur); repo.afterGet(fp); }   // «кто-то записал файл сразу после чтения»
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

// ---------- поддельный Open-Meteo: формат ответа как у настоящего (время — в секундах UTC) ----------
const wxAnswer = (code) => {
  const H = 3600, now = Math.floor(Date.now() / 1000), d0 = Math.floor((now + 8 * H) / 86400) * 86400 - 8 * H - 7 * 86400;
  const hours = [...Array(240)].map((_, i) => d0 + i * H), days = [...Array(10)].map((_, i) => d0 + i * 86400);
  return { latitude: -8.625, longitude: 115.25, utc_offset_seconds: 28800, timezone: 'Asia/Makassar', elevation: 12,
    current: { time: now - now % 900, interval: 900, temperature_2m: 26.44, relative_humidity_2m: 88, precipitation: 0.7, weather_code: code },
    hourly: { time: hours, temperature_2m: hours.map((_, i) => 25 + (i % 24) / 4), relative_humidity_2m: hours.map(() => 80), precipitation: hours.map((t) => (t <= now && t > now - 24 * H ? 0.5 : 0)), weather_code: hours.map((t) => (Math.abs(t - now) < 1.5 * H ? code : 3)) },
    daily: { time: days, weather_code: days.map(() => 80), temperature_2m_max: days.map((_, i) => 30 + i / 10), temperature_2m_min: days.map(() => 24), precipitation_sum: days.map(() => 6.2), sunshine_duration: days.map(() => 21600), sunrise: days.map((t) => t + 6 * H), sunset: days.map((t) => t + 18.5 * H) } };
};
// место в проверках — просто центр Денпасара, не адрес владельца
const WXCTX = (code) => ({ wx: { code, log: [] }, geolocation: { latitude: -8.67131, longitude: 115.21262 }, permissions: ['geolocation'] });

async function newPage(browser, repo, opts) {
  const { pushLog, splash, hold, wx, scene, ...rest } = opts || {};
  const ctx = await browser.newContext(Object.assign({ deviceScaleFactor: 1, hasTouch: true, serviceWorkers: 'block' }, rest));
  // заставку проверяет свой блок; в остальных она не нужна
  if (!splash) await ctx.addInitScript(() => { window.__noSplash = true; });
  // hold: приложение «ещё грузится», пока проверка сама не вызовет window.__release()
  if (hold) await ctx.addInitScript(() => { let f = null; Object.defineProperty(window, '__splashReady', { configurable: true, get: () => () => {}, set: (v) => { f = v; } }); window.__release = () => f && f(); });
  // окно на «Сегодня» рисует та же сцена — процессором это небыстро, поэтому только там, где его проверяем
  if (!scene) await ctx.addInitScript(() => { window.__noScene = true; });
  await ctx.route('https://api.open-meteo.com/**', async (r) => { if (!wx || wx.off) return r.abort('internetdisconnected'); wx.log.push(new URL(r.request().url())); if (wx.slow) await new Promise((x) => setTimeout(x, wx.slow)); return r.fulfill({ status: 200, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(wxAnswer(wx.code)) }); });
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
  const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] }); // видеочипа здесь нет — заставку рисует процессор
  put('2026-01-01·aaaaaaaa');
  const files = await fixture(browser);
  const y = balDate(-1), today = balDate(0);
  const dayFile = DATA ? null : `days/${y}.json`;

  // ---------- вход ----------
  if (part('app')) {
    console.log('Вход по ключу:');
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
  if (!DATA && part('app')) {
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
    ok(/Свет/.test(await page.textContent('main')) && await page.isVisible('.hero .win'), 'Кракен: паспорт, уход, картина');
    await page.click('[data-theme-set="dark"]');
    ok(await page.evaluate(() => document.documentElement.dataset.theme === 'dark'), 'тема переключается');
    ok(page.errs.length === 0, 'без ошибок JS ' + page.errs.join('; '));
    await ctx.close();
  }

  // ---------- заставка ----------
  if (!DATA && part('splash')) {
    console.log('Заставка:');
    const VP = { width: 393, height: 852 };
    // открыть с заставкой и сохранённым ключом; q — ?light=…&rain=…, nogpu — без рисования (замер расчётов), init — своя подмена до запуска
    const start = async (o) => {
      const repo = makeRepo(files), { q = '?light=day&rain=0', nogpu, init, ...opts } = o || {};
      const P = await newPage(browser, repo, Object.assign({ viewport: VP, splash: true }, opts));
      await P.ctx.addInitScript((t) => { if (!localStorage.getItem('kraken:token')) localStorage.setItem('kraken:token', JSON.stringify(t)); }, TOKEN);
      if (nogpu) await P.ctx.addInitScript(() => { const g = WebGL2RenderingContext.prototype; for (const k of ['drawArrays', 'drawElements', 'drawArraysInstanced']) g[k] = () => {}; });
      if (init) await P.ctx.addInitScript(init);
      await P.page.goto(url + q);
      P.repo = repo; P.born = () => P.page.waitForFunction(() => window.SplashScene && window.SplashScene.born, null, { timeout: 30000, polling: 20 });
      P.at = (ms) => P.page.waitForFunction((v) => window.SplashScene.ms >= v, ms, { timeout: 60000, polling: 20 });
      P.gone = async () => (await P.page.$('#splash:not(.out)')) === null;
      return P;
    };
    const geom = (page) => page.evaluate(() => {
      const r = (q) => { const b = document.querySelector(q).getBoundingClientRect(); return { l: b.left, r: b.right, t: b.top, b: b.bottom }; }, X = window.SplashScene, box = { l: 1e9, r: -1e9, t: 1e9, b: -1e9 };
      const add = (p) => { const [x, y] = X.project(p); box.l = Math.min(box.l, x); box.r = Math.max(box.r, x); box.t = Math.min(box.t, y); box.b = Math.max(box.b, y); };
      for (const l of X.LEAF) for (let i = 0; i < 25; i++) add([l.P[i * 4], l.P[i * 4 + 1], l.P[i * 4 + 2]]);
      for (let a = 0; a < 6.3; a += 0.3) add([11 * Math.cos(a), 0, 11 * Math.sin(a)]);
      const go = document.querySelector('.sp-go'), b = X.S.bar;
      return { W: innerWidth, H: innerHeight, plant: box, name: r('.sp-name'), bar: { l: b[0], t: b[1], r: b[0] + b[2], b: b[1] + b[3] }, go: r('.sp-go'), goPx: parseFloat(getComputedStyle(go).fontSize), goOp: +getComputedStyle(go).opacity, cv: r('.sp-cv'), prog: X.bar };
    });
    const views = [['iphone15', 393, 852, 'morning', 'clear', 'light', 2], ['ipadpro11', 834, 1194, 'sunset', 'partly', 'light', 1], ['ipadpro11-land', 1194, 834, 'night', 'storm', 'dark', 1], ['iphone-land', 852, 393, 'day', 'pour', 'light', 1]];
    const one = async ([name, w, h, light, wx, scheme, dpr]) => {
      const P = await start({ viewport: { width: w, height: h }, colorScheme: scheme, deviceScaleFactor: dpr, q: `?light=${light}&wx=${wx}` }), { page } = P;
      await P.born();
      const shot = async (ms, tag) => { await page.evaluate((v) => window.SplashScene.seek(v), ms); await page.screenshot({ path: path.join(WORK, `splash-${name}-${tag}.png`) }); };
      await page.mouse.click(w / 2, h / 2); await page.waitForTimeout(80);
      ok(!await P.gone() && (await geom(page)).goOp < 0.05, `${name}: до 5-й секунды «Коснитесь» не видно, касание не закрывает`);
      await shot(3000, 'grow');
      await shot(9900, 'end');
      await page.waitForFunction(() => document.querySelector('#splash.can'), null, { timeout: 3000 }).catch(() => {}); await page.waitForTimeout(100);
      const over = await P.gone() ? null : await geom(page);
      if (over) {
        const g = over, side = w > h && h < 500, inside = [g.plant, g.name, g.go, g.bar].every((b) => b.l >= -0.5 && b.r <= g.W + 0.5 && b.t >= 0 && b.b <= g.H);
        ok(inside && g.cv.b >= g.H && g.cv.r >= g.W, `${name}: Кракен и подписи целиком на экране`);
        ok(g.name.b <= g.bar.t + 1 && g.bar.b <= g.go.t + 1 && (side ? g.name.l > g.plant.r : g.name.t > g.plant.b - 2), `${name}: подписи не перекрывают ни Кракена, ни друг друга`);
        ok(g.goPx >= 16, `${name}: подсказка читаемая (${g.goPx.toFixed(0)} px)`);
      } else ok(false, `${name}: заставка закрылась раньше времени`);
      await P.ctx.close();
      if (P.page.errs.length) ok(false, `${name}: ошибки JS ` + P.page.errs.join('; '));
    };
    await Promise.all(views.slice(0, 2).map(one)); if (!QUICK) await Promise.all(views.slice(2).map(one));

    const jobs = [
      async () => { // целиком, как у человека: сама закрывается, под ней — готовое приложение, а пока сцена движется — приложение не трогаем
        const P = await start({ nogpu: true }), { page } = P;
        await page.evaluate(() => { window.__long = []; new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__long.push([e.startTime, e.duration]); }).observe({ type: 'longtask', buffered: true }); });
        await P.born(); const t0 = Date.now();
        await page.evaluate(() => { window.__mut = 0; new MutationObserver((l) => { if (window.__splash) window.__mut += l.length; }).observe(document.querySelector('#main'), { childList: true, subtree: true, characterData: true }); });
        await P.at(1500);
        const before = await page.textContent('#main');
        const d = P.repo.json(dayFile); d.tasks[0].title = 'НОВОЕ ЗАДАНИЕ ПОД ЗАСТАВКОЙ'; P.repo.files.set(dayFile, Buffer.from(JSON.stringify(d)));
        await page.evaluate(() => window.__k.refresh(true));
        await P.at(4700); ok(!await page.$('#splash.can'), 'до 5-й секунды касание не работает');
        await P.at(5400); ok(!!await page.$('#splash.can'), 'с 5-й секунды — «Коснитесь, чтобы начать»');
        await P.at(9500);
        ok(await page.evaluate(() => window.__mut) === 0 && await page.textContent('#main') === before, 'пока сцена движется, приложение под ней не перерисовывается');
        const long = await page.evaluate(() => window.__long.filter((x) => x[0] > window.SplashScene.born).map((x) => Math.round(x[1])));
        ok(long.every((x) => x < 100), 'во время движения ничего не держит экран' + (long.length ? ' (' + long + ' мс)' : ''));
        await page.waitForFunction(() => !document.querySelector('#splash'), null, { timeout: 6000 }).catch(() => {});
        const dt = (Date.now() - t0) / 1000;
        ok(!await page.$('#splash') && dt > 9.8 && dt < 14, `без касания заставка ушла сама через 10 секунд (${dt.toFixed(1)})`);
        ok(/НОВОЕ ЗАДАНИЕ/.test(await page.textContent('#main')) && (await page.$$('.task')).length === 3, 'дальше — приложение, пришедшее за это время уже на экране');
        ok(await page.evaluate(() => [...document.querySelectorAll('meta[name="theme-color"]')].map((m) => m.content).join()) === '#f5ebdc,#17110c', 'полоска с часами — снова в цвет приложения');
        ok(page.errs.length === 0, 'без ошибок JS ' + page.errs.join('; '));
        await P.ctx.close();
      },
      async () => { // движение по кадрам
        const P = await start(); await P.born();
        const m = await P.page.evaluate(() => {
          const X = window.SplashScene, gl = document.querySelector('.sp-cv').getContext('webgl2'); let err = 0;
          for (const t of [0, 1500, 2600, 3400, 5000, 6700, 6800, 7600, 9900]) { X.seek(t); err = err || gl.getError(); }
          for (const k of ['drawArrays', 'drawElements', 'drawArraysInstanced']) gl[k] = () => {};
          const H = [], out = []; let cpu = performance.now(), worst = 0;
          for (let f = 0; f <= 600; f++) { const a = performance.now(); X.seek(f * 1000 / 60); worst = Math.max(worst, performance.now() - a); H.push(X.LEAF.map((l) => [...l.P])); out.push(X.LEAF.map((l) => l.g)); }
          cpu = (performance.now() - cpu) / 601; const k = X.S.k; let jerk = 0, vmax = 0, calm = 0, bend = 0;
          for (let f = 2; f <= 600; f++) X.LEAF.forEach((l, i) => { for (const s of [6, 12, 18, 24]) { const q = s * 4, A = H[f - 2][i], B = H[f - 1][i], C = H[f][i]; if (A[q + 3] <= 0) continue; const v = [0, 1, 2].map((d) => (C[q + d] - B[q + d]) * k), u = [0, 1, 2].map((d) => (B[q + d] - A[q + d]) * k), sp = Math.hypot(...v); vmax = Math.max(vmax, sp); jerk = Math.max(jerk, Math.hypot(v[0] - u[0], v[1] - u[1], v[2] - u[2])); if (f > 540) calm = Math.max(calm, sp); } });
          const tip = (f, i) => H[f][i].slice(96, 99); for (let i = 0; i < X.LEAF.length; i++) { const a = tip(Math.round((X.LEAF[i].t + 1.2) * 60), i), b = tip(600, i); bend = Math.max(bend, Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])); }
          const turn = X.LEAF.map((l, i) => { let max = 0; for (let f = Math.round((l.t + 0.4) * 60); f < (l.t + 1.3) * 60; f++) { const P = H[f][i]; let sum = 0, u = null; for (let s = 1; s < 25; s++) { if (P[s * 4 - 1] <= 0) continue; const v = [0, 1, 2].map((e) => P[s * 4 + e] - P[s * 4 - 4 + e]), n = Math.hypot(...v) || 1, w = v.map((e) => e / n); if (u) sum += Math.acos(Math.min(1, u[0] * w[0] + u[1] * w[1] + u[2] * w[2])); u = w; } max = Math.max(max, sum); } return max / Math.PI * 180; }); // на сколько градусов закручен кончик
          const first = X.LEAF.map((l, i) => out.findIndex((g) => g[i] > 0.1) / 60);
          return { err, cpu, worst, jerk, vmax, calm, bend, turn, first, start: out[90].every((g) => g === 0), end: out[600].every((g) => g > 0.999), n: document.querySelectorAll('#splash canvas').length };
        });
        ok(m.err === 0 && m.n === 1, 'вся картина — на одном холсте, видеочип рисует без ошибок');
        ok(m.start && m.end && m.first.every((t, i) => !i || t > m.first[i - 1]), 'сначала дрожит земля, потом листья вырываются по очереди (' + m.first.map((t) => t.toFixed(1)).join(', ') + ' с)');
        ok(m.bend > 3 && m.vmax > 4 && m.vmax < 14, 'листья гнутся щупальцами и распрямляются в розетку');
        ok(m.turn.every((a) => a > 150) && m.turn.filter((a) => a > 300).length >= 5, 'в начале кончики закручены кольцом (' + m.turn.map((a) => Math.round(a) + '°').join(', ') + ')');
        ok(m.jerk < 5, `движение без рывков (${m.jerk.toFixed(1)} px за кадр)`);
        ok(m.calm < 0.15, `под конец Кракен стоит спокойно (${m.calm.toFixed(2)})`);
        ok(m.cpu < 3, `расчёт кадра — ${m.cpu.toFixed(2)} мс, худший ${m.worst.toFixed(1)}`);
        await P.ctx.close();
      },
      async () => { // листья не проходят друг сквозь друга, сквозь корзинку и землю — при любом свете (к нему они тянутся)
        const all = await Promise.all(['morning', 'day', 'sunset', 'night'].map(async (light) => {
          const P = await start({ nogpu: true, q: '?wx=clear&light=' + light }); await P.born();
          const frames = await P.page.evaluate(() => { const X = window.SplashScene, out = []; for (let t = 1.8; t <= 10; t += t < 6.6 ? 1 / 30 : 0.2) { X.seek(t * 1000); out.push({ t, sk: (X.LEAF[0].P[0] - X.LEAF[0].x) / 0.85, leaves: X.LEAF.map((l) => ({ P: [...l.P], N: [...l.N], g: l.g, d: l.d, w: l.w, L: l.L, x: l.x, z: l.z })) }); } return out; });
          await P.ctx.close(); return { light, n: frames.length, ...leaves(frames) };
        }));
        const bad = (k) => all.filter((r) => r[k].d > 0.02).map((r) => ` — ${r[k].who} (${r.light}, ${r[k].d.toFixed(2)})`).join('');
        ok(all.every((r) => r.n > 150 && r.leaf.d <= 0.02 && r.self.d <= 0.02), 'листья не проходят друг сквозь друга' + bad('leaf') + bad('self'));
        ok(all.every((r) => r.rim.d <= 0.02 && r.soil.d <= 0.02), 'листья не задевают корзинку и не ныряют в землю' + bad('rim') + bad('soil'));
      },
      async () => { // повернули телефон
        const P = await start({ nogpu: true }), { page } = P; await P.born(); await P.at(1200);
        await page.setViewportSize({ width: 852, height: 393 }); await page.waitForFunction(() => window.SplashScene.S.W === 852, null, { timeout: 6000 }).catch(() => {}); await page.waitForTimeout(200);
        const g = await geom(page), s = await page.evaluate(() => ({ ms: window.SplashScene.ms, f: window.SplashScene.failed }));
        ok(!s.f && s.ms > 1300 && s.ms < 5000 && g.name.l > g.W / 2 && g.go.b <= g.H, 'повернули телефон — сцена перестроилась и идёт с того же места');
        await page.waitForFunction(() => document.querySelector('#splash.can'), null, { timeout: 20000 }); await page.mouse.click(200, 200); await page.waitForTimeout(700);
        ok(await page.$('#splash') === null && (await page.$$('.task')).length === 3, 'касание после подсказки сразу открывает приложение');
        await P.ctx.close();
      },
      async () => { // приложение ещё грузится
        const P = await start({ nogpu: true, hold: true }), { page } = P; await P.born(); await P.at(10800);
        const g = await page.evaluate(() => ({ can: !!document.querySelector('#splash.can'), bar: window.SplashScene.bar }));
        ok(!await P.gone() && !g.can && g.bar > 0.88 && g.bar < 0.91, 'загрузка не закончилась — заставка держится, стебель ждёт на девяти десятых');
        await page.evaluate(() => window.__release()); await page.waitForTimeout(400);
        ok(await P.gone(), 'загрузилось — заставка уходит');
        await P.ctx.close();
      },
      async () => { // сбои: приложение открывается всегда
        const P = await start(); await P.born(); await P.page.evaluate(() => document.querySelector('.sp-cv').getContext('webgl2').getExtension('WEBGL_lose_context').loseContext()); await P.page.waitForTimeout(900);
        ok(await P.page.$('#splash') === null && (await P.page.$$('.task')).length === 3, 'телефон отобрал видеопамять — сразу приложение, без чёрного экрана'); await P.ctx.close();
        const A = await start({ init: () => { HTMLCanvasElement.prototype.getContext = () => null; } }); await A.page.waitForTimeout(900);
        ok(await A.page.$('#splash') === null && await A.page.isVisible('#tabbar'), 'нет WebGL — приложение открывается сразу'); await A.ctx.close();
        const B = await start({ init: () => { CanvasRenderingContext2D.prototype.quadraticCurveTo = () => { throw new Error('x'); }; } }); await B.page.waitForTimeout(1500);
        ok(await B.page.$('#splash') === null && await B.page.isVisible('#tabbar'), 'сбой посреди подготовки — тоже сразу приложение'); await B.ctx.close();
        for (const q of ['?app-v=2026-01-01%C2%B7aaaaaaaa', '?v=2026-01-01%C2%B7aaaaaaaa']) { const V = await start({ q }); ok(await V.page.$('#splash') === null, 'после обновления заставки нет (' + q.slice(0, 8) + ')'); await V.ctx.close(); }
      },
      async () => { // «уменьшение движения», свет по времени на Бали
        const P = await start({ reducedMotion: 'reduce' }), { page } = P; await P.born(); await page.waitForTimeout(200);
        const r = await page.evaluate(() => ({ g: window.SplashScene.LEAF.every((l) => l.g > 0.999), a: document.getAnimations().length, bar: window.SplashScene.bar }));
        ok(r.g && r.a === 0 && r.bar === 1, '«Уменьшение движения» — сразу последний кадр'); await page.screenshot({ path: path.join(WORK, 'splash-reduced.png') }); await P.ctx.close();
        const got = [];
        for (const hh of [7, 12, 17.5, 22]) { const L = await start({ q: '', nogpu: true, init: `{ const t = Date.UTC(2026, 0, 2, 0) + ${hh - 8} * 3600e3, d = Date.now() - t, n = Date.now; Date.now = () => n() - d; }` }); got.push(await L.page.evaluate(() => window.SplashScene.info.light + '/' + window.SplashScene.info.kind)); await L.ctx.close(); }
        ok(got.join() === 'morning/clear,day/clear,sunset/clear,night/clear', 'погода выключена — ясно, свет по времени на Бали: 7:00, 12:00, 17:30, 22:00 (' + got.join(', ') + ')');
      },
    ];
    jobs.push(async () => { // все виды погоды и зарницы
      const bad = [], K = ['clear', 'partly', 'cloudy', 'drizzle', 'rain', 'pour', 'storm'], L = ['day', 'morning', 'sunset', 'night']; let fl = null;
      await Promise.all(K.map(async (k, i) => {
        const P = await start({ q: `?light=${L[i % 4]}&wx=${k}`, viewport: { width: 200, height: 420 } }); await P.born();
        const r = await P.page.evaluate(() => {
          const X = window.SplashScene, gl = document.querySelector('.sp-cv').getContext('webgl2'); let err = 0; for (const t of [0, 2600, 5000, 9900]) { X.seek(t); err = err || gl.getError(); }
          for (const m of ['drawArrays', 'drawElements', 'drawArraysInstanced']) gl[m] = () => {}; const F = []; for (let f = 0; f <= 1200; f++) { X.seek(f * 1000 / 60); F.push(X.flash); }
          return { kind: X.info.kind, rain: X.info.rain, err, F };
        });
        if (r.err || r.kind !== k || r.rain !== i > 2 || (k !== 'storm' && r.F.some((v) => v))) bad.push(k); if (k === 'storm') fl = r.F; await P.ctx.close();
      }));
      ok(!bad.length, 'ясно, облачно, пасмурно, три дождя и гроза рисуются без ошибок ' + bad.join(', '));
      let up = 0, rate = 0; const starts = []; fl.forEach((v, i) => { if (!i) return; rate = Math.max(rate, v - fl[i - 1]); if (v > 0.12 && !up) { up = 1; starts.push(i / 60); } if (v < 0.03) up = 0; });
      ok(Math.max(...fl) < 1.3 && rate < 0.16 && starts.length >= 3 && starts.every((t, i) => !i || t - starts[i - 1] > 2.4), `зарницы мягкие и редкие: ${starts.map((t) => t.toFixed(1)).join(', ')} с, нарастают плавно`);
    });
    await Promise.all(jobs.slice(1, 3).map((f) => f())); await Promise.all(jobs.slice(3, 6).map((f) => f())); await Promise.all(jobs.slice(6).map((f) => f()));
    await jobs[0](); // замер плавности — последним и в одиночку: соседние страницы здесь отнимают процессор
  }

  // ---------- погода и окно с Кракеном ----------
  if (!DATA && part('wx')) {
    console.log('Погода и окно:');
    const VP = { width: 393, height: 852 }, wj = 'weather.json';
    const sky = (page) => page.evaluate(() => ({ t: (document.querySelector('.sky .sn') || {}).textContent || '', row: (document.querySelector('.wxrow') || {}).textContent || '', on: !!document.querySelector('.sky [data-act="wx-on"]'), kind: (document.querySelector('.sky .win') || { dataset: {} }).dataset.kind, light: (document.querySelector('.sky .win') || { dataset: {} }).dataset.light }));
    const preset = (ctx, place) => ctx.addInitScript(([t, p]) => { if (localStorage.getItem('kraken:seen')) return; localStorage.setItem('kraken:seen', '1'); localStorage.setItem('kraken:token', JSON.stringify(t)); if (p) { localStorage.setItem('kraken:place', JSON.stringify(p)); localStorage.setItem('kraken:home', JSON.stringify(p)); } }, [TOKEN, place]);
    const HOME = { lat: -8.65, lon: 115.2, at: Date.now() };
    await Promise.all([
      async () => { // включить по нажатию
        const old = { days: [{ date: '2026-01-01', tmin: 23, tmax: 30, hum: 80, rain: 5, code: 61 }, { date: today, tmax: 11, forecast: true }] };
        const repo = makeRepo({ ...files, [wj]: old }), O = WXCTX(63), { ctx, page } = await newPage(browser, repo, { viewport: VP, ...O });
        const all = []; page.on('request', (r) => all.push(r.url() + ' ' + (r.postData() || '')));
        await login(page, url);
        const a = await sky(page);
        ok(a.on && !a.row && O.wx.log.length === 0, 'пока погоду не включили — кнопка, запросов о погоде нет');
        await layoutCheck(page, 'кнопка погоды', 393);
        await page.click('.sky [data-act="wx-on"]');
        await page.waitForSelector('.wxrow', { timeout: 8000 });
        const b = await sky(page), q = O.wx.log[0].searchParams;
        ok(/26°Дождь/.test(b.t) && /88 %/.test(b.row) && /12 мм/.test(b.row) && /Завтра до 31°Дождик/.test(b.row) && b.kind === 'rain', 'после нажатия: температура, погода, влажность, дождь за сутки, завтра — и дождь за окном');
        ok(q.get('latitude') === '-8.65' && q.get('longitude') === '115.2', 'место уходит округлённым (около 5 км)');
        ok(await page.$eval('.wxsrc a', (e) => e.href) === 'https://open-meteo.com/', 'источник погоды подписан');
        await page.screenshot({ path: path.join(WORK, 'weather.png') });
        ok(await until(() => repo.puts.includes(wj)), 'сводка для разбора ушла в kraken-data/weather.json');
        const w = repo.json(wj), txt = repo.files.get(wj).toString();
        ok(w.days.length === 11 && w.days[0].date === '2026-01-01' && w.days.filter((d) => d.forecast).length === 3 && w.days.find((d) => d.date === today).tmax === 30.7 && w.rain24 === 12 && w.now.hum === 88 && w.days[3].hum === 80, 'в сводке: прошлые дни сохранились, неделя истории, сегодня и два дня вперёд');
        ok(!/8\.6|115\.|lat|lon/.test(txt) && all.filter((x) => /115[.,]2|-8[.,]6/.test(x)).every((x) => x.startsWith('https://api.open-meteo.com/')), 'места нет ни в сводке, ни в других запросах');
        await page.evaluate(() => window.__k.wxFetch(true)); await page.waitForTimeout(500);
        ok(repo.puts.filter((x) => x === wj).length === 1, 'сводка пишется не чаще раза в 3 часа');
        // нет связи с погодой: сначала прогноз на этот час, через двое суток — ясно
        O.wx.off = true;
        const back = async (h) => { await page.evaluate((h) => { const w = JSON.parse(localStorage.getItem('kraken:wx')); w.at -= h * 3600e3; localStorage.setItem('kraken:wx', JSON.stringify(w)); }, h); await page.reload(); await page.waitForSelector('.task'); await page.waitForTimeout(300); return sky(page); };
        const c = await back(3); ok(c.kind === 'rain' && /Дождь/.test(c.t) && !/26°/.test(c.t), 'прогноз не обновился 3 часа — берётся час из него');
        const d = await back(60); ok(d.kind === 'clear' && !d.row && !d.on, 'прогноз старше двух суток — просто ясно, без старых цифр');
        await page.click('[data-tab="plant"]'); ok(/жду прогноз/.test(await page.textContent('main')), 'в настройках — «жду прогноз»');
        await page.click('[data-act="wx-off"]'); await page.waitForTimeout(200);
        ok(await page.evaluate(() => ['place', 'home', 'wx'].every((k) => localStorage.getItem('kraken:' + k) === null)) && await page.isVisible('main [data-act="wx-on"]'), '«Выключить» — место и прогноз стёрты с устройства');
        ok(page.errs.length === 0, 'без ошибок JS ' + page.errs.join('; ')); await ctx.close();
      },
      async () => { // не разрешили
        const { ctx, page } = await newPage(browser, makeRepo(files), { viewport: VP });
        await ctx.addInitScript(() => { navigator.geolocation.getCurrentPosition = (a, b) => setTimeout(() => b({ code: 1 }), 20); });
        await login(page, url); await page.click('.sky [data-act="wx-on"]'); await page.waitForTimeout(400);
        ok(/не разрешил/.test(await page.textContent('#toast')) && !(await sky(page)).on, 'геопозицию не разрешили — подсказка, кнопка на «Сегодня» не мешает');
        await page.click('[data-tab="plant"]'); ok(/Службы геолокации/.test(await page.textContent('main')) && await page.isVisible('main [data-act="wx-on"]'), 'в настройках — как разрешить'); await ctx.close();
      },
      async () => { // уехали далеко: погода — где телефон, но в разбор не идёт
        const repo = makeRepo(files), O = WXCTX(2); O.geolocation = { latitude: 1.35, longitude: 103.82 }; O.wx.slow = 900; // место сменится, пока грузится прогноз для старого
        const { ctx, page } = await newPage(browser, repo, { viewport: VP, ...O }); await preset(ctx, { ...HOME, at: Date.now() - 86400e3 });
        await page.goto(url); await page.waitForFunction(() => (JSON.parse(localStorage.getItem('kraken:place')) || {}).away, null, { timeout: 8000 }).catch(() => {}); await until(() => O.wx.log.length > 1); await page.waitForTimeout(1500);
        ok(await page.evaluate(() => JSON.parse(localStorage.getItem('kraken:place')).away === true) && O.wx.log.some((x) => x.searchParams.get('latitude') === '1.35'), 'переехали с разрешением — место обновилось само');
        const n = repo.puts.filter((x) => x === wj).length; await page.evaluate(() => { localStorage.removeItem('kraken:wxSent'); return window.__k.wxSend(); });
        ok(repo.puts.filter((x) => x === wj).length === n, 'далеко от дома — погода не Кракена, в сводку не пишется'); await ctx.close();
      },
      async () => { // картина в окне: рисуется один раз, хранится, меняется вместе с погодой
        const O = WXCTX(3), { ctx, page } = await newPage(browser, makeRepo(files), { viewport: VP, scene: true, deviceScaleFactor: 2, ...O }); await preset(ctx, HOME);
        await ctx.addInitScript(() => { window.__drawn = 0; let f = null; Object.defineProperty(window, 'KrakenScene', { configurable: true, get: () => f && ((o) => { window.__drawn++; return f(o); }), set: (v) => { f = v; } }); });
        const pic = () => page.waitForFunction(() => document.querySelector('.sky .win img.on'), null, { timeout: 30000 });
        await page.goto(url + '?light=day'); await pic(); await page.waitForTimeout(900);
        const a = await page.evaluate(() => { const i = document.querySelector('.sky .win img'), b = document.querySelector('.sky .win').getBoundingClientRect(); return { n: window.__drawn, w: i.naturalWidth, h: i.naturalHeight, bw: b.width, bh: b.height, imgs: document.querySelectorAll('.sky .win img').length }; });
        ok(a.n === 1 && a.w === Math.round(a.bw * 2) && a.h === Math.round(a.bh * 2) && a.imgs === 1, `окно нарисовано в полной чёткости (${a.w}×${a.h})`);
        await page.click('[data-tab="diary"]'); await page.click('[data-tab="today"]');
        ok(await page.evaluate(() => !!document.querySelector('.sky .win img.on') && window.__drawn === 1), 'вернулись на вкладку — картина на месте, заново не рисуется');
        await page.reload(); await pic(); ok(await page.evaluate(() => window.__drawn) === 0, 'после перезапуска картина — из памяти устройства');
        O.wx.code = 95; await page.evaluate(() => window.__k.wxFetch(true)); await page.waitForFunction(() => window.__drawn === 1 && document.querySelector('.sky .win').dataset.kind === 'storm', null, { timeout: 20000 }).catch(() => {});
        ok((await sky(page)).kind === 'storm' && /Гроза/.test((await sky(page)).t), 'погода сменилась — сменилась и картина'); await page.waitForFunction(() => document.querySelectorAll('.sky .win img').length === 1, null, { timeout: 20000 }).catch(() => {});
        ok(page.errs.length === 0, 'без ошибок JS ' + page.errs.join('; ')); await ctx.close();
        const N = await newPage(browser, makeRepo(files), { viewport: VP, scene: true }); await N.ctx.addInitScript(() => { const g = HTMLCanvasElement.prototype.getContext; HTMLCanvasElement.prototype.getContext = function (t, ...a) { return t === 'webgl2' ? null : g.call(this, t, ...a); }; });
        await login(N.page, url); await N.page.waitForSelector('.sky .win.nofx', { timeout: 8000 }).catch(() => {}); await N.page.screenshot({ path: path.join(WORK, 'win-nofx.png') }); ok(await N.page.$('.sky .win.nofx') !== null && N.page.errs.length === 0, 'нет WebGL — в окне рисунок со значка'); await N.ctx.close();
      },
      async () => { // заставка берёт погоду из сохранённого прогноза, свет — по восходу и закату
        const O = WXCTX(65), { ctx, page } = await newPage(browser, makeRepo(files), { viewport: VP, splash: true, ...O }); await preset(ctx, HOME);
        await page.goto(url + '?splash=0'); await page.waitForFunction(() => localStorage.getItem('kraken:wx'), null, { timeout: 8000 });
        await page.goto(url); ok(await page.evaluate(() => window.SplashScene.info.kind) === 'pour', 'заставка при следующем открытии — с настоящим ливнем');
        const L = await page.evaluate(() => { const d = Date.UTC(2026, 11, 21, 16), H = 3600e3, w = { at: d, sun: [[d + 6 * H, d + 18.5 * H]] }; return [5.2, 5.8, 9.5, 11, 16.6, 18.7, 19].map((h) => KrakenSky.light(d + h * H, w)).join(); });
        ok(L === 'night,morning,morning,day,sunset,sunset,night', 'свет — по настоящему восходу и закату'); await ctx.close();
      },
    ].map((f) => f()));
  }

  // ---------- уведомления, цифра на иконке, без интернета ----------
  if (!DATA && part('app')) {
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
    const need = FILES, touch = await page.$eval('link[rel="apple-touch-icon"]', (l) => l.getAttribute('href'));
    const px = (f) => { const b = fs.readFileSync(path.join(ROOT, f)); return b.readUInt32BE(16) + '×' + b.readUInt32BE(20); };
    ok(need.every((f) => fs.existsSync(path.join(ROOT, f))) && need.includes(touch) && px(touch) === '180×180' && px('icon-192.png') === '192×192' && px('icon-512.png') === '512×512', 'значки на месте и нужного размера, есть в офлайн-копии');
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
  if (part('view')) console.log('Вид:');
  const sizes = [['iphone15', 393, 852], ['ipadpro11', 834, 1194], ['ipadpro11-land', 1194, 834]];
  if (QUICK) sizes.pop();
  for (const [name, w, h] of part('view') ? sizes : []) {
    for (const scheme of ['light', 'dark']) {
      const repo = makeRepo(files);
      // за окном — разный свет и погода: по одной паре на вид
      const [light, code] = { iphone15: scheme === 'light' ? ['morning', 1] : ['night', 95], ipadpro11: scheme === 'light' ? ['day', 63] : ['sunset', 2], 'ipadpro11-land': scheme === 'light' ? ['sunset', 0] : ['day', 3] }[name];
      const { ctx, page } = await newPage(browser, repo, { viewport: { width: w, height: h }, colorScheme: scheme, scene: true, ...WXCTX(code) });
      await ctx.addInitScript((p) => localStorage.setItem('kraken:place', JSON.stringify(p)), { lat: -8.65, lon: 115.2, at: Date.now() });
      await login(page, url + '?light=' + light);
      ok(await page.waitForSelector('.wxrow', { timeout: 8000 }).then(() => true, () => false), `${name} ${scheme}: погода — сразу после входа`);
      for (const t of ['today', 'diary', 'gallery', 'plant']) {
        await page.click(`[data-tab="${t}"]`);
        await page.waitForTimeout(t === 'today' ? 200 : 400);
        // прокрутить вниз, чтобы подгрузились все фото (они грузятся по мере прокрутки), и вернуться наверх
        for (let yy = 0; yy < await page.evaluate(() => document.body.scrollHeight); yy += h / 2) { await page.evaluate((v) => window.scrollTo(0, v), yy); await page.waitForTimeout(60); }
        await page.waitForFunction(() => [...document.querySelectorAll('main [data-img] img')].every((i) => i.classList.contains('on')), null, { timeout: 15000 }).catch(() => {});
        ok(await page.evaluate(() => [...document.querySelectorAll('main [data-img] img')].every((i) => i.classList.contains('on'))), `${name} ${scheme} ${t}: все фото загрузились`);
        if (t === 'today' || t === 'plant') ok(await page.waitForFunction(() => document.querySelector('[data-win] img.on'), null, { timeout: 30000 }).then(() => true, () => false), `${name} ${scheme} ${t}: окно с Кракеном нарисовано`);
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.waitForTimeout(700);
        await layoutCheck(page, `${name} ${scheme} ${t}`, w);
        await page.screenshot({ path: path.join(WORK, `${name}-${scheme}-${t}.png`), fullPage: true });
      }
      ok(page.errs.length === 0, `${name} ${scheme}: без ошибок JS ${page.errs.join('; ')}`);
      await ctx.close();
    }
  }

  // ---------- обновление в фоне ----------
  if (!DATA && part('upd')) {
    const V = (n) => `2026-01-0${n}·${String(n).repeat(8)}`, size = { viewport: { width: 393, height: 852 }, serviceWorkers: 'allow' };
    const build = (p) => p.evaluate(() => window.__upd.build);
    const till = (p, k, v) => p.waitForFunction(([k, v]) => window.__upd && window.__upd[k] === v, [k, v], { timeout: 8000 }).then(() => true, () => false);
    const mark = (p) => p.evaluate(() => { window.__same = true; });          // пропадёт, если страница перезагрузится
    const same = (p) => p.evaluate(() => window.__same === true);
    const copies = (p) => p.evaluate(async () => (await caches.keys()).sort().join(' '));
    const ctl = (p) => p.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 8000 }).then(() => true, () => false);
    const vis = async (p, state) => {
      await p.evaluate((s) => { Object.defineProperty(document, 'visibilityState', { get: () => s, configurable: true }); document.dispatchEvent(new Event('visibilitychange')); }, state).catch(() => {});
      await p.waitForTimeout(700);
    };
    const fresh = async (p, n) => { put(V(n)); await p.evaluate(() => window.__upd.check()); return till(p, 'found', V(n)); };
    const photo = path.join(WORK, 'upd.jpg'); fs.writeFileSync(photo, files[Object.keys(files).find((k) => k.endsWith('.jpg'))]);

    console.log('Версия и файлы:');
    const git = (...a) => { try { return require('child_process').execFileSync('git', a, { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 28 }); } catch (e) { return null; } };
    const text = (b) => (b ? b.toString('utf8') : ''), verOf = (h) => Number((h.match(/<meta name="app-version" content="([1-9]\d*)">/) || [])[1]) || 0;
    const bare = (t) => t.replace(RX_META, '$1').replace(RX_BUILD, '$1').replace(/<meta name="app-version"[^>]*>\n?/, '');
    const ver = verOf(SRC), base = text(git('merge-base', 'origin/main', 'HEAD')).trim();
    ok(ver > 0, `номер версии — целое число (${ver})`);
    if (!base) console.log('  – сравнить номер с main не с чем (нет origin/main)');
    else {
      const was = (f) => git('show', base + ':' + f), main = verOf(text(git('show', 'origin/main:index.html')));
      const changed = bare(text(was('index.html'))) !== bare(SRC) || bare(text(was('sw.js'))) !== bare(SW) || FILES.some((f) => { const o = was(f); return !o || !o.equals(fs.readFileSync(path.join(ROOT, f))); });
      if (!main) ok(ver === 12, 'в main номера ещё нет — отсчёт с версии 12');
      else if (changed) ok(ver === main + 1, `приложение изменилось — номер на 1 больше, чем в main (${main} → ${main + 1})`);
      else ok(ver === verOf(text(was('index.html'))), 'приложение не менялось — номер прежний');
    }
    ok((SRC.match(RX_META) || [])[2] === (SW.match(RX_BUILD) || [])[2], 'метка в index.html и sw.js одна и та же');
    const lost = fs.readdirSync(ROOT).filter((f) => /\.(png|jpe?g|webp|svg|webmanifest|css|js|html)$/.test(f) && !['index.html', 'sw.js', ...FILES].includes(f));
    ok(!lost.length, 'все файлы сайта есть в списке FILES в sw.js ' + lost.join(', '));

    console.log('Обновление в фоне:');
    put(V(1));
    const repo = makeRepo(files), { ctx, page } = await newPage(browser, repo, size);
    await login(page, url);
    ok(await ctl(page) && await copies(page) === 'app:/:' + V(1), 'первый запуск — копия на устройстве');
    await page.evaluate(() => caches.open('чужая копия'));
    await page.click('[data-tab="plant"]');
    const row = await page.$eval('#ver', (e) => e.parentElement.textContent);
    ok(row === 'Версия' + ver, `в настройках — «Версия ${ver}», без даты`);
    await mark(page); await vis(page, 'hidden'); await vis(page, 'visible');
    ok(await same(page), 'та же версия — свернули и вернулись, ничего не происходит');

    await page.click('[data-tab="diary"]'); await page.click(`.dcard[data-day="${y}"]`);
    await page.click('[data-task="fan"] [data-act="expand"]');
    await page.locator('.marked .ph').scrollIntoViewIfNeeded(); await page.waitForSelector('.marked svg.mk', { state: 'attached' }); await idle(page);
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)); await page.waitForTimeout(600);
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#toast')).opacity === '0');   // подсказка «Готово!» после входа погасла
    const y0 = await page.evaluate(() => Math.round(scrollY)), shot = await page.screenshot();
    // после обновления фото появляются с задержкой: прокрутка должна быть на месте и до, и после
    await ctx.addInitScript(() => { const d = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src'); Object.defineProperty(HTMLImageElement.prototype, 'src', { configurable: true, get: d.get, set(v) { if (window.appUpdated) setTimeout(() => d.set.call(this, v), 2500); else d.set.call(this, v); } }); });
    ok(await fresh(page, 2), 'новая версия скачалась');
    await page.waitForTimeout(500);
    ok(await same(page) && await build(page) === V(1) && shot.equals(await page.screenshot()), 'на экране ничего не изменилось: ни плашки, ни перезагрузки');
    await vis(page, 'hidden');
    ok(await till(page, 'build', V(2)), 'свернули — включилась новая версия');
    await page.waitForTimeout(1200);
    ok(await page.isVisible('[data-act="back"]') && await page.isVisible('[data-task="fan"] .tbody'), 'тот же день дневника, задание раскрыто');
    const y1 = await page.evaluate(() => Math.round(scrollY)), early = await page.$eval('.marked .ph img', (i) => !i.naturalHeight);
    await page.waitForFunction(() => document.querySelector('.marked .ph img').naturalHeight > 0, null, { timeout: 8000 }).catch(() => {}); await page.waitForTimeout(200);
    const y2 = await page.evaluate(() => Math.round(scrollY)); ok(early && y0 > 300 && Math.abs(y1 - y0) < 3 && Math.abs(y2 - y0) < 3, `прокрутка на месте до и после загрузки фото (${y0} → ${y1} → ${y2})`);
    ok(await page.evaluate(() => window.appUpdated) && page.url() === url, 'открылось как обновление (без заставки), адрес чистый');
    ok(await copies(page) === ['app:/:' + V(2), 'чужая копия'].join(' '), 'прежняя копия удалена, чужая цела');

    console.log('Обновление ждёт:');
    await mark(page); const note = `[data-note="${y}"]`;
    await page.focus(note); await page.keyboard.type('пишу');
    await fresh(page, 3); await vis(page, 'hidden');
    ok(await same(page), 'курсор в заметке — не обновляется, даже если свернули');
    await page.keyboard.type(' дальше');
    await page.evaluate((s) => { document.querySelector(s).blur(); document.dispatchEvent(new Event('visibilitychange')); }, note);
    ok(await same(page), 'убрал курсор и сразу свернул — сначала сохраняется заметка');
    await page.waitForTimeout(900); await vis(page, 'hidden');
    ok(await till(page, 'build', V(3)), 'заметка сохранена — обновилось');
    await page.waitForSelector(note);
    ok(await page.inputValue(note) === 'пишу дальше', 'заметка на месте');
    ok(await until(() => repo.json(`checks/${y}.json`).note === 'пишу дальше'), 'и ушла в kraken-data');

    await page.click('[data-tab="today"]'); await idle(page); await mark(page); await fresh(page, 4);
    await page.click('.marked .ph'); await page.waitForSelector('#viewer.on');
    await vis(page, 'hidden'); ok(await same(page), 'открыт просмотр фото — ждёт');
    await vis(page, 'visible'); await page.click('[data-v="close"]');
    ok(await same(page), 'закрыл просмотр — на глазах не перезагружается');
    await Promise.all([page.waitForEvent('filechooser'), page.click('[data-act="cam"]')]);
    await vis(page, 'hidden'); ok(await same(page), 'открыта камера — ждёт');
    repo.slowPut = 2500;
    await page.setInputFiles('#fcam', photo);
    await vis(page, 'hidden'); ok(await same(page), 'фото отправляется — ждёт');
    ok(await until(() => repo.puts.filter((p) => p.startsWith('photos/' + today)).length === 1), 'фото ушло');
    repo.slowPut = 0; await idle(page); await vis(page, 'hidden');
    ok(await till(page, 'build', V(4)), 'всё отправлено — обновилось');

    console.log('Очередь:');
    await page.waitForSelector('.task'); await idle(page); repo.offline = true;
    await page.setInputFiles('#fgal', photo);
    await page.click('[data-task="shopping"] [data-act="toggle"]');
    await page.waitForFunction(() => window.__k.S.queue.length === 2, null, { timeout: 8000 });
    await page.waitForTimeout(2000); await page.waitForFunction(() => !window.__k.flushing);
    await fresh(page, 5); await vis(page, 'hidden');
    ok(await till(page, 'build', V(5)), 'связи с GitHub нет, фото и отметка в очереди — обновилось');
    await page.waitForSelector('.task');
    ok(await page.waitForFunction(() => window.__k.S.queue.length === 2, null, { timeout: 5000 }).then(() => true, () => false), 'очередь цела');
    repo.offline = false; await page.waitForFunction(() => !window.__k.flushing); await page.evaluate(() => window.__k.flush()); await idle(page);
    ok(repo.puts.filter((p) => p.startsWith('photos/' + today)).length === 2 && repo.json(`checks/${y}.json`).done.shopping && repo.json(`checks/${y}.json`).note === 'пишу дальше', 'связь вернулась — фото и отметка ушли, заметка не потерялась');

    console.log('Запуск заново и сбои выкладки:');
    await fresh(page, 6); await page.close();
    const p2 = await ctx.newPage(); await p2.goto(url);
    ok(await till(p2, 'build', V(6)) && await p2.evaluate(() => window.appUpdated === false), 'закрыли и открыли — новая версия, обычный запуск');
    await ctl(p2); put(V(7)); fs.writeFileSync(path.join(SITE, 'index.html'), SRC.replace(RX_META, (_, a) => a + V(6)));
    await p2.evaluate(() => window.__upd.check()); await p2.waitForTimeout(1000);
    ok(await p2.evaluate(() => window.__upd.found) === '' && (await copies(p2)).startsWith('app:/:' + V(6)), 'сайт отдал sw.js и страницу разных версий — работает прежняя');
    ok(page.errs.length === 0, 'без ошибок JS ' + page.errs.join('; '));
    await ctx.close();

    console.log('Старые сохранения:');
    put(V(1));
    for (const s of JSON.parse(fs.readFileSync(path.join(__dirname, 'saves.json'), 'utf8'))) {
      const r = makeRepo(files); r.offline = true;
      const t = await newPage(browser, r, { viewport: size.viewport });
      await t.page.goto(url + 'manifest.webmanifest');
      await t.page.evaluate((s) => new Promise((res, rej) => {
        for (const k in s.localStorage) localStorage.setItem(k, JSON.stringify(s.localStorage[k]));
        const rq = indexedDB.open('kraken', 1);
        rq.onupgradeneeded = () => ['kv', 'img', 'queue'].forEach((n) => rq.result.createObjectStore(n));
        rq.onsuccess = () => { const tx = rq.result.transaction(['kv', 'queue'], 'readwrite'); for (const n of ['kv', 'queue']) for (const k in s[n]) tx.objectStore(n).put(s[n][k], k); tx.oncomplete = () => { rq.result.close(); res(); }; tx.onerror = rej; };
      }), s);
      await t.page.goto(url); await t.page.waitForSelector('.task', { timeout: 8000 }).catch(() => {});
      const bad = [...t.page.errs];
      for (const [sel, n] of Object.entries(s['видно'])) { const got = (await t.page.$$(sel)).length; if (got !== n) bad.push(`${sel}: ${got} вместо ${n}`); }
      if (await t.page.inputValue('[data-note]').catch(() => '') !== s['заметка']) bad.push('заметка не та');
      ok(!bad.length, s['что'] + ' ' + bad.join('; '));
      await t.ctx.close();
    }

    // версия 11 обновлялась по-старому: сама находит новую метку и открывает ?v=…; потом служебный файл меняется на новый
    console.log('Переход с версии 11:');
    const V11 = 'c47650da78c8656b35156701912d8c28d888f89b', html11 = git('show', V11 + ':index.html'), sw11 = git('show', V11 + ':sw.js');
    if (!html11 || !sw11) console.log('  – версии 11 нет в истории этой копии репозитория, пропускаю');
    else {
      put(V(1)); fs.writeFileSync(path.join(SITE, 'index.html'), html11); fs.writeFileSync(path.join(SITE, 'sw.js'), sw11);
      const r = makeRepo(files), t = await newPage(browser, r, size);
      await login(t.page, url); await ctl(t.page);
      ok((await copies(t.page)).includes('kraken-v2'), 'на устройстве версия 11');
      r.offline = true; await t.page.click('[data-task="fan"] [data-act="toggle"]'); await t.page.waitForTimeout(300);
      put(V(2)); await t.page.evaluate(() => window.__upd.check());
      ok(await till(t.page, 'build', V(2)), 'включилась новая версия');
      ok(await t.page.evaluate(() => window.appUpdated), 'без заставки');
      ok(await t.page.waitForFunction(async () => (await caches.keys()).join() === 'app:/:2026-01-02·22222222', null, { timeout: 8000 }).then(() => true, () => false), 'копия новая, прежняя kraken-v2 удалена');
      ok(await t.page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length) === 1, 'служебный файл тот же по адресу — подписка на уведомления остаётся с ним');
      await t.page.waitForSelector('.task.done'); r.offline = false; await t.page.waitForFunction(() => !window.__k.flushing); await t.page.evaluate(() => window.__k.flush());
      ok(await until(() => r.json(`checks/${y}.json`).done.fan), 'ключ и отметка из очереди сохранились и ушли');
      await mark(t.page); await fresh(t.page, 3); await vis(t.page, 'hidden');
      ok(await till(t.page, 'build', V(3)), 'следующее обновление — уже в фоне');
      ok(t.page.errs.length === 0, 'без ошибок JS ' + t.page.errs.join('; '));
      await t.ctx.close();
    }

    console.log('Уведомления в sw.js:');
    const on = {}, log = [], win = { focus: () => log.push('focus') };
    const self = { registration: { scope: 'https://x.test/kraken/', showNotification: async (t, o) => log.push(t + '|' + o.body + '|' + o.tag) }, navigator: { setAppBadge: async (n) => log.push('badge ' + n), clearAppBadge: async () => log.push('badge 0') }, addEventListener: (k, f) => { on[k] = f; }, clients: { matchAll: async () => [win] } };
    require('vm').runInNewContext(SW, { self, URL, Set, Promise, location: { origin: 'https://x.test' } });
    const fire = async (k, e) => { let w; on[k]({ ...e, waitUntil: (p) => { w = p; } }); await w; };
    await fire('push', { data: { json: () => ({ t: 'Кракен: разбор готов', b: 'Заданий: 3', n: 3, g: 'day' }) } });
    await fire('notificationclick', { notification: { close: () => log.push('close') } });
    ok(log.sort().join(' ; ') === ['Кракен: разбор готов|Заданий: 3|day', 'badge 3', 'close', 'focus'].sort().join(' ; '), 'пуш — уведомление и цифра на значке, нажатие открывает приложение');
  }

  // ---------- отметки, очередь, длинные списки: по проверке на каждую ошибку версии 12 ----------
  if (!DATA && part('fix')) {
    const file = `checks/${y}.json`, phone = { viewport: { width: 393, height: 852 } }, note = `[data-note="${y}"]`;
    const photo = path.join(WORK, 'fix.jpg'); fs.writeFileSync(photo, files[Object.keys(files).find((k) => k.endsWith('.jpg'))]);
    const set = (r, done, text) => r.files.set(file, Buffer.from(JSON.stringify({ date: y, done, note: text || '' })));
    const tick = (p, id) => p.click(`[data-task="${id}"] [data-act="toggle"]`);
    const have = (r) => { const c = r.files.has(file) ? r.json(file) : { done: {} }; return Object.keys(c.done).sort().join(',') + '|' + (c.note || ''); };
    const open = async (r, opts) => { const x = await newPage(browser, r, { ...phone, ...opts }); await login(x.page, url); await idle(x.page); return x; };
    const kick = async (p) => { await p.waitForFunction(() => !window.__k.flushing); await p.evaluate(() => window.__k.flush()); };
    // длинный архив: дней — n, по фото в день (фото одно и то же, пути разные)
    const archive = (n) => {
      const a = { ...files }; const jpg = fs.readFileSync(photo), one = JSON.parse(JSON.stringify(files[dayFile]));
      for (let i = 2; i <= n; i++) { const d = balDate(-i), p = `photos/${d}/100000-ab0c.jpg`; a[p] = Buffer.concat([jpg, Buffer.from(p)]); a[`days/${d}.json`] = { ...one, date: d, marks: { [p]: Object.values(one.marks)[0] }, best: p }; }
      return a;
    };
    const tests = {
      'Отметки с двух устройств': async (ok) => {
        const r = makeRepo(files), A = await open(r), B = await open(r);
        await tick(A.page, 'fan'); await A.page.fill(note, 'с айфона'); await A.page.locator(note).blur();
        await until(() => have(r) === 'fan|с айфона');
        await tick(B.page, 'shopping');
        ok(await until(() => have(r) === 'fan,shopping|с айфона', '', 6000), `iPad открыт давно — отметки и заметка с iPhone целы (${have(r)})`);
        await idle(B.page);
        ok(await B.page.$$eval('.task.done', (x) => x.length) === 2 && await B.page.inputValue(note) === 'с айфона', 'и на iPad видно всё');
        await tick(A.page, 'fan'); // сняли галочку; A не знает про shopping
        ok(await until(() => have(r) === 'shopping|с айфона', '', 6000), `снятая галочка не вернулась, чужая не пропала (${have(r)})`);
        const e = Object.keys(r.json(file)).sort().join(); ok(e === 'date,done,note,updated', 'вид файла прежний: ' + e);
        await A.ctx.close(); await B.ctx.close();
      },
      'Очередь без связи и второе устройство': async (ok) => {
        const r = makeRepo(files); set(r, { fan: '2026-01-01T00:00:00Z' }, 'старая');
        const A = await open(r); r.offline = true;
        await tick(A.page, 'fan'); await tick(A.page, 'shopping'); await A.page.waitForTimeout(300);
        set(r, { fan: '2026-01-01T00:00:00Z', 'photo-scar': 'x' }, 'с iPad');
        await A.page.reload(); await A.page.waitForSelector('.task'); r.offline = false; await kick(A.page);
        ok(await until(() => have(r) === 'photo-scar,shopping|с iPad', '', 6000), `снял и поставил без связи, на iPad тоже отмечали — всё на месте (${have(r)})`);
        await A.ctx.close();
      },
      'Файл изменился между чтением и записью': async (ok) => {
        const r = makeRepo(files); set(r, {}, ''); const A = await open(r); let n = 0;
        r.afterGet = (p) => { if (p === file && n++ < 2) set(r, { ['x' + n]: 'x', shopping: 'x' }, 'гонка ' + n); };
        await tick(A.page, 'fan');
        ok(await until(() => have(r) === 'fan,shopping,x2|гонка 2', '', 8000), `запись повторена поверх нового (${have(r)})`);
        await A.ctx.close();
      },
      'Правка, пока отправляется прежняя': async (ok) => {
        const r = makeRepo(files), A = await open(r); r.slowPut = 1500;
        await tick(A.page, 'fan'); await A.page.waitForFunction(() => window.__k.flushing); await A.page.waitForTimeout(400);
        await tick(A.page, 'fan'); await tick(A.page, 'shopping');
        ok(await until(() => have(r) === 'shopping|', '', 8000), `галочку сняли во время отправки — снята (${have(r)})`);
        await A.ctx.close();
      },
      'Правка ждёт отправки, а день сменился': async (ok) => {
        const r = makeRepo(files), A = await newPage(browser, r, phone); await A.page.clock.install({ time: new Date(today + 'T23:58:00+08:00') });
        await login(A.page, url).catch(() => {}); await A.page.clock.runFor(500); await A.page.waitForSelector('.task'); r.offline = true;
        set(r, { 'photo-scar': 'x' }, '');
        await tick(A.page, 'fan'); await A.page.clock.runFor(2000); await A.page.waitForFunction(() => !window.__k.flushing);
        await A.page.clock.runFor(600000); r.offline = false; await A.page.waitForFunction(() => !window.__k.flushing);
        A.page.evaluate(() => window.__k.flush()).catch(() => {}); for (let i = 0; i < 20 && have(r) !== 'fan,photo-scar|'; i++) { await A.page.clock.runFor(300); await A.page.waitForTimeout(100); }
        ok(have(r) === 'fan,photo-scar|' && ![...r.files.keys()].some((k) => k.startsWith('checks/') && k !== file), `отметка легла в свой день (${have(r)})`);
        await A.ctx.close();
      },
      'Обрыв при загрузке': async (ok) => {
        const r = makeRepo(files); set(r, { fan: 'x' }, 'важная');
        const A = await newPage(browser, r, phone); let cut = true;
        const sha = gitSha(r.files.get(file)); await A.ctx.route('**/git/blobs/' + sha, (x) => (cut ? x.abort('connectionreset') : x.fallback()));
        await login(A.page, url); await A.page.waitForTimeout(400);
        ok(/Нет связи/.test(await A.page.textContent('#net')), 'отметки не скачались — видно «Нет связи»');
        await tick(A.page, 'shopping'); await A.page.waitForTimeout(2500);
        ok(have(r) === 'fan|важная' && await A.page.evaluate(() => window.__k.S.queue.length) === 1, `правка ждёт, файл на сервере не тронут (${have(r)})`);
        cut = false; await kick(A.page);
        ok(await until(() => have(r) === 'fan,shopping|важная', '', 5000), `скачалось — правка внесена поверх (${have(r)})`);
        await idle(A.page); await A.page.evaluate(() => window.__k.refresh(true));
        const nd = JSON.parse(r.files.get(dayFile)); nd.summary = 'Новый разбор'; r.files.set(dayFile, Buffer.from(JSON.stringify(nd)));
        const s2 = gitSha(r.files.get(dayFile)); let cut2 = true; await A.ctx.route('**/git/blobs/' + s2, (x) => (cut2 ? x.abort('connectionreset') : x.fallback()));
        await A.page.evaluate(() => window.__k.refresh(true)); await A.page.waitForTimeout(300);
        ok((await A.page.$$('.task')).length === 3 && /Нет связи/.test(await A.page.textContent('#net')), 'разбор не скачался — на экране прежний');
        cut2 = false;
        ok(await A.page.waitForFunction(() => document.querySelector('main').textContent.includes('Новый разбор'), null, { timeout: 20000 }).then(() => true, () => false), 'сам докачался через 15 секунд');
        await A.ctx.close();
      },
      'Заметка и сразу галочка': async (ok) => {
        const r = makeRepo(files), A = await open(r);
        await A.page.focus(note); await A.page.keyboard.type('текст'); await A.page.evaluate(() => document.querySelector('[data-task="fan"] [data-act="toggle"]').click());
        ok(await until(() => have(r) === 'fan|текст', '', 6000), `сохранились обе (${have(r)})`);
        ok(await A.page.inputValue(note) === 'текст', 'текст на экране не пропал');
        await A.ctx.close();
      },
      'Заметка и сразу закрыли': async (ok) => {
        const r = makeRepo(files), A = await open(r);
        await A.page.focus(note); await A.page.keyboard.type('последние слова'); await A.page.close();
        const p = await A.ctx.newPage(); await p.goto(url); await p.waitForSelector('.task');
        ok(await p.inputValue(note) === 'последние слова', 'после запуска заметка целая');
        ok(await until(() => have(r) === '|последние слова', '', 6000), 'и ушла в kraken-data');
        await p.waitForTimeout(300); ok(await p.evaluate(() => localStorage.getItem('kraken:draft')) === null, 'черновик убран');
        // свернули: не ждём 0,4 с
        await p.focus(note); await p.evaluate(() => { const t = document.activeElement; t.setSelectionRange(t.value.length, t.value.length); }); await p.keyboard.type('!');
        const saved = await p.evaluate(async () => { Object.defineProperty(document, 'visibilityState', { get: () => 'hidden', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); await new Promise((x) => setTimeout(x, 120));
          return new Promise((res) => { const q = indexedDB.open('kraken', 1); q.onsuccess = () => { const g = q.result.transaction('queue').objectStore('queue').getAll(); g.onsuccess = () => res((g.result[0] || { data: {} }).data.note); }; }); });
        ok(saved === 'последние слова!', 'свернули — заметка сразу в очереди на устройстве');
        await A.ctx.close();
      },
      'Очередь не застревает': async (ok) => {
        const r = makeRepo(files), A = await open(r); r.slowPut = 2500;
        await A.page.setInputFiles('#fgal', photo); await A.page.waitForFunction(() => window.__k.flushing); await A.page.waitForTimeout(200);
        await A.page.setInputFiles('#fgal', photo); await tick(A.page, 'fan');
        ok(await until(() => r.puts.filter((p) => p.startsWith('photos/')).length === 2 && have(r) === 'fan|', '', 12000), 'второе фото и галочка ушли сразу за первым фото');
        await idle(A.page); ok(await A.page.$$eval('.grid .tile', (x) => x.length) === 2, 'на экране два фото, без повторов');
        await A.ctx.close();
      },
      'Сервер не принял фото': async (ok) => {
        const r = makeRepo(files), A = await open(r); let code = 413;
        await A.ctx.route('**/contents/photos/**', (x) => (x.request().method() === 'PUT' && code ? x.fulfill({ status: code, headers: CORS, body: '{}' }) : x.fallback()));
        await A.page.setInputFiles('#fgal', photo); await A.page.waitForTimeout(600); await tick(A.page, 'fan');
        ok(await until(() => have(r) === 'fan|', '', 6000), 'галочка ушла, не дожидаясь фото');
        const left = () => A.page.evaluate(() => window.__k.S.queue.filter((q) => q.type === 'photo').length);
        for (code of [413, 422, 403, 500]) { await kick(A.page); await A.page.waitForFunction(() => !window.__k.flushing); ok(await left() === 1, `ответ ${code} — фото остаётся на устройстве`); }
        code = 0; await kick(A.page); await idle(A.page);
        ok(r.puts.filter((p) => p.startsWith('photos/')).length === 1 && await left() === 0, 'сервер принял — ушло');
        // фото записалось, а ответ потерялся: при повторе сервер ответит 422, файл там есть
        let lose = true; await A.ctx.route('**/contents/photos/**', async (x) => { if (x.request().method() !== 'PUT' || !lose) return x.fallback(); lose = false; const b = JSON.parse(x.request().postData()), fp = decodeURIComponent(new URL(x.request().url()).pathname.split('/contents/')[1]); r.files.set(fp, Buffer.from(b.content, 'base64')); return x.abort('connectionreset'); });
        await A.page.setInputFiles('#fgal', photo); await until(() => !lose); await kick(A.page); await idle(A.page);
        ok(await left() === 0 && [...r.files.keys()].filter((k) => k.startsWith('photos/' + today)).length === 2 && await A.page.$$eval('.grid .tile', (x) => x.length) === 2, 'ответ потерялся — после повтора фото одно и видно на экране');
        await A.ctx.close();
      },
      'Смена дня в открытом приложении': async (ok) => {
        const r = makeRepo(files), A = await newPage(browser, r, phone); await A.page.clock.install({ time: new Date(today + 'T23:59:30+08:00') });
        await login(A.page, url).catch(() => {}); await A.page.clock.runFor(500); const day = () => A.page.textContent('.st .sub');
        const a = await day(); await A.page.clock.runFor(35000); const b = await day();
        ok(a !== b && b.includes('День 3'), `через 5 секунд после полуночи — новый день (${b})`);
        await A.ctx.close();
      },
      'Разбор раз в неделю, по понедельникам': async (ok) => {
        // образец — разбор понедельника 4 января 2027; время на устройстве подменяется
        const mon = '2027-01-04', shift = (x) => x.split(y).join(mon), old = {};
        for (const [k, v] of Object.entries(files)) old[shift(k)] = Buffer.isBuffer(v) ? v : JSON.parse(shift(JSON.stringify(v)));
        const look = async (time, more, shot) => {
          const A = await newPage(browser, makeRepo({ ...old, ...more }), phone); await A.page.clock.setFixedTime(new Date(time + ':00+08:00')); await login(A.page, url);
          const r = await A.page.evaluate(() => ({ when: (document.querySelector('.banner.info') || {}).textContent || '', empty: (document.querySelector('.empty') || {}).textContent || '', label: (document.querySelector('.when') || {}).textContent || '', tasks: document.querySelectorAll('.task').length }));
          if (shot) await A.page.screenshot({ path: path.join(WORK, shot + '.png'), fullPage: true });
          await A.ctx.close(); return r;
        };
        const pic = (d) => ({ [`photos/${d}/090000-ab9c.jpg`]: Object.values(old).find(Buffer.isBuffer) });
        let a = await look('2027-01-04T18:00');
        ok(!a.when && !a.label && a.tasks === 3, 'понедельник после разбора — задания без лишних подписей');
        for (const t of ['2027-01-05T00:01', '2027-01-08T10:00', '2027-01-10T23:59']) {
          a = await look(t, {}, t.includes('08T') && 'week-fri');
          ok(/^Следующий разбор — в понедельник, 11 января, около 12:00/.test(a.when) && /не обязательно/.test(a.empty) && a.label === 'Разбор от 4 января' && a.tasks === 3, `${t.replace('T', ' ')} — задания на месте, разбор в понедельник 11 января`);
        }
        a = await look('2027-01-11T09:00', {}, 'week-mon'); ok(/^Разбор — сегодня около 12:00\. Сфоткайте/.test(a.when) && /Лучше 2–4 снимка/.test(a.empty), 'понедельник утром — просит фото');
        a = await look('2027-01-11T09:30', pic('2027-01-11')); ok(/Фото уже есть ✓/.test(a.when), 'понедельник, фото есть — ✓');
        a = await look('2027-01-11T12:05', pic('2027-01-11')); ok(/Claude смотрит сегодняшние фото/.test(a.when), 'понедельник, 12:05 — Claude смотрит фото');
        a = await look('2027-01-11T15:00'); ok(/Сегодня фото ещё нет/.test(a.when), 'понедельник, фото так и нет — подсказка');
      },
      'Стёртая копия приложения': async (ok) => {
        const r = makeRepo(files), A = await newPage(browser, r, { ...phone, serviceWorkers: 'allow' }); await login(A.page, url);
        await A.page.waitForFunction(() => !!navigator.serviceWorker.controller);
        const n = () => A.page.evaluate(async () => { let s = 0; for (const k of await caches.keys()) if (k.startsWith('app:/:')) s += (await (await caches.open(k)).keys()).length; return s; });
        const full = await n(), wipe = (what) => A.page.evaluate(async (w) => { for (const k of await caches.keys()) if (w) await (await caches.open(k)).delete(w); else await caches.delete(k); }, what);
        await A.page.evaluate(() => caches.open('чужая копия'));
        for (const what of ['icon-192.png', '']) {
          await wipe(what); await A.page.goto(url); await A.page.waitForSelector('.task');
          let m = 0; for (let i = 0; i < 30 && (m = await n()) !== full; i++) await A.page.waitForTimeout(150);
          ok(m === full, `${what ? 'пропал один файл' : 'пропало всё'} — докачалось само (${m} из ${full})`);
        }
        await A.ctx.setOffline(true); ok(await A.page.goto(url, { timeout: 5000 }).then(() => true, () => false), 'и без сети приложение открывается');
        await A.ctx.close();
      },
      'Просмотр ленты': async (ok) => {
        const A = await open(makeRepo(archive(40))); await A.page.click('[data-tab="gallery"]');
        await A.page.evaluate(() => document.querySelectorAll('.strip .tile')[10].click()); await A.page.waitForTimeout(1200);
        const got = () => A.page.evaluate(() => [...document.querySelectorAll('#slides img')].map((i, k) => (i.src ? k : -1)).filter((k) => k >= 0).join());
        ok(await got() === '9,10,11' && await A.page.textContent('#vcnt') === '11 из 40', `загружены текущее и соседние (${(await got()).slice(0, 40)})`);
        await A.page.evaluate(() => { const s = document.querySelector('#slides'); s.scrollTo({ left: 12 * s.clientWidth, behavior: 'instant' }); }); await A.page.waitForTimeout(700);
        ok(await got() === '9,10,11,12,13' && await A.page.evaluate(() => document.querySelectorAll('#slides .slide')[12].querySelector('img').naturalHeight > 0 && !!document.querySelectorAll('#slides .slide')[12].querySelector('svg.mk')), 'листаем — следующие подгружаются, пометки на месте');
        await A.ctx.close();
      },
      'Длинный дневник и коллаж': async (ok) => {
        const N = 70, r = makeRepo(archive(N)), A = await open(r), p = A.page;
        const down = async () => { for (let i = 0; i < 40; i++) { const h = await p.evaluate(() => { window.scrollTo(0, 1e6); return document.body.scrollHeight; }); await p.waitForTimeout(120); if (await p.evaluate(() => document.body.scrollHeight) === h) return; } };
        for (const [tabName, sel, first] of [['diary', '.dcard', 15], ['gallery', '.strip figure', 30]]) {
          await p.click(`[data-tab="${tabName}"]`); const at0 = await p.evaluate((s) => document.querySelectorAll(s).length, sel);
          ok(at0 <= first * 2, `${tabName}: сначала только верх (${at0} из ${N})`);
          await down();
          const all = await p.$$eval(sel, (x) => x.map((e) => e.dataset.day || e.querySelector('[data-img]').dataset.img.slice(7, 17)));
          ok(all.length === N && all.every((d, i) => d === balDate(-1 - i)), `${tabName}: до конца — все ${N}, по порядку, без повторов`);
          await p.evaluate((s) => { document.querySelector(s).__keep = true; }, sel); await p.evaluate(() => window.__k.refresh(true)); await p.waitForTimeout(200);
          ok(await p.evaluate((s) => document.querySelector(s).__keep === true, sel), `${tabName}: обновление данных экран не перерисовывает`);
        }
        await p.click('[data-tab="diary"]'); await p.waitForTimeout(200); await down(); await p.evaluate(() => window.scrollBy(0, -900)); await p.waitForTimeout(200);
        const y0 = await p.evaluate(() => Math.round(scrollY)); const same = async (what) => { const v = await p.evaluate(() => Math.round(scrollY)); ok(y0 > 5000 && Math.abs(v - y0) < 3, `${what} — то же место (${y0} → ${v})`); };
        await p.evaluate(() => { [...document.querySelectorAll('.dcard')].find((c) => c.getBoundingClientRect().top > 0).click(); }); await p.waitForTimeout(200);
        await p.click('[data-act="back"]'); await p.waitForTimeout(200); await same('открыли день и вернулись');
        await p.click('[data-tab="plant"]'); await p.click('[data-tab="diary"]'); await p.waitForTimeout(200); await same('другая вкладка и назад');
        ok(p.errs.length === 0, 'без ошибок JS ' + p.errs.join('; '));
        await A.ctx.close();
      },
      'Переход с версии 12 с непустой очередью': async (ok) => {
        const git = (f) => { try { return require('child_process').execFileSync('git', ['show', '85e040edcdda9cbd6031927adbae951117ccc66d:' + f], { cwd: path.resolve(__dirname, '..'), stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 28 }); } catch (e) { return null; } };
        const html = git('index.html'), sw = git('sw.js'); if (!html || !sw) { console.log('  – версии 12 нет в истории этой копии репозитория, пропускаю'); return; }
        const B = '2026-01-01·12121212', N = '2026-01-02·13131313';
        put(B); fs.writeFileSync(path.join(SITE, 'index.html'), html.toString().replace(RX_META, (_, a) => a + B)); fs.writeFileSync(path.join(SITE, 'sw.js'), sw.toString().replace(RX_BUILD, (_, a) => a + B));
        const r = makeRepo(files); set(r, { fan: '2026-01-01T00:00:00Z' }, 'старая');
        const A = await open(r, { serviceWorkers: 'allow' }), p = A.page; await p.waitForFunction(() => !!navigator.serviceWorker.controller);
        r.offline = true; await p.setInputFiles('#fgal', photo); await tick(p, 'fan'); await tick(p, 'shopping'); await p.waitForTimeout(2200); await p.waitForFunction(() => !window.__k.flushing);
        ok(await p.evaluate(() => window.__k.S.queue.length) === 2, 'версия 12: фото и отметки ждут связи');
        set(r, { fan: '2026-01-01T00:00:00Z', 'photo-scar': 'x' }, 'с iPad');
        put(N); await p.evaluate(() => window.__upd.check()); await p.waitForFunction((n) => window.__upd.found === n, N, { timeout: 8000 });
        await p.evaluate(() => { Object.defineProperty(document, 'visibilityState', { get: () => 'hidden', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); }).catch(() => {});
        ok(await p.waitForFunction((n) => window.__upd && window.__upd.build === n, N, { timeout: 8000 }).then(() => true, () => false), 'обновилось');
        await p.waitForFunction(() => window.__k.S.queue.length === 2, null, { timeout: 5000 }).catch(() => {});
        ok(await p.evaluate(() => window.__k.S.queue.length) === 2 && await p.$$eval('.task.done', (x) => x.map((e) => e.dataset.task).join()) === 'shopping', 'очередь цела, на экране — как отметили');
        r.offline = false; await kick(p); await idle(p);
        ok(have(r) === 'photo-scar,shopping|с iPad' && r.puts.filter((x) => x.startsWith('photos/')).length === 1, `всё ушло, отметки с iPad целы (${have(r)})`);
        await A.ctx.close(); put('2026-01-01·aaaaaaaa');
      },
    };
    // по четыре сразу; последняя меняет сайт — после остальных
    const names = Object.keys(tests), last = names.pop(), res = {};
    const run = async (n) => { const log = res[n] = []; const say = (c, what) => log.push([c, what]); try { await tests[n](say); } catch (e) { log.push([false, 'сбой проверки: ' + String(e).split('\n')[0]]); } };
    const q = names.slice(); await Promise.all([1, 2, 3, 4].map(async () => { while (q.length) await run(q.shift()); })); await run(last);
    for (const n of [...names, last]) { console.log(n + ':'); res[n].forEach((x) => ok(...x)); }
  }

  await browser.close();
  server.close();
  if (fails) console.log(`Не прошло: ${fails}` + (PART ? ` (${PART})` : '')); else if (!PART) console.log('\nВсё прошло. Скриншоты — в .work/');
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
