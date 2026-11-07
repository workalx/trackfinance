import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPair, exportPKCS8, jwtVerify } from 'jose';
import { createTokenSource, createPasswordTokenSource } from '../src/google-auth.js';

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

test('the bank-sync user signs in once, then refreshes its ID token before it expires', async () => {
  const calls = [];
  let now = 1_800_000_000_000;
  const fetch = async (url, init) => {
    calls.push({ url, init });
    if (url.includes('signInWithPassword')) {
      return new Response(JSON.stringify({ idToken: 'id1', refreshToken: 'r1', expiresIn: '3600' }), { status: 200 });
    }
    return new Response(JSON.stringify({ id_token: 'id2', refresh_token: 'r2', expires_in: '3600' }), { status: 200 });
  };
  const token = createPasswordTokenSource({ apiKey: 'KEY', email: 'bank-sync@x.app', password: 'pw', fetch, now: () => now });
  assert.equal(await token(), 'id1');
  assert.equal(await token(), 'id1');
  now += 3_570_000;
  assert.equal(await token(), 'id2');

  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=KEY');
  assert.deepEqual(JSON.parse(calls[0].init.body), { email: 'bank-sync@x.app', password: 'pw', returnSecureToken: true });
  assert.equal(calls[1].url, 'https://securetoken.googleapis.com/v1/token?key=KEY');
  const form = new URLSearchParams(calls[1].init.body);
  assert.equal(form.get('grant_type'), 'refresh_token');
  assert.equal(form.get('refresh_token'), 'r1');
});

test('a failed refresh falls back to signing in again', async () => {
  let now = 1_800_000_000_000;
  const urls = [];
  const fetch = async (url) => {
    urls.push(url);
    if (url.includes('securetoken')) return new Response(JSON.stringify({ error: { message: 'TOKEN_EXPIRED' } }), { status: 400 });
    return new Response(JSON.stringify({ idToken: `id${urls.length}`, refreshToken: 'r', expiresIn: '3600' }), { status: 200 });
  };
  const token = createPasswordTokenSource({ apiKey: 'KEY', email: 'e', password: 'p', fetch, now: () => now });
  await token();
  now += 3_600_000;
  assert.equal(await token(), 'id3');
});

test('a wrong bank-sync password is reported without the password', async () => {
  const fetch = async () => new Response(JSON.stringify({ error: { message: 'INVALID_LOGIN_CREDENTIALS' } }), { status: 400 });
  const token = createPasswordTokenSource({ apiKey: 'KEY', email: 'e', password: 'secret-pw', fetch });
  await assert.rejects(token(), (err) => /INVALID_LOGIN_CREDENTIALS/.test(err.message) && !err.message.includes('secret-pw'));
});

test('a line break pasted with the bank-sync email or password is dropped', async () => {
  let body;
  const fetch = async (url, init) => { body = JSON.parse(init.body); return new Response(JSON.stringify({ idToken: 'id', refreshToken: 'r', expiresIn: '3600' }), { status: 200 }); };
  await createPasswordTokenSource({ apiKey: 'KEY', email: ' bank-sync@x.app\r\n', password: 'pw\n', fetch })();
  assert.equal(body.email, 'bank-sync@x.app');
  assert.equal(body.password, 'pw');
});
