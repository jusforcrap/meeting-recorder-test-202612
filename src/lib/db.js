// Minimal promise wrapper over IndexedDB, usable from window and workers.
const NAME = 'phase0-testkit', VERSION = 1;
let dbp = null;
export function openDb() {
  if (dbp) return dbp;
  dbp = new Promise((res, rej) => {
    const r = indexedDB.open(NAME, VERSION);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('sessions', { keyPath: 'id' });
      const sn = d.createObjectStore('snippets', { keyPath: 'id' }); sn.createIndex('session', 'sessionId');
      const hb = d.createObjectStore('heartbeats', { autoIncrement: true }); hb.createIndex('session', 'sessionId');
      const ev = d.createObjectStore('events', { autoIncrement: true }); ev.createIndex('session', 'sessionId');
      const tr = d.createObjectStore('transcripts', { keyPath: 'id' }); tr.createIndex('session', 'sessionId');
      d.createObjectStore('kv');
      d.createObjectStore('results', { keyPath: 'id' });
    };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  return dbp;
}
const p = (req) => new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });
export async function put(store, value, key) { const d = await openDb(); const tx = d.transaction(store, 'readwrite'); const r = await p(key === undefined ? tx.objectStore(store).put(value) : tx.objectStore(store).put(value, key)); return r; }
export async function get(store, key) { const d = await openDb(); return p(d.transaction(store).objectStore(store).get(key)); }
export async function del(store, key) { const d = await openDb(); return p(d.transaction(store, 'readwrite').objectStore(store).delete(key)); }
export async function all(store) { const d = await openDb(); return p(d.transaction(store).objectStore(store).getAll()); }
export async function bySession(store, sessionId) { const d = await openDb(); return p(d.transaction(store).objectStore(store).index('session').getAll(sessionId)); }
export async function deleteSessionData(sessionId) {
  const d = await openDb();
  for (const s of ['snippets', 'heartbeats', 'events', 'transcripts']) {
    const tx = d.transaction(s, 'readwrite'), idx = tx.objectStore(s).index('session');
    const keys = await p(idx.getAllKeys(sessionId));
    for (const k of keys) tx.objectStore(s).delete(k);
    await new Promise((r) => (tx.oncomplete = r));
  }
  await del('sessions', sessionId);
}
export const kv = { get: (k) => get('kv', k), set: (k, v) => put('kv', v, k) };
export function logEvent(sessionId, type, data = {}) { return put('events', { sessionId, t: Date.now(), type, ...data }).catch(() => {}); }
