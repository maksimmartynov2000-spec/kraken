// Проверка сервера уведомлений: node push/test.mjs
// Шифрование — по примеру из RFC 8291 байт в байт; подпись VAPID; рассылка по расписанию с подменённым GitHub
// и службой push (уведомления расшифровываются ключом «устройства» и сверяются).
import { b64uDecode, b64uEncode, encryptPayload, isPushEndpoint, isSubscription, newVapidKeys, vapidJwt } from './webpush.js';
import { bali, handle, tick } from './worker.js';

let fails = 0;
const ok = (c, what) => { console.log((c ? '  ✓ ' : '  ✗ ') + what); if (!c) fails++; };
const te = new TextEncoder(), td = new TextDecoder();

// ---------- шифрование ----------
console.log('Шифрование и подпись:');
const RFC = {
  plaintext: 'When I grow up, I want to be a watermelon',
  asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  asPublic: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  uaPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  message: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
};
async function pairFromRaw(priv, pub) {
  const p = b64uDecode(pub);
  const jwk = { kty: 'EC', crv: 'P-256', d: priv, x: b64uEncode(p.slice(1, 33)), y: b64uEncode(p.slice(33, 65)), ext: true };
  return {
    privateKey: await crypto.subtle.importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']),
    publicKey: await crypto.subtle.importKey('raw', p, { name: 'ECDH', namedCurve: 'P-256' }, true, []),
  };
}
{
  const asKeys = await pairFromRaw(RFC.asPrivate, RFC.asPublic);
  const out = await encryptPayload({ endpoint: 'https://web.push.apple.com/x', keys: { p256dh: RFC.uaPublic, auth: RFC.auth } }, te.encode(RFC.plaintext), { asKeys, salt: b64uDecode(RFC.salt) });
  ok(b64uEncode(out) === RFC.message, 'пример из RFC 8291 — байт в байт');
  const keys = await newVapidKeys();
  const jwt = await vapidJwt(keys, 'https://web.push.apple.com', 1800000000, 'https://kraken.example');
  const [h, c, s] = jwt.split('.');
  const pub = await crypto.subtle.importKey('raw', b64uDecode(keys.publicKey), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  ok(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, b64uDecode(s), te.encode(`${h}.${c}`)), 'подпись VAPID проверяется открытым ключом');
  ok(JSON.parse(td.decode(b64uDecode(c))).aud === 'https://web.push.apple.com', 'в подписи — адрес службы');
  ok(isPushEndpoint('https://web.push.apple.com/abc') && !isPushEndpoint('https://evil.example/web.push.apple.com') && !isPushEndpoint('https://push.apple.com.evil.example/x'), 'слать можно только в службы push');
}

// ---------- «устройство»: ключи и расшифровка (как это делает iPhone) ----------
async function device() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const p256dh = b64uEncode(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
  const auth = b64uEncode(crypto.getRandomValues(new Uint8Array(16)));
  return { pair, sub: { endpoint: 'https://web.push.apple.com/dev' + Math.random().toString(36).slice(2, 8), keys: { p256dh, auth } } };
}
async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, len * 8));
}
async function decrypt(dev, body) {
  const salt = body.slice(0, 16), idlen = body[20], asPub = body.slice(21, 21 + idlen), ct = body.slice(21 + idlen);
  const asKey = await crypto.subtle.importKey('raw', asPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: asKey }, dev.pair.privateKey, 256));
  const ua = b64uDecode(dev.sub.keys.p256dh);
  const info = new Uint8Array([...te.encode('WebPush: info\0'), ...ua, ...asPub]);
  const ikm = await hkdf(b64uDecode(dev.sub.keys.auth), ecdh, info, 32);
  const cek = await hkdf(salt, ikm, te.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, te.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, key, ct));
  return JSON.parse(td.decode(plain.slice(0, plain.lastIndexOf(2))));
}

// ---------- подменённые KV, GitHub и служба push ----------
const TOKEN = 'github_pat_TESTTOKEN_1234567890abcdefXYZ';
function world() {
  const kv = new Map();
  const W = {
    kv: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, v); }, delete: async (k) => { kv.delete(k); } },
    files: new Map(), pushes: [], gh: 0, goneEndpoints: new Set(),
  };
  W.fetch = async (url, init) => {
    init = init || {};
    const u = new URL(url);
    if (u.hostname === 'api.github.com') {
      W.gh++;
      if ((init.headers || {}).authorization !== 'Bearer ' + TOKEN) return new Response('{}', { status: 401 });
      const p = u.pathname.replace('/repos/maksimmartynov2000-spec/kraken-data', '');
      if (p === '') return new Response('{"private":true}', { status: 200 });
      const m = p.match(/^\/contents\/(.+)$/);
      if (m) {
        if (W.files.has(m[1])) return new Response(W.files.get(m[1]), { status: 200 });
        const dir = [...W.files.keys()].filter((k) => k.startsWith(m[1] + '/'));
        return dir.length ? new Response(JSON.stringify(dir.map((k) => ({ name: k.slice(m[1].length + 1).split('/')[0] }))), { status: 200 }) : new Response('{}', { status: 404 });
      }
      return new Response('{}', { status: 404 });
    }
    if (u.hostname.endsWith('push.apple.com')) {
      W.pushes.push({ endpoint: url, headers: init.headers, body: init.body });
      return new Response(null, { status: W.goneEndpoints.has(url) ? 410 : 201 });
    }
    throw new Error('unexpected ' + url);
  };
  W.req = (path, body, method) => new Request('https://kraken-push.example' + path, { method: method || 'POST', headers: { origin: 'https://maksimmartynov2000-spec.github.io', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return W;
}
// момент времени: дата и время по Бали
const at = (date, hm) => Date.parse(`${date}T${hm}:00+08:00`);

console.log('Подписка:');
const W = world();
const D1 = await device(), D2 = await device();
{
  let r = await handle(W.req('/api/key', null, 'GET'), W.kv, at('2026-12-16', '08:00'), W.fetch);
  const key = (await r.json()).publicKey;
  ok(b64uDecode(key).length === 65, 'открытый ключ сервера — 65 байт');
  r = await handle(W.req('/api/key', null, 'GET'), W.kv, at('2026-12-16', '08:00'), W.fetch);
  ok((await r.json()).publicKey === key, 'ключ не меняется');
  r = await handle(W.req('/api/subscribe', { device: 'iphone01', token: 'github_pat_WRONG_1234567890abcdefXYZ', sub: D1.sub }), W.kv, 0, W.fetch);
  ok(r.status === 401, 'чужой ключ GitHub — отказ');
  r = await handle(W.req('/api/subscribe', { device: 'iphone01', token: TOKEN, sub: { endpoint: 'https://evil.example/x', keys: D1.sub.keys } }), W.kv, 0, W.fetch);
  ok(r.status === 400, 'подписка не на службу push — отказ');
  r = await handle(W.req('/api/subscribe', { device: 'iphone01', token: TOKEN, sub: D1.sub }), W.kv, 1, W.fetch);
  ok(r.status === 200 && r.headers.get('access-control-allow-origin') === 'https://maksimmartynov2000-spec.github.io', 'iPhone подписался, CORS для сайта');
  r = await handle(W.req('/api/subscribe', { device: 'ipad0001', token: TOKEN, sub: D2.sub }), W.kv, 2, W.fetch);
  ok((await r.json()).devices === 2, 'iPad подписался — устройств два');
  r = await handle(W.req('/api/test', { device: 'iphone01', token: TOKEN }), W.kv, at('2026-12-16', '08:00'), W.fetch);
  const j = await r.json();
  ok(j.ok && W.pushes.length === 1 && W.pushes[0].endpoint === D1.sub.endpoint, 'тестовое уведомление — только этому устройству');
  const msg = await decrypt(D1, W.pushes[0].body);
  ok(msg.t === 'Kraken: проверка' && msg.n === undefined, 'устройство расшифровало: «Kraken: проверка», цифру не трогает');
  ok(/^vapid t=.+, k=.+/.test(W.pushes[0].headers.authorization) && W.pushes[0].headers['content-encoding'] === 'aes128gcm', 'заголовки: подпись VAPID и aes128gcm');
  W.pushes.length = 0;
}

console.log('Расписание:');
{
  const day = '2026-12-21';   // понедельник
  W.files.set('days/2026-12-13.json', JSON.stringify({ nextPhotos: 'Старое.' }));
  W.files.set('days/2026-12-16.json', JSON.stringify({ nextPhotos: 'Корни крупно.' }));
  W.gh = 0;
  let r = await tick(W.kv, at(day, '08:50'), W.fetch);
  ok(r.skip && W.gh === 0 && !W.pushes.length, '8:50 — ничего, в GitHub не ходит');
  r = await tick(W.kv, at(day, '09:00'), W.fetch);
  ok(W.pushes.length === 2, '9:00, фото нет — напоминание на оба устройства');
  let m = await decrypt(D1, W.pushes[0].body);
  ok(m.t === 'Пора сфоткать Кракена' && /Корни крупно/.test(m.b) && m.g === 'photo', 'текст напоминания — с тем, что просил Claude в последнем разборе, хоть он и был не вчера');
  W.pushes.length = 0; W.gh = 0;
  r = await tick(W.kv, at(day, '09:10'), W.fetch);
  ok(r.skip && W.gh === 0 && !W.pushes.length, '9:10 — повторно не напоминает и в GitHub не ходит');
  r = await tick(W.kv, at(day, '11:50'), W.fetch);
  ok(!W.pushes.length, '11:50 — разбора ещё нет, тихо');
  W.files.set(`days/${day}.json`, JSON.stringify({ statusText: 'Корни сохнут', tasks: [{ id: 'a', title: 'Посадить в грунт' }, { id: 'b', title: 'Сфоткать лист' }, { id: 'c', title: 'Не поливать' }] }));
  W.files.set(`checks/${day}.json`, JSON.stringify({ done: { b: 'x' } }));
  r = await tick(W.kv, at(day, '12:00'), W.fetch);
  ok(W.pushes.length === 2, '12:00 — разбор появился, уведомление на оба устройства');
  m = await decrypt(D2, W.pushes[1].body);
  ok(m.t === 'Кракен: разбор готов' && m.n === 2 && /Заданий: 2 — первое: Посадить в грунт/.test(m.b), 'текст и цифра на иконке: 2 невыполненных (одно уже отмечено)');
  W.pushes.length = 0; W.gh = 0;
  r = await tick(W.kv, at(day, '12:10'), W.fetch);
  ok(r.skip && !W.pushes.length && W.gh === 0, 'повторно не шлёт');
  r = await tick(W.kv, at(day, '23:50'), W.fetch);
  ok(r.skip, 'вечером тихо');
  // остальные дни недели: фото нет, разбора нет — ни напоминания, ни «разбор не пришёл», в GitHub не ходит
  W.pushes.length = 0; W.gh = 0;
  for (const d of ['2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25', '2026-12-26', '2026-12-27']) for (const hm of ['00:00', '09:00', '11:50', '12:30', '14:00', '23:50']) await tick(W.kv, at(d, hm), W.fetch);
  ok(!W.pushes.length && W.gh === 0, 'вторник — воскресенье: тихо, в GitHub не ходит');
  // следующий понедельник: фото уже есть к 9:00 — напоминания нет
  const d2 = '2026-12-28';
  W.files.set(`photos/${d2}/085000-abcd.jpg`, 'jpg');
  r = await tick(W.kv, at(d2, '09:00'), W.fetch);
  ok(!W.pushes.length, 'фото к 9:00 уже есть — напоминания нет');
  // к 14:00 разбора нет — одно предупреждение, без цифры на иконке
  W.pushes.length = 0;
  r = await tick(W.kv, at(d2, '13:50'), W.fetch);
  ok(!W.pushes.length, '13:50 — разбора нет, ещё тихо');
  r = await tick(W.kv, at(d2, '14:00'), W.fetch);
  m = W.pushes.length ? await decrypt(D1, W.pushes[0].body) : {};
  ok(W.pushes.length === 2 && m.t === 'Кракен: разбор не пришёл' && /сделай разбор/.test(m.b) && m.n === undefined && m.g === 'analysis', '14:00, разбора нет — «разбор не пришёл» на оба устройства, цифру не трогает');
  W.pushes.length = 0;
  r = await tick(W.kv, at(d2, '14:10'), W.fetch);
  ok(!W.pushes.length, 'предупреждение — один раз');
  // разбор запоздал до 15:00 — уведомление всё равно придёт
  W.files.set(`days/${d2}.json`, JSON.stringify({ statusText: 'Посажен', tasks: [] }));
  W.goneEndpoints.add(D2.sub.endpoint);
  r = await tick(W.kv, at(d2, '15:00'), W.fetch);
  m = await decrypt(D1, W.pushes[0].body);
  ok(m.n === 0 && /Заданий на неделю нет/.test(m.b), 'разбор без заданий — цифра 0 (иконка очищается)');
  ok(r.analysis.gone === 1 && Object.keys(JSON.parse(await W.kv.get('subs'))).length === 1, 'удалённое устройство (410) забыто');
  ok(bali(at('2026-12-31', '23:59')).date === '2026-12-31' && bali(at('2027-01-01', '00:00')).date === '2027-01-01', 'дата по Бали на стыке суток');
  ok(bali(at('2027-01-03', '23:59')).weekday === 0 && bali(at('2027-01-04', '00:00')).weekday === 1 && bali(at('2027-01-04', '23:59')).weekday === 1 && bali(at('2027-01-05', '00:00')).weekday === 2, 'понедельник — по времени Бали, а не по UTC');
}

console.log('Отписка:');
{
  const r = await handle(W.req('/api/unsubscribe', { device: 'iphone01', token: TOKEN }), W.kv, 0, W.fetch);
  ok(r.status === 200 && Object.keys(JSON.parse(await W.kv.get('subs'))).length === 0, 'устройство отписалось');
  W.pushes.length = 0;
  const t = await tick(W.kv, at('2027-01-04', '09:00'), W.fetch);
  ok(t.skip && !W.pushes.length, 'подписок нет — ничего не шлёт');
}

console.log(fails ? `\nНе прошло: ${fails}` : '\nВсё прошло.');
process.exit(fails ? 1 : 0);
