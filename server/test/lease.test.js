import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LEASE_MS, LONGEST_TIMEOUT_MS, claimLease, holdsLease } from '../src/lease.js';

const NOW = 1_800_000_000_000;

test('a lease outlasts the longest function that can hold it', () => {
  assert.equal(LONGEST_TIMEOUT_MS, 900_000); // Workers cron wall time
  assert.ok(LEASE_MS > LONGEST_TIMEOUT_MS);
});

test('a free item can be claimed', () => {
  assert.deepEqual(claimLease({ syncLockUntil: null }, NOW, 'a'), { syncLeaseId: 'a', syncLockUntilMs: NOW + LEASE_MS });
});

test('an item leased by someone else cannot be claimed', () => {
  assert.equal(claimLease({ syncLeaseId: 'b', syncLockUntilMs: NOW + 1000 }, NOW, 'a'), null);
});

test('an expired lease can be taken over', () => {
  assert.equal(claimLease({ syncLeaseId: 'b', syncLockUntilMs: NOW - 1 }, NOW, 'a').syncLeaseId, 'a');
});

test('only the current lease holder may write', () => {
  const data = { syncLeaseId: 'a', syncLockUntilMs: NOW + 1000 };
  assert.equal(holdsLease(data, 'a', NOW), true);
  assert.equal(holdsLease(data, 'b', NOW), false);
  assert.equal(holdsLease({ ...data, syncLockUntilMs: NOW - 1 }, 'a', NOW), false);
  assert.equal(holdsLease(undefined, 'a', NOW), false);
});
