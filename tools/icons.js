// Рисует алоэ в плетёной корзинке: значки приложения (PNG) и рисунок для вкладки «Кракен» в index.html.
// Запуск: node tools/icons.js   (нужен Playwright)
// Пишет: apple-touch-icon.png (180), icon-192.png, icon-512.png, icon-maskable-512.png
// и вставляет SVG в index.html между <!--ALOE--> и <!--/ALOE-->.
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');

// один лист: из точки (0,0) вверх на длину L, ширина у основания 2·bw, лёгкий изгиб bend
function leaf(L, bw, bend, fill, spot) {
  const tipX = bend * L;
  const d = `M ${-bw} 0 C ${-bw * 1.05} ${-L * 0.35}, ${tipX - bw * 0.35} ${-L * 0.75}, ${tipX} ${-L} `
    + `C ${tipX + bw * 0.3} ${-L * 0.72}, ${bw * 1.1} ${-L * 0.38}, ${bw} 0 Z`;
  let spots = '';
  for (let i = 1; i <= 5; i++) {
    const t = 0.16 + i * 0.12;
    const x = tipX * t * t + (i % 2 ? -1 : 1) * bw * 0.28 * (1 - t);
    spots += `<ellipse cx="${x.toFixed(1)}" cy="${(-L * t).toFixed(1)}" rx="${(bw * 0.13 * (1.1 - t)).toFixed(1)}" ry="${(bw * 0.07 * (1.1 - t) + 1.2).toFixed(1)}" fill="${spot}"/>`;
  }
  // светлая середина листа
  const mid = `<path d="M 0 0 C ${-bw * 0.1} ${-L * 0.4}, ${tipX * 0.6} ${-L * 0.8}, ${tipX} ${-L}" fill="none" stroke="rgba(255,255,255,.14)" stroke-width="${(bw * 0.35).toFixed(1)}" stroke-linecap="round"/>`;
  return `<path d="${d}" fill="${fill}"/>${mid}${spots}`;
}

function aloeSvg({ bg = true, size = 512 } = {}) {
  const leaves = [
    // угол (градусы от вертикали), длина, полуширина, изгиб, цвет — сначала дальние
    [-24, 230, 21, -0.05, '#2e7a43'], [22, 222, 21, 0.06, '#2e7a43'], [3, 262, 22, 0.02, '#357f47'],
    [-58, 205, 22, -0.12, '#3c8d50'], [60, 200, 22, 0.12, '#3c8d50'],
    [-38, 215, 23, -0.08, '#46985a'], [40, 210, 23, 0.08, '#46985a'],
    [-12, 180, 20, -0.03, '#56a868'], [14, 170, 19, 0.04, '#56a868'],
  ];
  const lv = leaves.map(([a, L, bw, b, c]) => `<g transform="translate(256 352) rotate(${a})">${leaf(L, bw, b, c, 'rgba(220,240,200,.55)')}</g>`).join('');
  // корзинка: трапеция и плетение
  const top = 340, bot = 468, tl = 150, tr = 362, bl = 172, br = 340;
  let weave = '';
  for (let i = 0; i < 6; i++) {
    const y = top + 10 + i * 20;
    const k = (y - top) / (bot - top);
    const xl = tl + (bl - tl) * k, xr = tr + (br - tr) * k;
    weave += `<path d="M ${xl.toFixed(1)} ${y} Q 256 ${y + 7} ${xr.toFixed(1)} ${y}" fill="none" stroke="${i % 2 ? '#c9a46d' : '#b8915a'}" stroke-width="9" stroke-linecap="round"/>`;
  }
  for (let i = 1; i < 8; i++) {
    const xt = tl + (tr - tl) * i / 8, xb = bl + (br - bl) * i / 8;
    weave += `<path d="M ${xt.toFixed(1)} ${top + 6} L ${xb.toFixed(1)} ${bot - 4}" stroke="rgba(120,85,40,.28)" stroke-width="5"/>`;
  }
  const basket = `<path d="M ${tl} ${top} L ${tr} ${top} L ${br} ${bot} Q 256 ${bot + 10} ${bl} ${bot} Z" fill="#dcbd8c"/>${weave}`
    + `<path d="M ${tl - 6} ${top} Q 256 ${top + 16} ${tr + 6} ${top}" fill="none" stroke="#a9824f" stroke-width="12" stroke-linecap="round"/>`;
  const back = bg
    ? '<defs><linearGradient id="kbg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#eaf7ee"/><stop offset="1" stop-color="#c7e8d2"/></linearGradient></defs><rect width="512" height="512" fill="url(#kbg)"/>'
      + '<ellipse cx="256" cy="476" rx="150" ry="16" fill="rgba(40,90,55,.13)"/>'
    : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="${size}" height="${size}">${back}${lv}${basket}</svg>`;
}

module.exports = { aloeSvg };

if (require.main === module) {
  (async () => {
    const { chromium } = require('playwright');
    const browser = await chromium.launch();
    const page = await browser.newPage();
    const shot = async (file, px, svg) => {
      await page.setViewportSize({ width: px, height: px });
      await page.setContent(`<html><body style="margin:0">${svg.replace('width="512" height="512"', `width="${px}" height="${px}"`)}</body></html>`);
      await page.screenshot({ path: path.join(ROOT, file), clip: { x: 0, y: 0, width: px, height: px } });
      console.log(file);
    };
    await shot('apple-touch-icon.png', 180, aloeSvg());
    await shot('icon-192.png', 192, aloeSvg());
    await shot('icon-512.png', 512, aloeSvg());
    // для «маскируемого» значка рисунок чуть меньше: края могут обрезать
    await shot('icon-maskable-512.png', 512, aloeSvg().replace('</defs>', '</defs>').replace(/(<\/defs><rect[^>]*>)/, '$1<g transform="translate(51 51) scale(.8)">').replace('</svg>', '</g></svg>'));
    await browser.close();

    const idx = path.join(ROOT, 'index.html');
    const html = fs.readFileSync(idx, 'utf8');
    const art = aloeSvg({ bg: false }).replace(/ width="512" height="512"/, ' class="aloe" aria-hidden="true"');
    const next = html.replace(/<!--ALOE-->[\s\S]*?<!--\/ALOE-->/, `<!--ALOE-->${art}<!--/ALOE-->`);
    if (next !== html) { fs.writeFileSync(idx, next); console.log('index.html: рисунок обновлён'); }
  })().catch((e) => { console.error(e); process.exit(1); });
}
