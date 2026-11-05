import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPair, exportPKCS8, jwtVerify } from 'jose';
import { createTokenSource } from '../src/google-auth.js';

const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true });
const serviceAccount = JSON.stringify({
  client_email: 'bank@p1.iam.gserviceaccount.com',
  private_key: await exportPKCS8(privateKey),
  private_key_id: 'kid1',
});

test('a service-account token is fetched once and reused until it nearly expires', async () => {
  const calls = [];
  let now = 1_800_000_000_000;
  const fetch = async (url, init) => {
    calls.push({ url, body: new URLSearchParams(init.body) });
    return new Response(JSON.stringify({ access_token: `at${calls.length}`, expires_in: 3600 }), { status: 200 });
  };
  const token = createTokenSource(serviceAccount, { fetch, now: () => now });
  assert.equal(await token(), 'at1');
  assert.equal(await token(), 'at1');
  now += 3_570_000;
  assert.equal(await token(), 'at2');

  assert.equal(calls[0].url, 'https://oauth2.googleapis.com/token');
  assert.equal(calls[0].body.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
  const { payload } = await jwtVerify(calls[0].body.get('assertion'), publicKey, {
    issuer: 'bank@p1.iam.gserviceaccount.com', audience: 'https://oauth2.googleapis.com/token', currentDate: new Date(1_800_000_000_000),
  });
  assert.equal(payload.scope, 'https://www.googleapis.com/auth/datastore');
});

test('a missing service account only fails when a token is actually needed', async () => {
  const token = createTokenSource(undefined, { fetch: async () => { throw new Error('no fetch expected'); } });
  await assert.rejects(token(), /FIREBASE_SERVICE_ACCOUNT/);
});
