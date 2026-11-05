import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toValue, fromValue, toFields, fromFields, fieldPath } from '../src/firestore-codec.js';

test('values round-trip through the Firestore REST encoding', () => {
  const data = {
    name: 'Costco', amount: 86.4, day: 4, ok: true, note: null,
    tags: ['a', 'b'], empty: [], nested: { inner: { n: -2 } },
    at: new Date('2026-11-04T10:00:00.000Z'),
  };
  assert.deepEqual(fromFields(toFields(data)), data);
});

test('integers and fractions use the right REST types', () => {
  assert.deepEqual(toValue(4), { integerValue: '4' });
  assert.deepEqual(toValue(86.4), { doubleValue: 86.4 });
  assert.deepEqual(toValue(null), { nullValue: null });
  assert.deepEqual(toValue(new Date('2026-11-04T10:00:00.000Z')), { timestampValue: '2026-11-04T10:00:00.000Z' });
});

test('REST timestamps and integers decode to Date and Number', () => {
  assert.deepEqual(fromValue({ timestampValue: '2026-11-04T10:00:00.123456Z' }), new Date('2026-11-04T10:00:00.123Z'));
  assert.equal(fromValue({ integerValue: '1793847000000' }), 1793847000000);
  assert.deepEqual(fromValue({ arrayValue: {} }), []);
  assert.deepEqual(fromValue({ mapValue: {} }), {});
});

test('field paths quote segments that are not plain identifiers', () => {
  assert.equal(fieldPath('storesByFolder', "Обов'язкові платежі"), "storesByFolder.`Обов'язкові платежі`");
  assert.equal(fieldPath('status'), 'status');
  assert.equal(fieldPath('a`b\\c'), '`a\\`b\\\\c`');
});
