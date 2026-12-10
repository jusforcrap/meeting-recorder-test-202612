// App database (separate from the test kit). Usable from window and workers.
const NAME = 'meeting-recorder', VERSION = 1;
let dbp = null;
export function openDb() {
  if (dbp) return dbp;
  dbp = new Promise((res, rej) => {
    const r = indexedDB.open(NAME, VERSION);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('sessions', { keyPath: 'id' });
      for (const s of ['snippets', 'transcripts', 'diar', 'speakers', 'events']) {
        const st = d.createObjectStore(s, s === 'events' ? { autoIncrement: true } : { keyPath: s === 'speakers' ? 'pk' : 'id' });
        st.createIndex('session', 'sessionId');
      }
      d.createObjectStore('blocks', { keyPath: 'id' }); // id = sessionId
      d.createObjectStore('profiles', { keyPath: 'id' }); // voice samples (reusable across meetings)
      d.createObjectStore('kv');
    };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  return dbp;
}
const p = (req) => new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });
export async function put(store, value, key) { const d = await openDb(); return p(key === undefined ? d.transaction(store, 'readwrite').objectStore(store).put(value) : d.transaction(store, 'readwrite').objectStore(store).put(value, key)); }
export async function get(store, key) { const d = await openDb(); return p(d.transaction(store).objectStore(store).get(key)); }
export async function del(store, key) { const d = await openDb(); return p(d.transaction(store, 'readwrite').objectStore(store).delete(key)); }
export async function all(store) { const d = await openDb(); return p(d.transaction(store).objectStore(store).getAll()); }
export async function bySession(store, sessionId) { const d = await openDb(); return p(d.transaction(store).objectStore(store).index('session').getAll(sessionId)); }
/** Read-modify-write a record atomically within one transaction. */
export async function update(store, key, fn) {
  const d = await openDb(); const tx = d.transaction(store, 'readwrite'); const os = tx.objectStore(store);
  const cur = await p(os.get(key)); if (!cur) return null;
  const next = fn(cur) || cur; os.put(next);
  await new Promise((r, j) => { tx.oncomplete = r; tx.onerror = () => j(tx.error); });
  return next;
}
export async function deleteSession(sessionId) {
  const d = await openDb();
  for (const s of ['snippets', 'transcripts', 'diar', 'speakers', 'events']) {
    const tx = d.transaction(s, 'readwrite'); const keys = await p(tx.objectStore(s).index('session').getAllKeys(sessionId));
    for (const k of keys) tx.objectStore(s).delete(k);
    await new Promise((r) => (tx.oncomplete = r));
  }
  await del('blocks', sessionId); await del('sessions', sessionId);
}
export const kv = { get: (k) => get('kv', k), set: (k, v) => put('kv', v, k) };
export function logEvent(sessionId, type, data = {}) { return put('events', { sessionId, t: Date.now(), type, ...data }).catch(() => {}); }
