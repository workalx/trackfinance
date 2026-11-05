import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPair, exportJWK, SignJWT, createLocalJWKSet } from 'jose';
import { verifyIdToken } from '../src/firebase-auth.js';

const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true });
const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' }] });
const projectId = 'trackfinance-505602';

function idToken({ aud = projectId, iss = `https://securetoken.google.com/${projectId}`, sub = 'user-1', exp = '1h' } = {}) {
  return new SignJWT({ auth_time: Math.floor(Date.now() / 1000) - 10 })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(iss).setAudience(aud).setSubject(sub).setIssuedAt().setExpirationTime(exp)
    .sign(privateKey);
}

test('a valid Firebase ID token yields the user id', async () => {
  assert.equal(await verifyIdToken(await idToken(), { projectId, jwks }), 'user-1');
});

test('a token for another Firebase project is rejected', async () => {
  await assert.rejects(verifyIdToken(await idToken({ aud: 'other-project' }), { projectId, jwks }));
});

test('a token from another issuer is rejected', async () => {
  await assert.rejects(verifyIdToken(await idToken({ iss: 'https://evil.example' }), { projectId, jwks }));
});

test('an expired token is rejected', async () => {
  await assert.rejects(verifyIdToken(await idToken({ exp: Math.floor(Date.now() / 1000) - 60 }), { projectId, jwks }));
});

test('a token without a subject is rejected', async () => {
  await assert.rejects(verifyIdToken(await idToken({ sub: '' }), { projectId, jwks }));
});
