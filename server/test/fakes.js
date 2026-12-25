// In-memory stand-ins for the Firestore client (same interface as src/firestore.js) and for Plaid.
import { PlaidError } from '../src/plaid.js';

const clone = (v) => (v === undefined ? v : structuredClone(v));

export function fakeFirestore(initial = {}) {
  const docs = new Map(Object.entries(initial).map(([k, v]) => [k, clone(v)]));
  const hooks = { beforeBatchWrite: null };
  let writeCount = 0;

  function apply(op) {
    writeCount += 1;
    if (op.set) { docs.set(op.set, clone(op.data)); return 0; }
    if (op.update) {
      if (op.mustExist && !docs.has(op.update)) return 5;
      docs.set(op.update, { ...(docs.get(op.update) || {}), ...clone(op.data) });
      return 0;
    }
    if (op.delete) { docs.delete(op.delete); return 0; }
    if (op.arrayUnion) {
      const doc = docs.get(op.arrayUnion) || {};
      op.fields.forEach(({ field, values }) => {
        let node = doc;
        field.slice(0, -1).forEach((seg) => { node[seg] ||= {}; node = node[seg]; });
        const last = field[field.length - 1];
        node[last] = [...new Set([...(node[last] || []), ...values])];
      });
      docs.set(op.arrayUnion, doc);
      return 0;
    }
    throw new Error('unknown op');
  }

  const db = {
    docs,
    hooks,
    get writeCount() { return writeCount; },
    get: async (path) => clone(docs.get(path)) ?? null,
    getAll: async (paths) => new Map(paths.filter((p) => docs.has(p)).map((p) => [p, clone(docs.get(p))])),
    queryEqual: async (collection, field, value) => [...docs.entries()]
      .filter(([path, data]) => path.slice(0, path.lastIndexOf('/')) === collection && data[field] === value)
      .map(([path, data]) => ({ id: path.split('/').at(-1), data: clone(data) })),
    batchWrite: async (ops) => {
      // Like Firestore: one request may write each document only once.
      const paths = ops.map((op) => op.set || op.update || op.delete || op.arrayUnion);
      if (new Set(paths).size !== paths.length) throw new Error('INVALID_ARGUMENT: multiple writes to the same document');
      if (hooks.beforeBatchWrite) hooks.beforeBatchWrite(docs);
      return ops.map((op) => { const code = apply(op); return { ok: code === 0, code }; });
    },
    commit: async (ops) => { ops.forEach(apply); },
    runTransaction: async (fn) => {
      const writes = [];
      const result = await fn({
        get: async (path) => clone(docs.get(path)) ?? null,
        set: (path, data) => writes.push({ set: path, data }),
        update: (path, data) => writes.push({ update: path, data, mustExist: true }),
        delete: (path) => writes.push({ delete: path }),
      });
      writes.forEach(apply);
      return result;
    },
  };
  return db;
}

// Scripted Plaid: `routes` maps an endpoint to a function (body) => response, or to an error code string.
export function fakePlaid(routes) {
  const calls = [];
  const plaid = async (endpoint, body) => {
    calls.push({ endpoint, body });
    const route = routes[endpoint];
    if (route === undefined) throw new Error(`unexpected Plaid call ${endpoint}`);
    if (typeof route === 'string') throw new PlaidError(400, { error_code: route });
    return route(body, calls);
  };
  plaid.calls = calls;
  return plaid;
}
