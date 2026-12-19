// Local (on-device) store for everything BEFORE the current month.
//
// Strategy: the dashboard only keeps a live Firestore listener on the
// current calendar month. All older months are copied once into IndexedDB
// on this device and served from there on every later load — no Firestore
// reads, and no "Load older data" clicks. When the calendar rolls into a
// new month, the one month that just ended is backfilled the same way
// (see sync meta below), and current-month events are archived to the
// local store as they arrive so the rollover is seamless.
//
// Falls back to an in-memory store when IndexedDB is unavailable
// (private windows, jsdom/tests) so the app keeps working for the session.

const DB_NAME = 'lifelensiq-history';
const DB_VERSION = 1;
const EVENTS_STORE = 'events';
const META_STORE = 'meta';

let memMode = typeof indexedDB === 'undefined';
const memEvents = new Map(); // _key -> record
const memMeta = new Map(); // uid -> meta

let dbPromise = null;

export function isLocalDbPersistent() {
  return !memMode && typeof indexedDB !== 'undefined';
}

// Local midnight on the 1st of the month containing `ts`.
export function startOfMonth(ts = Date.now()) {
  const d = new Date(Number(ts) || Date.now());
  d.setHours(0, 0, 0, 0);
  d.setDate(1);
  return d.getTime();
}

function keyFor(uid, id) {
  return `${uid}:${id}`;
}

function stripRecord(rec) {
  if (!rec) return rec;
  const { _key, __uid, ...ev } = rec;
  return ev;
}

function openDb() {
  if (memMode) return Promise.resolve(null);
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(EVENTS_STORE)) {
          const store = db.createObjectStore(EVENTS_STORE, { keyPath: '_key' });
          store.createIndex('uidTs', ['__uid', 'ts'], { unique: false });
        }
        if (!db.objectStoreNames.contains(META_STORE)) {
          db.createObjectStore(META_STORE, { keyPath: 'uid' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error('local db blocked'));
    }).catch((err) => {
      // Degrade to the in-memory store for this session instead of breaking the app.
      memMode = true;
      dbPromise = null;
      return null;
    });
  }
  return dbPromise;
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('local db tx aborted'));
  });
}

function reqResult(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// ---------------------------------------------------------------- events

export async function putLocalEvents(uid, events) {
  if (!uid || !Array.isArray(events) || !events.length) return 0;
  const recs = [];
  for (const ev of events) {
    if (!ev || ev.id == null || ev.id === '') continue;
    recs.push({ ...ev, __uid: uid, _key: keyFor(uid, String(ev.id)) });
  }
  if (!recs.length) return 0;
  const db = await openDb();
  if (!db) {
    for (const r of recs) memEvents.set(r._key, r);
    return recs.length;
  }
  try {
    const tx = db.transaction(EVENTS_STORE, 'readwrite');
    const store = tx.objectStore(EVENTS_STORE);
    for (const r of recs) store.put(r);
    await txDone(tx);
    return recs.length;
  } catch {
    memMode = true;
    for (const r of recs) memEvents.set(r._key, r);
    return recs.length;
  }
}

// All stored events for `uid` with ts < beforeTs (raw, not de-overlapped).
export async function getLocalHistory(uid, beforeTs) {
  if (!uid) return [];
  const db = await openDb();
  if (!db) {
    return [...memEvents.values()]
      .filter((r) => r.__uid === uid && Number(r.ts || 0) < beforeTs)
      .map(stripRecord);
  }
  try {
    const tx = db.transaction(EVENTS_STORE, 'readonly');
    const index = tx.objectStore(EVENTS_STORE).index('uidTs');
    const range = IDBKeyRange.bound([uid, 0], [uid, beforeTs], false, true);
    const rows = await reqResult(index.getAll(range));
    return (rows || []).map(stripRecord);
  } catch {
    memMode = true;
    return [...memEvents.values()]
      .filter((r) => r.__uid === uid && Number(r.ts || 0) < beforeTs)
      .map(stripRecord);
  }
}

// Ids already stored locally for `uid` (any month) — used to only archive new live events.
export async function getLocalIds(uid) {
  if (!uid) return new Set();
  const db = await openDb();
  if (!db) {
    const prefix = `${uid}:`;
    const out = new Set();
    for (const k of memEvents.keys()) if (k.startsWith(prefix)) out.add(k.slice(prefix.length));
    return out;
  }
  try {
    const tx = db.transaction(EVENTS_STORE, 'readonly');
    const store = tx.objectStore(EVENTS_STORE);
    const range = IDBKeyRange.bound(`${uid}:`, `${uid}:\uffff`);
    const keys = await reqResult(store.getAllKeys(range));
    return new Set((keys || []).map((k) => String(k).slice(uid.length + 1)));
  } catch {
    memMode = true;
    const prefix = `${uid}:`;
    const out = new Set();
    for (const k of memEvents.keys()) if (k.startsWith(prefix)) out.add(k.slice(prefix.length));
    return out;
  }
}

export async function deleteLocalEvent(uid, id) {
  if (!uid || id == null) return;
  const key = keyFor(uid, String(id));
  const db = await openDb();
  if (!db) {
    memEvents.delete(key);
    return;
  }
  try {
    const tx = db.transaction(EVENTS_STORE, 'readwrite');
    tx.objectStore(EVENTS_STORE).delete(key);
    await txDone(tx);
  } catch {
    memMode = true;
    memEvents.delete(key);
  }
}

// Deletes every locally stored event + sync meta for `uid` (force re-sync).
export async function clearLocalUser(uid) {
  if (!uid) return;
  const db = await openDb();
  if (!db) {
    const prefix = `${uid}:`;
    for (const k of [...memEvents.keys()]) if (k.startsWith(prefix)) memEvents.delete(k);
    memMeta.delete(uid);
    return;
  }
  try {
    const tx = db.transaction([EVENTS_STORE, META_STORE], 'readwrite');
    const store = tx.objectStore(EVENTS_STORE);
    const range = IDBKeyRange.bound(`${uid}:`, `${uid}:\uffff`);
    const keys = await reqResult(store.getAllKeys(range));
    for (const k of keys || []) store.delete(k);
    tx.objectStore(META_STORE).delete(uid);
    await txDone(tx);
  } catch {
    memMode = true;
    const prefix = `${uid}:`;
    for (const k of [...memEvents.keys()]) if (k.startsWith(prefix)) memEvents.delete(k);
    memMeta.delete(uid);
  }
}

// ------------------------------------------------------------ sync state
// Shape: { uid, doneFor, targetBefore, nextBefore, updatedAt }
//   doneFor      — history with ts < doneFor is fully copied locally.
//   targetBefore — month-start we are currently backfilling towards.
//   nextBefore   — exclusive upper bound for the next page (resume cursor);
//                  null when no backfill is in flight.
export async function getSyncMeta(uid) {
  if (!uid) return null;
  const db = await openDb();
  if (!db) return memMeta.get(uid) || null;
  try {
    const tx = db.transaction(META_STORE, 'readonly');
    return (await reqResult(tx.objectStore(META_STORE).get(uid))) || null;
  } catch {
    memMode = true;
    return memMeta.get(uid) || null;
  }
}

export async function setSyncMeta(uid, meta) {
  if (!uid) return;
  const value = { ...meta, uid, updatedAt: Date.now() };
  const db = await openDb();
  if (!db) {
    memMeta.set(uid, value);
    return;
  }
  try {
    const tx = db.transaction(META_STORE, 'readwrite');
    tx.objectStore(META_STORE).put(value);
    await txDone(tx);
  } catch {
    memMode = true;
    memMeta.set(uid, value);
  }
}
