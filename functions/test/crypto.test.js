import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { encryptToken, decryptToken } from '../src/crypto.js';

const key = randomBytes(32).toString('base64');

test('a token survives an encrypt/decrypt round trip', () => {
  const blob = encryptToken('access-sandbox-123', key);
  assert.ok(blob.startsWith('v1:'));
  assert.equal(decryptToken(blob, key), 'access-sandbox-123');
});

test('a tampered token blob is rejected', () => {
  const [v, iv, tag, ct] = encryptToken('access-sandbox-123', key).split(':');
  const flipped = Buffer.from(ct, 'base64');
  flipped[0] ^= 1;
  assert.throws(() => decryptToken([v, iv, tag, flipped.toString('base64')].join(':'), key));
});

test('the same token encrypts differently each time', () => {
  assert.notEqual(encryptToken('same', key), encryptToken('same', key));
});
