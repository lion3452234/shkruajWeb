// Gleiches Verfahren wie in der Android-App: ECDH (P-256), HKDF-SHA256, AES-256-GCM
const subtle = globalThis.crypto.subtle;
const text = new TextEncoder();
const PREFIX = 'sk1';

export function b64(bytes) {
  const data = new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < data.length; i += 0x8000) s += String.fromCharCode(...data.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function unb64(value) {
  const s = atob(String(value).replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** Neuer Schlüssel. Der private Teil kann nicht ausgelesen werden. */
export async function newProfile() {
  const pair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const raw = await subtle.exportKey('raw', pair.publicKey);
  return { privateKey: pair.privateKey, code: PREFIX + b64(raw) };
}

function publicKey(code) {
  if (!code.startsWith(PREFIX)) throw new Error('code');
  const point = unb64(code.slice(PREFIX.length));
  if (point.length !== 65 || point[0] !== 4) throw new Error('code');
  return subtle.importKey('raw', point, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
}

/** Prüft einen Freundescode und gibt ihn in einheitlicher Form zurück, sonst null. */
export async function parseCode(input) {
  try {
    const code = String(input).replace(/\s/g, '');
    await publicKey(code);
    return PREFIX + b64(unb64(code.slice(PREFIX.length)));
  } catch { return null; }
}

/** Kanal-ID, abgeleitet aus dem Freundescode. */
export async function channelId(code) {
  const hash = new Uint8Array(await subtle.digest('SHA-256', text.encode(code)));
  return [...hash.subarray(0, 16)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function hmac(key, data) {
  const k = await subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await subtle.sign('HMAC', k, data));
}

async function messageKey(privateKey, other, sender, recipient) {
  const shared = await subtle.deriveBits({ name: 'ECDH', public: await publicKey(other) }, privateKey, 256);
  const prk = await hmac(new Uint8Array(32), shared);
  const info = text.encode(`shkruaj-v1|${sender}|${recipient}`);
  const input = new Uint8Array(info.length + 1);
  input.set(info);
  input[info.length] = 1;
  return subtle.importKey('raw', await hmac(prk, input), 'AES-GCM', false, ['encrypt', 'decrypt']);
}

/** Verschlüsselt ein Paket an einen Freund. */
export async function seal(me, friend, secret) {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const key = await messageKey(me.privateKey, friend, me.code, friend);
  const data = await subtle.encrypt({ name: 'AES-GCM', iv }, key, text.encode(JSON.stringify(secret)));
  return JSON.stringify({ v: 3, k: me.code, iv: b64(iv), c: b64(data) });
}

/** Wirft, wenn das Paket verändert wurde oder nicht für uns ist. */
export async function open(me, body) {
  const envelope = JSON.parse(body);
  const code = await parseCode(envelope.k);
  if (!code || code === me.code) throw new Error('sender');
  const key = await messageKey(me.privateKey, code, code, me.code);
  const plain = await subtle.decrypt({ name: 'AES-GCM', iv: unb64(envelope.iv) }, key, unb64(envelope.c));
  return { code, data: JSON.parse(new TextDecoder().decode(plain)) };
}
