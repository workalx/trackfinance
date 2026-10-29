// One sync per bank connection at a time. A lease is an id plus an expiry stored on the plaidItems doc;
// it outlasts the longest function that can hold it, so it only expires when its holder is gone.
export const LONGEST_TIMEOUT_MS = 540_000;
export const LEASE_MS = 600_000;

export function claimLease(data, now, leaseId) {
  if (data && data.syncLeaseId && data.syncLockUntilMs > now) return null;
  return { syncLeaseId: leaseId, syncLockUntilMs: now + LEASE_MS };
}

export function holdsLease(data, leaseId, now) {
  return Boolean(data) && data.syncLeaseId === leaseId && data.syncLockUntilMs > now;
}

export const FREE_LEASE = { syncLeaseId: null, syncLockUntilMs: 0 };
