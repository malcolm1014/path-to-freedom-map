// node make-keys.js — prints a new sender key pair. Never commit the private one.
const { publicKey, privateKey } = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
console.log('VAPID_PUBLIC =', Buffer.from(await crypto.subtle.exportKey('raw', publicKey)).toString('base64url'));
console.log('VAPID_PRIVATE =', (await crypto.subtle.exportKey('jwk', privateKey)).d);
