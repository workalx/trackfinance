import { test } from 'node:test';
import assert from 'node:assert/strict';

test('functions entry point loads', async () => {
  const mod = await import('../index.js');
  assert.ok(mod);
});
