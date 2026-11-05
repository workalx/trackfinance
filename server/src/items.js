// Plaid gives every connection its own transaction ids, so the same bank connected twice would import
// every purchase twice. Returns the id of the user's existing connection to that bank, if any.
export function findSameBank(items, institutionId) {
  if (!institutionId) return null;
  const same = items.find((item) => item.institutionId === institutionId);
  return same ? same.id : null;
}
