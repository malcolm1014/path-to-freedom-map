/* Bus buzz sender: a Cloudflare Worker + D1, woken every minute.
   It knows nothing about buses. Each phone uploads its own list of upcoming
   messages for one stop; this stores the list and sends each when due.
   A message is removed only after the push service accepts it (or its bus
   has gone), so a failed send is retried the next minute.
   Web Push encryption: RFC 8291 (aes128gcm). Sender identity: RFC 8292 (VAPID). */
const PUSH_HOSTS = /(^|\.)(fcm\.googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)$/;
const MAX_ITEMS = 120, MAX_SUBS = 2000;
const PER_TICK = 20; // free plan: 10 ms CPU and 50 subrequests per wake-up

const enc = new TextEncoder();
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const cat = (...a) => { const out = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { out.set(x, i); i += x.length; } return out; };

async function hkdf(salt, ikm, info, bytes) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, bytes * 8));
}

export async function encrypt(sub, text) {
  const uaPublic = unb64u(sub.p256dh), auth = unb64u(sub.auth);
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, pair.privateKey, 256));
  const ikm = await hkdf(auth, shared, cat(enc.encode('WebPush: info\0'), uaPublic, asPublic), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, cat(enc.encode(text), new Uint8Array([2]))));
  return cat(salt, new Uint8Array([0, 0, 16, 0, asPublic.length]), asPublic, sealed);
}

async function vapid(env, origin, now) {
  const pub = unb64u(env.VAPID_PUBLIC);
  const key = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', d: env.VAPID_PRIVATE,
    x: b64u(pub.slice(1, 33)), y: b64u(pub.slice(33)) }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const part = o => b64u(enc.encode(JSON.stringify(o)));
  const unsigned = part({ typ: 'JWT', alg: 'ES256' }) + '.' + part({ aud: origin, exp: now + 3600, sub: env.VAPID_SUBJECT });
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(unsigned));
  return `vapid t=${unsigned}.${b64u(sig)}, k=${env.VAPID_PUBLIC}`;
}

/* Sends everything due. Times are in epoch seconds. */
export async function tick(env, now, send = fetch) {
  const { results } = await env.DB.prepare('SELECT * FROM subs WHERE next_at <= ? ORDER BY next_at LIMIT ?').bind(now, PER_TICK).all();
  const writes = [], tokens = new Map();
  let budget = PER_TICK;
  for (const row of results) {
    let queue = JSON.parse(row.queue).filter(m => m.until > now); // bus already gone
    let gone = false;
    while (budget > 0 && queue.length && queue[0].at <= now) {
      budget--;
      const m = queue[0];
      try {
        const origin = new URL(row.endpoint).origin;
        if (!tokens.has(origin)) tokens.set(origin, await vapid(env, origin, now));
        const res = await send(row.endpoint, { method: 'POST', body: await encrypt(row, JSON.stringify({ title: m.title, body: m.body })),
          headers: { Authorization: tokens.get(origin), 'Content-Encoding': 'aes128gcm', TTL: String(m.until - now), Urgency: 'high' } });
        if (res.status === 404 || res.status === 410) { gone = true; break; } // unsubscribed
        if (!res.ok) break; // keep it, retry next minute
        queue.shift();
      } catch (e) { break; }
    }
    writes.push(gone || !queue.length
      ? env.DB.prepare('DELETE FROM subs WHERE id = ?').bind(row.id)
      // queue = ? guards against overwriting a list the phone replaced meanwhile
      : env.DB.prepare('UPDATE subs SET queue = ?, next_at = ? WHERE id = ? AND queue = ?')
          .bind(JSON.stringify(queue), Math.max(queue[0].at, now + 30), row.id, row.queue));
  }
  if (writes.length) await env.DB.batch(writes);
}

export default {
  async scheduled(event, env) { await tick(env, Math.floor(Date.now() / 1000)); },

  async fetch(request, env) {
    const cors = { 'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN, 'Access-Control-Allow-Methods': 'PUT, DELETE', 'Access-Control-Allow-Headers': 'Content-Type' };
    const reply = (status, text = '') => new Response(text || null, { status, headers: cors });
    if (request.method === 'OPTIONS') return reply(204);
    if (new URL(request.url).pathname !== '/sub' || !['PUT', 'DELETE'].includes(request.method)) return reply(404);
    let body, host;
    try {
      const text = await request.text();
      if (text.length > 100000) return reply(413);
      body = JSON.parse(text);
      const url = new URL(body.endpoint);
      host = url.protocol === 'https:' && url.hostname;
    } catch (e) { return reply(400); }
    if (!host || !PUSH_HOSTS.test(host)) return reply(400, 'not a push service');
    const id = b64u(await crypto.subtle.digest('SHA-256', enc.encode(body.endpoint)));
    if (request.method === 'DELETE') { await env.DB.prepare('DELETE FROM subs WHERE id = ?').bind(id).run(); return reply(204); }

    const now = Math.floor(Date.now() / 1000), str = (s, n) => typeof s === 'string' && s.length > 0 && s.length <= n;
    const items = Array.isArray(body.items) && body.items.length <= MAX_ITEMS && body.items;
    if (!items || !str(body.p256dh, 100) || !str(body.auth, 40) || !items.every(m => m && Number.isInteger(m.at) && Number.isInteger(m.until) &&
      m.until > m.at && m.until < now + 15 * 86400 && str(m.title, 120) && str(m.body, 600))) return reply(400);
    const queue = items.filter(m => m.until > now).map(({ at, until, title, body }) => ({ at, until, title, body })).sort((a, b) => a.at - b.at);
    if (!queue.length) return reply(400, 'nothing upcoming');
    const { n } = await env.DB.prepare('SELECT COUNT(*) AS n FROM subs WHERE id != ?').bind(id).first();
    if (n >= MAX_SUBS) return reply(503, 'full');
    await env.DB.prepare('INSERT OR REPLACE INTO subs (id, endpoint, p256dh, auth, queue, next_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(id, body.endpoint, body.p256dh, body.auth, JSON.stringify(queue), queue[0].at).run();
    return reply(204);
  },
};
