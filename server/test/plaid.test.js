import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPlaid, plaidErrorCode, PlaidError } from '../src/plaid.js';

test('Plaid is called with JSON and the client credentials', async () => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), headers: init.headers });
    return new Response(JSON.stringify({ link_token: 'lt' }), { status: 200 });
  };
  const plaid = createPlaid({ env: 'sandbox', clientId: 'cid', secret: 'sec', fetch });
  assert.deepEqual(await plaid('/link/token/create', { client_name: 'TrackFinance' }), { link_token: 'lt' });
  assert.equal(calls[0].url, 'https://sandbox.plaid.com/link/token/create');
  assert.deepEqual(calls[0].body, { client_name: 'TrackFinance', client_id: 'cid', secret: 'sec' });
  assert.equal(calls[0].headers['content-type'], 'application/json');
});

test('a Plaid error carries its error code', async () => {
  const fetch = async () => new Response(JSON.stringify({ error_code: 'ITEM_LOGIN_REQUIRED', error_type: 'ITEM_ERROR' }), { status: 400 });
  const plaid = createPlaid({ env: 'sandbox', clientId: 'cid', secret: 'sec', fetch });
  const err = await plaid('/transactions/sync', {}).catch((e) => e);
  assert.ok(err instanceof PlaidError);
  assert.equal(plaidErrorCode(err), 'ITEM_LOGIN_REQUIRED');
  assert.equal(plaidErrorCode(new Error('x')), null);
});

test('an unknown Plaid environment is refused', () => {
  assert.throws(() => createPlaid({ env: 'prod', clientId: 'c', secret: 's', fetch }));
});

test('a Plaid error message names what Plaid objected to', async () => {
  const fetch = async () => new Response(JSON.stringify({ error_code: 'INVALID_FIELD', error_message: 'country_codes must be one of US' }), { status: 400 });
  const plaid = createPlaid({ env: 'sandbox', clientId: 'cid', secret: 'sec', fetch });
  const err = await plaid('/link/token/create', {}).catch((e) => e);
  assert.match(err.message, /country_codes must be one of US/);
  assert.doesNotMatch(err.message, /sec/);
});

test('stray spaces or a newline pasted with the keys are dropped', async () => {
  const bodies = [];
  const fetch = async (url, init) => { bodies.push(JSON.parse(init.body)); return new Response('{}', { status: 200 }); };
  const plaid = createPlaid({ env: 'sandbox', clientId: ' cid\r\n', secret: '\tsec ', fetch });
  await plaid('/item/remove', {});
  assert.equal(bodies[0].client_id, 'cid');
  assert.equal(bodies[0].secret, 'sec');
});
