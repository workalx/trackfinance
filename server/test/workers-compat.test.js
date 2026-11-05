import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

// The Worker runs without nodejs_compat: server code may use WebCrypto and fetch, never Node built-ins.
test('server modules import no node: built-ins', () => {
  const dir = new URL('../src/', import.meta.url);
  readdirSync(dir).filter((f) => f.endsWith('.js')).forEach((file) => {
    const src = readFileSync(new URL(file, dir), 'utf8');
    assert.doesNotMatch(src, /from ['"]node:/, `${file} imports a node: module`);
  });
});
