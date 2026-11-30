import { webcrypto } from 'node:crypto';

const keys = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const jwk = await webcrypto.subtle.exportKey('jwk', keys.publicKey);
const privateJwk = await webcrypto.subtle.exportKey('jwk', keys.privateKey);
const publicKey = Buffer.concat([
  Buffer.from([4]),
  Buffer.from(jwk.x, 'base64url'),
  Buffer.from(jwk.y, 'base64url'),
]).toString('base64url');

console.log(`VAPID_PUBLIC_KEY=${publicKey}`);
console.log(`VAPID_PRIVATE_KEY=${privateJwk.d}`);
console.log('Keep VAPID_PRIVATE_KEY secret; add only the public key to Worker variables.');
