// Рисует значок приложения: Кракен щупальцами вырывается из земли ночью (решение владельца от 22.12.2026).
// Это кадр той же сцены, что в заставке (KrakenScene из index.html): листья толще, фон мягче и без рамы — чтобы читалось в 60 px.
// Запуск: node tools/icons.js   (нужен Playwright, около 20 секунд)
// Пишет: touch-icon.png (180, iPhone и iPad), icon-192.png, icon-512.png, icon-maskable-512.png (с полями под круглую маску).
// Меняется значок — поднять номер в CACHE (sw.js) и дать touch-icon.png новое имя: Safari может отдать старый из сохранённой копии.
const fs = require('fs');
const path = require('path');
const http = require('http');
const { chromium } = require('playwright');
const ROOT = path.resolve(__dirname, '..');

let html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
// правки сцены только для значка; строки в index.html изменились — здесь будет понятная ошибка
const put = (a, b) => { if (html.split(a).length !== 2) throw new Error('в index.html не нашлось (или несколько раз): ' + a); html = html.replace(a, () => b); };
put('if (STILL) { frame(11200); return; }', 'if (STILL) { frame(STILL.ms); return; }');                          // миг сцены
put('const LK = Object.assign({}, LOOK[mode]);', 'const LK = Object.assign({}, LOOK[mode], STILL.lk);');          // свет ярче
put('  const WET = 3, DROP', '  LEAF.forEach((l) => { l.w *= STILL.fat; });\n  const WET = 3, DROP');             // листья толще
put('float cloth(float x){ return max', 'float cloth(float x){ return 0. * max');                                // без занавесок
put('return o * (1. - band(x - 2.2, .75, b)) * (1. - band(q.y - 31., .6, b)); }', 'return 1.; }');              // без рамы
put('c = mix(pl, fw, fo); c = mix(c, st, op);', 'c = st;');
put('wet > .5 ? 1. + .15 * wet : .85), wrap', '2.6), wrap');                                                     // фон не в фокусе

const N = 1024, SHOT = { w: N, h: N, dpr: 2, pitch: 16, ms: 3400, fat: 1.65, lk: { K: [2.5, 1.85, 1.1] } };
const VIEW = { full: { k: 1.12, cx: 0.5, yb: 1.10 }, mask: { k: 0.90, cx: 0.5, yb: 0.98 } }; // k — рост Кракена, cx и yb — середина и низ корзинки (доли стороны)
const OUT = [['touch-icon.png', 180, 'full'], ['icon-192.png', 192, 'full'], ['icon-512.png', 512, 'full'], ['icon-maskable-512.png', 512, 'mask']];

(async () => {
  const server = http.createServer((q, r) => { r.setHeader('Content-Type', 'text/html; charset=utf-8'); r.end(html); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  try {
    const page = await browser.newPage();
    await page.addInitScript(() => { window.__noSplash = true; });
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    for (const view of Object.keys(VIEW)) {
      const v = VIEW[view], still = { ...SHOT, k: v.k * N / 37.5, cx: v.cx * N, yb: v.yb * N }, sizes = OUT.filter((o) => o[2] === view);
      const png = await page.evaluate(async ([still, sizes]) => {
        const blob = await new Promise((res) => window.KrakenScene({ light: 'night', kind: 'clear', still, done: res }));
        if (!blob) throw new Error('сцена не нарисовалась');
        const res = [];
        for (const s of sizes) {
          let im = await createImageBitmap(blob);
          for (let w = im.width / 2; w > s * 1.5; w /= 2) im = await createImageBitmap(im, { resizeWidth: w, resizeHeight: w, resizeQuality: 'high' }); // уменьшаем по шагам — без ряби
          const c = document.createElement('canvas'); c.width = c.height = s; const x = c.getContext('2d', { alpha: false });
          x.imageSmoothingQuality = 'high'; x.drawImage(im, 0, 0, s, s); res.push(c.toDataURL('image/png').split(',')[1]);
        }
        return res;
      }, [still, sizes.map((o) => o[1])]);
      sizes.forEach((o, i) => { const b = Buffer.from(png[i], 'base64'); fs.writeFileSync(path.join(ROOT, o[0]), b); console.log(`${o[0]} — ${o[1]}×${o[1]}, ${Math.round(b.length / 1024)} КБ`); });
    }
  } finally { await browser.close(); server.close(); }
})().catch((e) => { console.error(String(e.message || e)); process.exit(1); });
