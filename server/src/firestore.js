// Firestore over its REST API. Signed in as the bank-sync Firebase user, security rules apply to every call;
// with a service-account key they don't (like the Admin SDK).
// Paths are slash-separated document paths relative to the database root, e.g. "users/u1/entries/plaid_x".
import { toFields, fromFields, toValue, fieldPath } from './firestore-codec.js';

const MAX_TX_ATTEMPTS = 5;
// REST error statuses as gRPC codes, which batchWrite reports per write.
const GRPC_CODES = {
  INVALID_ARGUMENT: 3, NOT_FOUND: 5, ALREADY_EXISTS: 6, PERMISSION_DENIED: 7, FAILED_PRECONDITION: 9, ABORTED: 10,
};
const GRPC_UNKNOWN = 2;

export class FirestoreError extends Error {
  // `where` names the call (e.g. ":commit" or "/plaidItems/x") so the Worker log shows which one failed.
  constructor(status, body, where = '') {
    super(`Firestore ${status}${where ? ` at ${where}` : ''}: ${body?.error?.message || body?.error?.status || ''}`);
    this.status = status;
    this.code = body?.error?.status || null;
  }
}

export function createFirestore({ projectId, getAccessToken, fetch }) {
  const root = `projects/${projectId}/databases/(default)/documents`;
  const base = `https://firestore.googleapis.com/v1/${root}`;
  const fullName = (path) => `${root}/${path}`;
  const pathOf = (name) => name.slice(root.length + 1);

  async function request(url, body, method = body === undefined ? 'GET' : 'POST') {
    const res = await fetch(url, {
      method,
      headers: { authorization: `Bearer ${await getAccessToken()}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new FirestoreError(res.status, json, url.slice(base.length).split('?')[0]);
    return json;
  }

  function toWrite(op) {
    if (op.set) return { update: { name: fullName(op.set), fields: toFields(op.data) } };
    if (op.update) {
      return {
        update: { name: fullName(op.update), fields: toFields(op.data) },
        updateMask: { fieldPaths: Object.keys(op.data).map((k) => fieldPath(k)) },
        ...(op.mustExist ? { currentDocument: { exists: true } } : {}),
      };
    }
    if (op.delete) return { delete: fullName(op.delete) };
    if (op.arrayUnion) {
      return {
        transform: {
          document: fullName(op.arrayUnion),
          fieldTransforms: op.fields.map(({ field, values }) => ({
            fieldPath: fieldPath(...field), appendMissingElements: { values: values.map(toValue) },
          })),
        },
      };
    }
    throw new TypeError(`unknown write ${JSON.stringify(op)}`);
  }

  // The document's data and updateTime, or null data for a missing document.
  async function read(path) {
    try {
      const doc = await request(`${base}/${path}`);
      return { data: fromFields(doc.fields), updateTime: doc.updateTime };
    } catch (err) {
      if (err.status === 404) return { data: null, updateTime: null };
      throw err;
    }
  }

  const get = async (path) => (await read(path)).data;

  async function getAll(paths) {
    const found = new Map();
    if (!paths.length) return found;
    const rows = await request(`${base}:batchGet`, { documents: paths.map(fullName) });
    rows.filter((r) => r.found).forEach((r) => found.set(pathOf(r.found.name), fromFields(r.found.fields)));
    return found;
  }

  async function queryEqual(collectionId, field, value) {
    const parts = collectionId.split('/');
    const collection = parts.pop();
    const parent = parts.length ? `/${parts.join('/')}` : '';
    const rows = await request(`${base}${parent}:runQuery`, {
      structuredQuery: {
        from: [{ collectionId: collection }],
        where: { fieldFilter: { field: { fieldPath: fieldPath(field) }, op: 'EQUAL', value: toValue(value) } },
      },
    });
    return rows.filter((r) => r.document).map((r) => ({ id: r.document.name.split('/').pop(), data: fromFields(r.document.fields) }));
  }

  const commit = (ops) => request(`${base}:commit`, { writes: ops.map(toWrite) });

  // Independent writes: each one reports its own gRPC status code, 0 meaning success. A Firebase user's token may
  // not call :batchWrite, so they go in one :commit, and only if that fails (say, an entry to update was deleted
  // meanwhile) each write is committed on its own to learn which ones succeed.
  async function batchWrite(ops) {
    if (!ops.length) return [];
    try {
      await commit(ops);
      return ops.map(() => ({ ok: true, code: 0 }));
    } catch (err) {
      if (!(err instanceof FirestoreError)) throw err;
    }
    const results = [];
    for (const op of ops) {
      try {
        await commit([op]);
        results.push({ ok: true, code: 0 });
      } catch (err) {
        if (!(err instanceof FirestoreError)) throw err;
        const code = GRPC_CODES[err.code] ?? GRPC_UNKNOWN;
        results.push({ ok: false, code });
      }
    }
    return results;
  }

  // Optimistic, like the Firebase client SDKs: the Worker signs in as a Firebase user, whose token may not call
  // beginTransaction. Each write carries the updateTime its read saw (or "still missing"), so the commit fails if
  // someone changed that document meanwhile, and then the whole attempt reruns on fresh reads.
  async function runTransaction(fn) {
    for (let attempt = 1; ; attempt += 1) {
      const seen = new Map();
      const writes = [];
      const tx = {
        get: async (path) => {
          const { data, updateTime } = await read(path);
          seen.set(path, updateTime);
          return data;
        },
        set: (path, data) => writes.push({ set: path, data }),
        update: (path, data) => writes.push({ update: path, data, mustExist: true }),
        delete: (path) => writes.push({ delete: path }),
      };
      const result = await fn(tx);
      if (!writes.length) return result;
      const conditioned = new Set();
      const body = writes.map((op) => {
        const write = toWrite(op);
        const path = op.set || op.update || op.delete;
        // Only the first write to a document is checked against the read: later ones see that write's own change.
        if (seen.has(path) && !conditioned.has(path)) {
          conditioned.add(path);
          const updateTime = seen.get(path);
          write.currentDocument = updateTime ? { updateTime } : { exists: false };
        }
        return write;
      });
      try {
        await request(`${base}:commit`, { writes: body });
        return result;
      } catch (err) {
        const changed = err instanceof FirestoreError && (err.status === 409 || err.code === 'FAILED_PRECONDITION');
        if (!changed || attempt >= MAX_TX_ATTEMPTS) throw err;
      }
    }
  }

  return { get, getAll, queryEqual, batchWrite, commit, runTransaction };
}
