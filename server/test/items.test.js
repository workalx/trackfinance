import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findSameBank } from '../src/items.js';

const items = [
  { id: 'item1', institutionId: 'ins_cibc' },
  { id: 'item2', institutionId: 'ins_td' },
];

test('connecting a bank the user already has finds the existing connection', () => {
  assert.equal(findSameBank(items, 'ins_cibc'), 'item1');
});

test('a different bank is not a duplicate', () => {
  assert.equal(findSameBank(items, 'ins_rbc'), null);
});

test('without an institution id nothing is treated as a duplicate', () => {
  assert.equal(findSameBank([{ id: 'old', institutionId: null }], null), null);
});
