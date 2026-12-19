// node test.js (Node 22+): real SQL through node:sqlite, and an independent
// decryption of what the worker encrypts.
import assert from 'node:assert';
import fs from 'node:fs';
import nc from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import worker, { tick } from './worker.js';

const sql = new DatabaseSync(':memory:');
sql.exec(fs.readFileSync(new URL('schema.sql', import.meta.url), 'utf8'));
const stmt = (q, args = []) => ({ bind: (...a) => stmt(q, a), all: async () => ({ results: sql.prepare(q).all(...args) }),
  first: async () => sql.prepare(q).get(...args), run: async () => sql.prepare(q).run(...args) });
const DB = { prepare: q => stmt(q), batch: async list => { for (const s of list) await s.run(); } };
const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
const env = { DB, ALLOWED_ORIGIN: 'https://x.test', VAPID_SUBJECT: 'https://x.test/',
  VAPID_PUBLIC: Buffer.from(await crypto.subtle.exportKey('raw', keys.publicKey)).toString('base64url'),
  VAPID_PRIVATE: (await crypto.subtle.exportKey('jwk', keys.privateKey)).d };

const phone = nc.createECDH('prime256v1'); phone.generateKeys();
const auth = nc.randomBytes(16);
const read = body => {
  const salt = body.subarray(0, 16), as = body.subarray(21, 21 + body[20]), data = body.subarray(21 + body[20]);
  const h = (s, k, i, n) => Buffer.from(nc.hkdfSync('sha256', k, s, i, n));
  const ikm = h(auth, phone.computeSecret(as), Buffer.concat([Buffer.from('WebPush: info\0'), phone.getPublicKey(), as]), 32);
  const d = nc.createDecipheriv('aes-128-gcm', h(salt, ikm, 'Content-Encoding: aes128gcm\0', 16), h(salt, ikm, 'Content-Encoding: nonce\0', 12));
  d.setAuthTag(data.subarray(data.length - 16));
  return JSON.parse(Buffer.concat([d.update(data.subarray(0, -16)), d.final()]).subarray(0, -1));
};

const now = Math.floor(Date.now() / 1000);
const sub = { endpoint: 'https://fcm.googleapis.com/x/1', p256dh: phone.getPublicKey().toString('base64url'), auth: auth.toString('base64url') };
const msg = (at, title) => ({ at, until: at + 180, title, body: 'Toward town' });
const call = (method, body) => worker.fetch(new Request('https://w.test/sub', { method, body: JSON.stringify(body) }), env);
const count = () => sql.prepare('SELECT COUNT(*) AS n FROM subs').get().n;

assert.strictEqual((await call('PUT', { ...sub, endpoint: 'https://evil.test/x', items: [msg(now + 60, 'a')] })).status, 400);
assert.strictEqual((await call('PUT', { ...sub, items: [msg(now + 120, 'second'), msg(now + 60, 'first')] })).status, 204);

const got = [];
let status = 500;
const send = async (url, o) => { if (status < 300) got.push(read(Buffer.from(o.body)).title); return { status, ok: status < 300 }; };
await tick(env, now, send); assert.deepStrictEqual(got, [], 'nothing due yet');
await tick(env, now + 60, send); assert.strictEqual(count(), 1, 'failed send is kept');
status = 201;
await tick(env, now + 100, send); assert.deepStrictEqual(got, ['first'], 'retried');
await tick(env, now + 140, send); assert.deepStrictEqual(got, ['first', 'second'], 'in order, once each');
assert.strictEqual(count(), 0, 'empty list removed');

await call('PUT', { ...sub, items: [msg(now + 60, 'old')] });
await tick(env, now + 900, send); assert.strictEqual(got.length, 2, 'bus gone: not sent');
await call('PUT', { ...sub, items: [msg(now + 60, 'z')] });
status = 410; await tick(env, now + 60, send); assert.strictEqual(count(), 0, 'unsubscribed phone removed');
await call('PUT', { ...sub, items: [msg(now + 60, 'z')] });
await call('DELETE', { endpoint: sub.endpoint }); assert.strictEqual(count(), 0);
console.log('push server: all checks passed');
