import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { verifyPlaidWebhook } from '../src/webhook.js';

const { publicKey, privateKey } = await generateKeyPair('ES256', { extractable: true });
const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256', expired_at: null };
const other = await generateKeyPair('ES256', { extractable: true });
const otherJwk = { ...(await exportJWK(other.publicKey)), kid: 'k1', alg: 'ES256', expired_at: null };

const body = JSON.stringify({ webhook_type: 'TRANSACTIONS', webhook_code: 'SYNC_UPDATES_AVAILABLE', item_id: 'item1' });
const sha = (s) => createHash('sha256').update(s).digest('hex');

async function sign({ rawBody = body, iat = Math.floor(Date.now() / 1000) } = {}) {
  return new SignJWT({ request_body_sha256: sha(rawBody) })
    .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
    .setIssuedAt(iat)
    .sign(privateKey);
}

test('a correctly signed fresh webhook is accepted', async () => {
  assert.equal(await verifyPlaidWebhook({ jwt: await sign(), rawBody: body, getKey: async () => jwk }), true);
});

test('a webhook whose body was changed is rejected', async () => {
  assert.equal(await verifyPlaidWebhook({ jwt: await sign(), rawBody: body.replace('item1', 'item2'), getKey: async () => jwk }), false);
});

test('a webhook signed more than 5 minutes ago is rejected', async () => {
  const jwt = await sign({ iat: Math.floor(Date.now() / 1000) - 600 });
  assert.equal(await verifyPlaidWebhook({ jwt, rawBody: body, getKey: async () => jwk }), false);
});

test('a webhook signed with another key is rejected', async () => {
  assert.equal(await verifyPlaidWebhook({ jwt: await sign(), rawBody: body, getKey: async () => otherJwk }), false);
});

test('a missing signature header is rejected', async () => {
  assert.equal(await verifyPlaidWebhook({ jwt: undefined, rawBody: body, getKey: async () => jwk }), false);
});
