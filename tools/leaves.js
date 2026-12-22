// Проверка геометрии: проходят ли листья Кракена друг сквозь друга, сквозь корзинку и землю.
// Вход — кадры сцены { t, sk, leaves: [{ P, N, g, d, w, L, x, z }] }, где P и N — ось листа и нормали (см. pose() в index.html).
// Форма листа повторяет вершинный шейдер leaf: сечение — от круглого щупальца к желобку, зубчики по краям.
// Глубина считается в единицах сцены (1 ≈ 1 см): 0 — нигде не касаются.
const TAU = Math.PI * 2, RINGS = 40, ARC = 16;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v)), mix = (a, b, t) => a + (b - a) * t, ss = (a, b, v) => { v = clamp((v - a) / (b - a), 0, 1); return v * v * (3 - 2 * v); };
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2], sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]], unit = (a) => { const q = Math.hypot(...a) || 1; return a.map((v) => v / q); };

// сечения листа: центр, оси, полуширина, толщина, желобок, сколько вышло из земли
function rings(l) {
  const { P, N } = l, out = [];
  for (let j = 0; j <= RINGS; j++) {
    const x = j / RINGS * 0.985, f = x * 24, i = Math.min(Math.floor(f), 23), u = f - i, p = (k) => [P[k * 4], P[k * 4 + 1], P[k * 4 + 2]], a = p(Math.max(i - 1, 0)), b = p(i), c = p(i + 1), d = p(Math.min(i + 2, 24));
    const o = [0, 1, 2].map((e) => 0.5 * (2 * b[e] + (c[e] - a[e]) * u + (2 * a[e] - 5 * b[e] + 4 * c[e] - d[e]) * u * u + (3 * b[e] - a[e] - 3 * c[e] + d[e]) * u * u * u));
    const dir = unit([0, 1, 2].map((e) => mix(c[e] - a[e], d[e] - b[e], u) + (e === 1 ? 1e-4 : 0))); let n = [0, 1, 2].map((e) => mix(N[i * 4 + e], N[i * 4 + 4 + e], u)); const q = dot(n, dir); n = unit(n.map((v, e) => v - dir[e] * q));
    const m = 1 - x, st = mix(N[i * 4 + 3], N[i * 4 + 7], u), w = l.w * Math.pow(m, mix(0.86, 0.76, st)) * mix(1, 1 - 0.16 * ss(0.7, 1, m), st);
    out.push({ o, dir, n, side: [dir[1] * n[2] - dir[2] * n[1], dir[2] * n[0] - dir[0] * n[2], dir[0] * n[1] - dir[1] * n[0]], w, th: w * mix(0.72, 0.33 + 0.12 * m, st), cc: 0.36 * st * (1 - 0.5 * m), al: mix(P[i * 4 + 3], P[i * 4 + 7], u), teeth: clamp((st - 0.72) * 5 - m * 0.8, 0, 1) * 0.55 * clamp(0.26 + 0.028 * l.L, 0.4, 0.92) });
  }
  return out;
}
const skin = (r) => { // точки поверхности: контур сечения и кончики зубчиков
  const at = (x, y) => [0, 1, 2].map((e) => r.o[e] + r.side[e] * x + r.n[e] * y), out = [];
  for (let q = 0; q < ARC; q++) { const c0 = Math.cos(q / ARC * TAU), c = Math.sign(c0) * Math.pow(Math.abs(c0), 0.85); out.push(at(r.w * c, r.th * Math.sin(q / ARC * TAU) * (1 - 0.32 * c * c) + r.cc * r.w * (c * c - 0.35))); }
  for (const s of [-1, 1]) out.push(at(s * (r.w * 0.985 + r.teeth), r.cc * r.w * 0.62)); return out;
};
// на какой глубине точка сидит внутри листа; far — для собственного листа: соседние сечения не считаем
function depth(R, p, from = -1) {
  let best = null, bd = Infinity, bi = 0; for (let k = 0; k < R.length; k++) { if (from >= 0 && Math.abs(k - from) < 12) continue; const o = R[k].o, e = (p[0] - o[0]) ** 2 + (p[1] - o[1]) ** 2 + (p[2] - o[2]) ** 2; if (e < bd) { bd = e; best = R[k]; bi = k; } }
  if (!best || best.w < 0.05 || best.al < 0 || bd > best.w * best.w * 1.4) return 0;
  const v = sub(p, best.o), x = dot(v, best.side) / best.w, al = dot(v, best.dir); if (Math.abs(x) >= 1 || (bi === 0 && al < 0) || (bi === R.length - 1 && al > 0)) return 0;
  return Math.max(0, Math.min(best.th * Math.sqrt(1 - x * x) * (1 - 0.32 * x * x) - Math.abs(dot(v, best.n) - best.cc * best.w * (x * x - 0.35)), best.w * (1 - Math.abs(x))));
}
const wall = (y) => { const v = clamp((y - 0.55) / 11, 0, 1); return 6.5 + 2 * Math.pow(v, 0.8) + 0.25 * Math.sin(v * 3.1); }; // стенка корзинки — как в index.html

// худшее по всем кадрам: { leaf, rim, soil, self }, у каждого — глубина, кто и когда
module.exports = function leaves(frames) {
  const worst = { leaf: { d: 0, who: '' }, rim: { d: 0, who: '' }, soil: { d: 0, who: '' }, self: { d: 0, who: '' } }, note = (k, d, who, t) => { if (d > worst[k].d) worst[k] = { d, who: who + ' на ' + t.toFixed(2) + ' с' }; };
  for (const { t, sk, leaves: LL } of frames) {
    const soil = (x, z) => { let h = 0; for (const l of LL) h += 1.5 * ss(-0.62, -0.05, l.d) * mix(1, 0.4, ss(0.3, 2.4, l.d)) * Math.exp(-((x - l.x) ** 2 + (z - l.z) ** 2) / (2.6 + 1.6 * ss(0, 1, l.d))); return 10.4 - 0.01 * (x * x + z * z) + 1.45 * (1 - Math.exp(-h / 1.45)); };
    const on = LL.map((l, i) => l.g > 0.02 ? { i, R: rings(l) } : null).filter(Boolean);
    for (const a of on) a.R.forEach((r, k) => {
      if (r.al < 0.15) return; const near = on.filter((b) => b !== a && b.R.some((q) => q.al >= 0 && Math.hypot(...sub(q.o, r.o)) < q.w + r.w + 0.6));
      for (const p of skin(r)) {
        const x = p[0] - sk * p[1] / 11, rad = Math.hypot(x, p[2]), top = p[1] < 12.6 ? soil(x, p[2]) : 0;
        note('rim', Math.max(0, 1 - Math.hypot((rad - 8.55) / 0.42, (p[1] - 11.45) / 0.72)) * 0.42, 'лист ' + a.i, t); if (p[1] > 1 && p[1] < 11.4) note('rim', rad - wall(p[1]) + 0.05, 'лист ' + a.i, t);
        if (p[1] < top) { if (r.al > 3.2 && rad < 8) note('soil', top - p[1], 'лист ' + a.i, t); continue; } // под землёй не видно
        for (const b of near) note('leaf', depth(b.R, p), 'листья ' + a.i + ' и ' + b.i, t); note('self', depth(a.R, p, k), 'лист ' + a.i, t);
      }
    });
  }
  return worst;
};
