// Web Push (RFC 8030): шифрование содержимого (RFC 8291, aes128gcm) и подпись сервера VAPID (RFC 8292).
// Только WebCrypto, без библиотек. Перенесено из «Журнала» (zhurnal/app/src/worker/webpush.ts) без изменений по сути.
// Apple: подпись — не чаще раза в час, содержимое — до 4 КБ, каждый push обязан показать уведомление.

const enc = new TextEncoder();
const utf8 = (s) => new Uint8Array(enc.encode(s));

export function b64uEncode(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64uDecode(s) {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  const out = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i);
  return out;
}

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

async function hkdf(salt, ikm, info, length) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8));
}

// Куда можно слать push: службы Apple, Google и Mozilla, только https.
export function isPushEndpoint(endpoint) {
  try {
    const u = new URL(endpoint);
    return u.protocol === 'https:' && (/(^|\.)push\.apple\.com$/.test(u.hostname) || u.hostname === 'fcm.googleapis.com' || /(^|\.)push\.services\.mozilla\.com$/.test(u.hostname));
  } catch { return false; }
}

export function isSubscription(s) {
  if (!s || typeof s.endpoint !== 'string' || !isPushEndpoint(s.endpoint) || typeof s.keys !== 'object' || s.keys === null) return false;
  try { return b64uDecode(s.keys.p256dh).length === 65 && b64uDecode(s.keys.auth).length === 16; } catch { return false; }
}

// Зашифровать сообщение для подписки (одна запись aes128gcm). fixed — ключ и соль для сверки с примером из RFC.
export async function encryptPayload(sub, plaintext, fixed) {
  const uaPublic = b64uDecode(sub.keys.p256dh);
  const auth = b64uDecode(sub.keys.auth);
  const as = fixed ? fixed.asKeys : await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, as.privateKey, 256));
  const ikm = await hkdf(auth, ecdh, concat(utf8('WebPush: info\0'), uaPublic, asPublic), 32);
  const salt = fixed ? fixed.salt : crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, utf8('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, utf8('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, concat(plaintext, new Uint8Array([2]))));
  const header = new Uint8Array(16 + 4 + 1 + asPublic.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = asPublic.length;
  header.set(asPublic, 21);
  return concat(header, cipher);
}

// ---------- VAPID ----------
export async function newVapidKeys() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const publicKey = b64uEncode(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
  const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  return { publicKey, privateJwk };
}

export async function vapidJwt(keys, audience, exp, subject) {
  const head = b64uEncode(utf8(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64uEncode(utf8(JSON.stringify({ aud: audience, exp, sub: subject })));
  const key = await crypto.subtle.importKey('jwk', keys.privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, utf8(`${head}.${claims}`)));
  return `${head}.${claims}.${b64uEncode(sig)}`;
}

// Отправить одно уведомление на одно устройство. gone — подписки больше нет, её надо забыть.
export async function sendPush(sub, payload, auth, opts, fetchFn) {
  const body = await encryptPayload(sub, utf8(payload));
  const res = await fetchFn(sub.endpoint, {
    method: 'POST',
    headers: {
      'content-encoding': 'aes128gcm',
      'content-type': 'application/octet-stream',
      ttl: String(opts.ttl),
      urgency: opts.urgency || 'normal',
      ...(opts.topic ? { topic: opts.topic } : {}),
      authorization: `vapid t=${auth.jwt}, k=${auth.publicKey}`,
    },
    body,
  });
  return { status: res.status, gone: res.status === 404 || res.status === 410 };
}
