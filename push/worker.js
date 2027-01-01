// «Kraken push» — Cloudflare Worker: уведомления и цифра на иконке приложения Kraken.
//
// Раз в 10 минут (cron) смотрит в закрытый репозиторий kraken-data на GitHub:
// Разбор раз в неделю, по понедельникам (решение владельца 01.01.2027, было: каждый день). В остальные дни сервер молчит.
// В понедельник:
//   • с 9:00 по Бали, если за сегодня ещё нет фото, — напоминание «Пора сфоткать Кракена» (один раз);
//   • с 11:50, как только появился days/<сегодня>.json, — «Разбор готов» и число невыполненных заданий на иконке (один раз);
//   • если к 14:00 разбора нет (кончились лимиты Claude, сбой) — «Разбор не пришёл» (один раз); пришёл в тот же день позже — «Разбор готов» как обычно.
// Пока на сегодня всё отправлено, в GitHub не ходит.
//
// Хранилище — KV (привязка KV): подписки устройств, ключ GitHub (присылает приложение при включении уведомлений,
// решение владельца 15.12.2026: тот же ключ, что в приложении), ключи VAPID (создаются сами при первом обращении),
// отметки «что сегодня уже отправлено». В репозитории ключей нет.
import { isSubscription, newVapidKeys, sendPush, vapidJwt } from './webpush.js';

const OWNER = 'maksimmartynov2000-spec';
const REPO = 'kraken-data';
const GH = `https://api.github.com/repos/${OWNER}/${REPO}`;
const ORIGINS = ['https://maksimmartynov2000-spec.github.io'];
export const SUBJECT = 'https://kraken-push.maksimmartynov2000.workers.dev';
const REVIEW_DAY = 1;              // понедельник: 0 — воскресенье … 6 — суббота
const REMIND_AT = 9 * 60;          // 9:00 по Бали — напоминание про фото
const ANALYSIS_AT = 11 * 60 + 50;  // разбор Claude — в 11:53, начинаем смотреть с 11:50
const MISSED_AT = 14 * 60;        // к 14:00 разбора нет — предупредить (решение владельца 19.12.2026)
const MAX_DEVICES = 6;

// ---------- время по Бали (UTC+8, без перевода часов) ----------
export function bali(now) {
  const d = new Date(now + 8 * 3600_000);
  return { date: d.toISOString().slice(0, 10), minutes: d.getUTCHours() * 60 + d.getUTCMinutes(), weekday: d.getUTCDay() };
}

// ---------- KV ----------
async function getJson(kv, key) {
  const raw = await kv.get(key, 'text');
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}
const putJson = (kv, key, v) => kv.put(key, JSON.stringify(v));

async function vapidKeys(kv) {
  const saved = await getJson(kv, 'vapid');
  if (saved && saved.publicKey && saved.privateJwk) return saved;
  const fresh = await newVapidKeys();
  await putJson(kv, 'vapid', fresh);
  return fresh;
}
// подпись — одна на службу push, обновляется раз в 12 часов (Apple: не чаще раза в час)
async function jwtFor(kv, keys, endpoint, now) {
  const aud = new URL(endpoint).origin;
  const saved = await getJson(kv, 'jwt:' + aud);
  if (saved && saved.exp * 1000 - now > 3600_000) return saved.jwt;
  const exp = Math.floor(now / 1000) + 12 * 3600;
  const jwt = await vapidJwt(keys, aud, exp, SUBJECT);
  await putJson(kv, 'jwt:' + aud, { jwt, exp });
  return jwt;
}

// ---------- GitHub ----------
async function gh(token, path, fetchFn, raw) {
  return fetchFn(GH + path, {
    headers: { authorization: 'Bearer ' + token, accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json', 'user-agent': 'kraken-push' },
  });
}
async function ghJson(token, path, fetchFn) {
  const r = await gh(token, path, fetchFn, true);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error('github ' + r.status);
  return JSON.parse(await r.text());
}
// последний разбор до этой даты: неделю назад или тот, что Claude сделал по просьбе между понедельниками
async function lastDay(token, date, fetchFn) {
  const list = (await ghJson(token, '/contents/days', fetchFn)) || [];
  const name = list.map((x) => x.name).filter((n) => /^\d{4}-\d\d-\d\d\.json$/.test(n) && n < date).sort().pop();
  return name ? ghJson(token, '/contents/days/' + name, fetchFn) : null;
}
// ключ подходит, если открывает kraken-data
async function tokenOk(kv, token, fetchFn) {
  if (typeof token !== 'string' || !/^(github_pat_|ghp_)[A-Za-z0-9_]{20,}$/.test(token)) return false;
  if (token === await kv.get('token', 'text')) return true;
  const r = await gh(token, '', fetchFn);
  return r.ok;
}

// ---------- рассылка ----------
const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
export const payloadOf = (m) => JSON.stringify({ t: cut(m.title, 120), b: cut(m.body, 600), ...(m.badge === undefined ? {} : { n: m.badge }), ...(m.tag ? { g: m.tag } : {}) });

async function sendAll(kv, msg, now, fetchFn, only) {
  const subs = (await getJson(kv, 'subs')) || {};
  const keys = await vapidKeys(kv);
  let sent = 0, gone = 0, failed = 0;
  for (const [device, x] of Object.entries(subs)) {
    if (only && device !== only) continue;
    try {
      const jwt = await jwtFor(kv, keys, x.sub.endpoint, now);
      const r = await sendPush(x.sub, payloadOf(msg), { publicKey: keys.publicKey, jwt }, { ttl: 6 * 3600, urgency: 'high', topic: msg.tag }, fetchFn);
      if (r.gone) { delete subs[device]; gone++; } else if (r.status >= 200 && r.status < 300) sent++; else failed++;
    } catch { failed++; }
  }
  if (gone) await putJson(kv, 'subs', subs);
  return { sent, gone, failed };
}

// то, что делает cron; now и fetchFn — снаружи, чтобы проверять
export async function tick(kv, now, fetchFn) {
  const { date, minutes, weekday } = bali(now);
  if (weekday !== REVIEW_DAY) return { skip: true };
  const st = (await getJson(kv, 'state')) || {};
  const wantRemind = st.reminded !== date && minutes >= REMIND_AT && minutes < ANALYSIS_AT + 3;
  const wantAnalysis = st.notified !== date && minutes >= ANALYSIS_AT;
  if (!wantRemind && !wantAnalysis) return { skip: true };
  const subs = (await getJson(kv, 'subs')) || {};
  const token = await kv.get('token', 'text');
  if (!token || !Object.keys(subs).length) return { skip: true };
  const out = {};

  if (wantAnalysis) {
    const day = await ghJson(token, `/contents/days/${date}.json`, fetchFn);
    if (day) {
      const checks = (await ghJson(token, `/contents/checks/${date}.json`, fetchFn)) || {};
      const done = checks.done || {};
      const left = (day.tasks || []).filter((t) => !done[t.id]);
      const head = day.statusText || 'Разбор готов';
      const body = left.length ? `${head}. Заданий: ${left.length} — первое: ${left[0].title}` : `${head}. Заданий на неделю нет.`;
      out.analysis = await sendAll(kv, { title: 'Кракен: разбор готов', body, badge: left.length, tag: 'analysis' }, now, fetchFn);
      st.notified = date;
      st.reminded = date;   // разбор пришёл — напоминание уже ни к чему
    } else if (minutes >= MISSED_AT && st.missed !== date) {
      out.missed = await sendAll(kv, { title: 'Кракен: разбор не пришёл', body: 'Сегодня разбора нет — в приложении остались задания прошлого разбора. Напишите Claude в чат Кракена: «сделай разбор».', tag: 'analysis' }, now, fetchFn);
      st.missed = date;
    }
  }
  if (wantRemind && st.reminded !== date) {
    const r = await gh(token, `/contents/photos/${date}`, fetchFn);
    if (r.status === 404) {
      const prev = await lastDay(token, date, fetchFn).catch(() => null);
      const what = prev && prev.nextPhotos ? ' ' + prev.nextPhotos : ' Общий вид сбоку и сверху при дневном свете.';
      out.remind = await sendAll(kv, { title: 'Пора сфоткать Кракена', body: 'Claude посмотрит фото в 11:53.' + what, tag: 'photo' }, now, fetchFn);
    } else if (!r.ok) throw new Error('github ' + r.status);
    st.reminded = date;
  }
  await putJson(kv, 'state', st);
  return out;
}

// ---------- запросы приложения ----------
function cors(req) {
  const o = req.headers.get('origin');
  return {
    'access-control-allow-origin': o && ORIGINS.includes(o) ? o : ORIGINS[0],
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'content-type',
    'access-control-max-age': '86400',
    vary: 'origin',
  };
}
const json = (req, status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...cors(req) } });
const isDevice = (d) => typeof d === 'string' && /^[A-Za-z0-9_-]{6,64}$/.test(d);

export async function handle(req, kv, now, fetchFn) {
  const url = new URL(req.url);
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });
  if (req.method === 'GET' && url.pathname === '/api/key') return json(req, 200, { publicKey: (await vapidKeys(kv)).publicKey });
  if (req.method === 'GET' && url.pathname === '/') return new Response('Kraken push', { headers: { 'content-type': 'text/plain; charset=utf-8' } });
  if (req.method !== 'POST' || !url.pathname.startsWith('/api/')) return json(req, 404, { error: 'not found' });
  let body;
  try { body = await req.json(); } catch { return json(req, 400, { error: 'bad json' }); }
  if (!isDevice(body.device)) return json(req, 400, { error: 'device' });
  if (!(await tokenOk(kv, body.token, fetchFn))) return json(req, 401, { error: 'token' });
  const subs = (await getJson(kv, 'subs')) || {};

  if (url.pathname === '/api/subscribe') {
    if (!isSubscription(body.sub)) return json(req, 400, { error: 'subscription' });
    subs[body.device] = { sub: { endpoint: body.sub.endpoint, keys: { p256dh: body.sub.keys.p256dh, auth: body.sub.keys.auth } }, at: now };
    const ids = Object.keys(subs).sort((a, b) => subs[b].at - subs[a].at);
    for (const id of ids.slice(MAX_DEVICES)) delete subs[id];
    await putJson(kv, 'subs', subs);
    await kv.put('token', body.token);
    return json(req, 200, { ok: true, devices: Object.keys(subs).length });
  }
  if (url.pathname === '/api/unsubscribe') {
    delete subs[body.device];
    await putJson(kv, 'subs', subs);
    return json(req, 200, { ok: true });
  }
  if (url.pathname === '/api/status') return json(req, 200, { here: !!subs[body.device], devices: Object.keys(subs).length });
  if (url.pathname === '/api/test') {
    if (!subs[body.device]) return json(req, 404, { error: 'not subscribed' });
    const r = await sendAll(kv, { title: 'Kraken: проверка', body: 'Уведомления работают. Напомню про фото в понедельник в 9:00 и скажу, когда разбор готов.', tag: 'test' }, now, fetchFn, body.device);
    return json(req, 200, { ok: r.sent === 1, ...r });
  }
  return json(req, 404, { error: 'not found' });
}

export default {
  fetch: (req, env) => handle(req, env.KV, Date.now(), (...a) => fetch(...a)),
  scheduled: (ev, env, ctx) => ctx.waitUntil(tick(env.KV, Date.now(), (...a) => fetch(...a)).catch((e) => console.log('tick', String(e)))),
};
