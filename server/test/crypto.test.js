import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, randomBytes } from 'node:crypto';
import { encryptToken, decryptToken } from '../src/crypto.js';

const key = randomBytes(32).toString('base64');

test('a token survives an encrypt/decrypt round trip', async () => {
  const blob = await encryptToken('access-sandbox-123', key);
  assert.ok(blob.startsWith('v1:'));
  assert.equal(await decryptToken(blob, key), 'access-sandbox-123');
});

test('a tampered token blob is rejected', async () => {
  const [v, iv, tag, ct] = (await encryptToken('access-sandbox-123', key)).split(':');
  const flipped = Buffer.from(ct, 'base64');
  flipped[0] ^= 1;
  await assert.rejects(decryptToken([v, iv, tag, flipped.toString('base64')].join(':'), key));
});

test('the same token encrypts differently each time', async () => {
  assert.notEqual(await encryptToken('same', key), await encryptToken('same', key));
});

// Blobs written by the earlier node:crypto version (iv, tag and ciphertext stored separately) must still open.
test('a blob in the node:crypto layout decrypts', async () => {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(key, 'base64'), iv);
  const ct = Buffer.concat([cipher.update('legacy-token', 'utf8'), cipher.final()]);
  const blob = ['v1', iv, cipher.getAuthTag(), ct].map((p) => (typeof p === 'string' ? p : p.toString('base64'))).join(':');
  assert.equal(await decryptToken(blob, key), 'legacy-token');
});
