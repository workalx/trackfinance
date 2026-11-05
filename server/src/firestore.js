// Firestore over its REST API, with the service account's access (security rules don't apply, like the Admin SDK).
// Paths are slash-separated document paths relative to the database root, e.g. "users/u1/entries/plaid_x".
import { toFields, fromFields, toValue, fieldPath } from './firestore-codec.js';

const MAX_TX_ATTEMPTS = 5;

export class FirestoreError extends Error {
  constructor(status, body) {
    super(`Firestore ${status}: ${body?.error?.message || body?.error?.status || ''}`);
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
    if (!res.ok) throw new FirestoreError(res.status, json);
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

  async function get(path, transaction) {
    try {
      const doc = await request(`${base}/${path}${transaction ? `?transaction=${encodeURIComponent(transaction)}` : ''}`);
      return fromFields(doc.fields);
    } catch (err) {
      if (err.status === 404) return null;
      throw err;
    }
  }

  async function getAll(paths, transaction) {
    const found = new Map();
    if (!paths.length) return found;
    const rows = await request(`${base}:batchGet`, { documents: paths.map(fullName), ...(transaction ? { transaction } : {}) });
    rows.filter((r) => r.found).forEach((r) => found.set(pathOf(r.found.name), fromFields(r.found.fields)));
    return found;
  }

  async function queryEqual(collectionId, field, value) {
    const rows = await request(`${base}:runQuery`, {
      structuredQuery: {
        from: [{ collectionId }],
        where: { fieldFilter: { field: { fieldPath: fieldPath(field) }, op: 'EQUAL', value: toValue(value) } },
      },
    });
    return rows.filter((r) => r.document).map((r) => ({ id: r.document.name.split('/').pop(), data: fromFields(r.document.fields) }));
  }

  // Independent writes (not atomic): each one reports its own gRPC status code, 0 meaning success.
  async function batchWrite(ops) {
    if (!ops.length) return [];
    const { status = [] } = await request(`${base}:batchWrite`, { writes: ops.map(toWrite) });
    return ops.map((_, i) => {
      const code = status[i]?.code || 0;
      return { ok: code === 0, code };
    });
  }

  const commit = (ops) => request(`${base}:commit`, { writes: ops.map(toWrite) });

  // Contention aborts a transaction (HTTP 409) at a read or at the commit; either way the whole attempt reruns,
  // marked as a retry of the previous one so Firestore gives it priority.
  async function runTransaction(fn) {
    let previous = null;
    for (let attempt = 1; ; attempt += 1) {
      const { transaction } = await request(`${base}:beginTransaction`, previous ? { options: { readWrite: { retryTransaction: previous } } } : {});
      const writes = [];
      const tx = {
        get: (path) => get(path, transaction),
        set: (path, data) => writes.push({ set: path, data }),
        update: (path, data) => writes.push({ update: path, data, mustExist: true }),
        delete: (path) => writes.push({ delete: path }),
      };
      try {
        const result = await fn(tx);
        await request(`${base}:commit`, { writes: writes.map(toWrite), transaction });
        return result;
      } catch (err) {
        const aborted = err instanceof FirestoreError && err.status === 409;
        if (!aborted || attempt >= MAX_TX_ATTEMPTS) {
          await request(`${base}:rollback`, { transaction }).catch(() => {});
          throw err;
        }
        previous = transaction;
      }
    }
  }

  return { get: (path) => get(path), getAll: (paths) => getAll(paths), queryEqual, batchWrite, commit, runTransaction };
}
