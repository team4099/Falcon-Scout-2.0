/**
 * localStore.ts
 *
 * Holds the scout's unsynced work (offline queues, My QR Codes, scanned
 * submissions) in IndexedDB, behind a synchronous in-memory mirror so callers
 * can keep reading with plain function calls.
 *
 * Own database `falconscout_local`. It is deliberately separate from
 * `falconscout_cache` (wiped by Settings → Clear Cache) and `falconscout_pack`.
 *
 * Lifecycle
 * ─────────
 * - Until hydrateLocalStore() resolves, the mode is "localStorage". Every write
 *   is also written to localStorage at once, so nothing made during hydration
 *   depends on IndexedDB.
 * - hydrateLocalStore() merges, per key, the IndexedDB value, any localStorage
 *   leftover and the writes made during hydration (see MERGE). The merged value
 *   is written to IndexedDB, and only then is the localStorage copy removed.
 *   If IndexedDB is unavailable, the mirror stays on localStorage, and nothing
 *   is removed from it.
 * - updateLocal() updates the mirror at once, then persists a read-modify-write
 *   of the stored value. It never rejects. A failed save resolves false and
 *   notifies subscribeLocalSaveFailures() listeners. The change stays in memory,
 *   and the next update of that key saves it too (also retried after hydrate).
 * - Other tabs are told only which key changed. The tab then re-reads that key.
 *
 * Known limit: merging is a union. A fallback session (localStorage mode) cannot
 * see items that exist only in IndexedDB, so a delete or clear made in it does
 * not remove them, and they come back at the next IndexedDB hydrate.
 */

export const LOCAL_KEYS = [
  "falconscout_offline_queue",
  "falconscout_kanban_queue",
  "falconscout_pit_duty_queue",
  "falconscout_delete_queue",
  "falconscout_my_submissions",
  "falconscout_scanned_submissions",
  "falconscout_chunk_buffers",
] as const;

export type LocalKey = (typeof LOCAL_KEYS)[number];

export type LocalBackend = "idb" | "localStorage";

const DB_NAME = "falconscout_local";
const DB_VERSION = 1;
const STORE = "kv";
const CHANNEL_NAME = "falconscout_local";

// ── Merge rules ───────────────────────────────────────────────────────────────

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The save time of an item: the largest of ts / timestamp / submittedAt / scannedAt it carries. */
const STAMP_FIELDS = ["ts", "timestamp", "submittedAt", "scannedAt"] as const;

function stampOf(item: unknown): number {
  if (!isObj(item)) return -Infinity;
  let best = -Infinity;
  for (const field of STAMP_FIELDS) {
    const v = item[field];
    if (typeof v === "number" && v > best) best = v;
  }
  return best;
}

function numField(item: unknown, field: string): number {
  return isObj(item) && typeof item[field] === "number" ? (item[field] as number) : 0;
}

/** Queue time: `ts` for kanban and pit duty ops, `timestamp` for form submissions. */
const queueTime = (item: unknown): number =>
  isObj(item) && typeof item.ts === "number" ? item.ts : numField(item, "timestamp");

const idOf = (item: unknown): string =>
  isObj(item) && typeof item.id === "string" ? item.id : JSON.stringify(item);

/** Union by id. On a conflict the item with the larger stamp wins; a tie keeps the base copy. */
function unionById(base: unknown[], incoming: unknown[]): unknown[] {
  const byId = new Map<string, unknown>();
  for (const item of base) byId.set(idOf(item), item);
  for (const item of incoming) {
    const id = idOf(item);
    const current = byId.get(id);
    if (current === undefined || stampOf(item) > stampOf(current)) byId.set(id, item);
  }
  return [...byId.values()];
}

/** When one side is not an array, keep the array side (the base if both are). */
const pickList = (base: unknown, incoming: unknown): unknown =>
  Array.isArray(base) ? base : incoming;

function listMerge(order: (a: unknown, b: unknown) => number) {
  return (base: unknown, incoming: unknown): unknown => {
    if (!Array.isArray(base) || !Array.isArray(incoming)) return pickList(base, incoming);
    return unionById(base, incoming).sort(order);
  };
}

const byQueueTimeAsc = (a: unknown, b: unknown) => queueTime(a) - queueTime(b);
const bySubmittedDesc = (a: unknown, b: unknown) => numField(b, "submittedAt") - numField(a, "submittedAt");
const byScannedDesc = (a: unknown, b: unknown) => numField(b, "scannedAt") - numField(a, "scannedAt");

/** Keeps only the latest pit duty entry per rotation (a later tap replaces an earlier one). */
function latestPerRotation(items: unknown[]): unknown[] {
  const rotationOf = (item: unknown) => (isObj(item) ? String(item.rotationId) : "");
  const latest = new Map<string, unknown>();
  for (const item of items) {
    const rotation = rotationOf(item);
    const current = latest.get(rotation);
    if (current === undefined || queueTime(item) >= queueTime(current)) latest.set(rotation, item);
  }
  return items.filter((item) => latest.get(rotationOf(item)) === item);
}

/** Set union of the delete queue: base entries first, then incoming extras. */
function setUnion(base: unknown, incoming: unknown): unknown {
  if (!Array.isArray(base) || !Array.isArray(incoming)) return pickList(base, incoming);
  return [...new Set([...base, ...incoming])];
}

/** Object union of chunk buffers by scan id. On a conflict the chunk maps merge and the earlier firstSeenAt wins. */
function mergeBuffers(base: unknown, incoming: unknown): unknown {
  if (!isObj(base) || !isObj(incoming)) return isObj(base) ? base : incoming;
  const out: Obj = { ...base };
  for (const [id, buf] of Object.entries(incoming)) {
    const current = out[id];
    if (!isObj(current)) {
      out[id] = buf;
      continue;
    }
    if (!isObj(buf)) continue;
    const chunks = {
      ...(isObj(buf.chunks) ? buf.chunks : {}),
      ...(isObj(current.chunks) ? current.chunks : {}),
    };
    const seen = [current.firstSeenAt, buf.firstSeenAt]
      .filter((v): v is number => typeof v === "number");
    out[id] = {
      ...buf,
      ...current,
      chunks,
      firstSeenAt: seen.length ? Math.min(...seen) : current.firstSeenAt,
    };
  }
  return out;
}

/** Per-key merge rule. `base` is the IndexedDB copy; `incoming` is a localStorage leftover or a hydration-time write. */
const MERGE: Record<LocalKey, (base: unknown, incoming: unknown) => unknown> = {
  falconscout_offline_queue: listMerge(byQueueTimeAsc),
  falconscout_kanban_queue: listMerge(byQueueTimeAsc),
  falconscout_pit_duty_queue: (base, incoming) => {
    const merged = listMerge(byQueueTimeAsc)(base, incoming);
    return Array.isArray(merged) ? latestPerRotation(merged) : merged;
  },
  falconscout_delete_queue: setUnion,
  falconscout_my_submissions: listMerge(bySubmittedDesc),
  falconscout_scanned_submissions: listMerge(byScannedDesc),
  falconscout_chunk_buffers: mergeBuffers,
};

/** Combines two values for one key. `undefined` means "nothing stored". */
function mergeLocalValue(key: LocalKey, base: unknown, incoming: unknown): unknown {
  if (base === undefined) return incoming;
  if (incoming === undefined) return base;
  return MERGE[key](base, incoming);
}

// ── State ─────────────────────────────────────────────────────────────────────

const mirror = new Map<LocalKey, unknown>();
let backend: LocalBackend = "localStorage";
let db: IDBDatabase | null = null;
let hydration: Promise<LocalBackend> | null = null;
/** True from the start of hydration until its outcome is applied. */
let hydrating = false;
/** Writes made while hydrating, last one per key wins. The hydration merges them into IndexedDB. */
type PendingOp = { remove: true } | { remove: false; value: unknown };
const pending = new Map<LocalKey, PendingOp>();
/** Keys another tab changed while this tab was hydrating. Re-read once hydration settles. */
const pendingRereads = new Set<LocalKey>();
/** Bumped on every local write, so a re-read started before a write can be discarded. */
const writeSeq = new Map<LocalKey, number>();
const failureListeners = new Set<(key: LocalKey) => void>();
/** An update whose change is not in storage yet: a failed save, or one still waiting for its transaction. */
interface Step {
  /** Call order. A transaction applies every unsaved step up to its own. */
  seq: number;
  fallback: unknown;
  fn: (current: unknown) => unknown;
}
let stepCount = 0;
/** Unsaved updates per key, in call order. They are replayed on the next save of the key. */
const unsaved = new Map<LocalKey, Step[]>();

const isLocalKey = (key: unknown): key is LocalKey =>
  typeof key === "string" && (LOCAL_KEYS as readonly string[]).includes(key);

// Other tabs learn only which key changed, then re-read it. Guarded because
// not every environment provides BroadcastChannel.
const channel: BroadcastChannel | null =
  typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(CHANNEL_NAME);

if (channel) {
  channel.onmessage = (event: MessageEvent) => {
    const msg = event.data as { key?: unknown } | null;
    if (!msg || !isLocalKey(msg.key)) return;
    if (hydrating) pendingRereads.add(msg.key);
    else refreshKey(msg.key);
  };
}

function broadcast(key: LocalKey): void {
  try {
    channel?.postMessage({ key });
  } catch {
    // Channel closed. Other tabs catch up when they next hydrate or re-read.
  }
}

function noteWrite(key: LocalKey): void {
  writeSeq.set(key, (writeSeq.get(key) ?? 0) + 1);
}

function setMirror(key: LocalKey, value: unknown): void {
  if (value === undefined) mirror.delete(key);
  else mirror.set(key, value);
}

function setUnsaved(key: LocalKey, steps: Step[]): void {
  if (steps.length) unsaved.set(key, steps);
  else unsaved.delete(key);
}

/**
 * Applies steps in order to a stored value. An undefined value gives each step its own fallback.
 * A step that throws can never apply, so it is dropped and returned in `failed`.
 */
function runSteps(base: unknown, steps: readonly Step[]): { value: unknown; failed: Step[] } {
  let value = base;
  const failed: Step[] = [];
  for (const step of steps) {
    try {
      value = step.fn(value === undefined ? step.fallback : value);
    } catch (err) {
      console.error("[localStore] an updater threw; its change was dropped", err);
      failed.push(step);
    }
  }
  return { value, failed };
}

/** Sets the mirror from a stored value, with this tab's unsaved updates applied on top so they stay visible. */
function mirrorFromStored(key: LocalKey, stored: unknown): void {
  const steps = unsaved.get(key);
  if (!steps) {
    setMirror(key, stored);
    return;
  }
  const run = runSteps(stored, steps);
  setUnsaved(key, steps.filter((s) => !run.failed.includes(s)));
  setMirror(key, run.value);
}

/** Re-reads one key from the store that is live in this tab. */
function refreshKey(key: LocalKey): void {
  if (backend === "idb" && db) {
    const seq = writeSeq.get(key) ?? 0;
    try {
      const req = db.transaction(STORE, "readonly").objectStore(STORE).get(key);
      req.onsuccess = () => {
        // This tab wrote the key after the read was issued. Its copy is newer, so drop the read.
        if ((writeSeq.get(key) ?? 0) !== seq) return;
        mirrorFromStored(key, req.result);
      };
      req.onerror = () => console.warn("[localStore] re-read failed for", key);
    } catch {
      // Connection closed. The next hydrate picks the key up.
    }
    return;
  }
  // localStorage mode: the shared copy is the source of truth, and it is read synchronously.
  mirrorFromStored(key, readStored(key));
}

// ── Reads ─────────────────────────────────────────────────────────────────────

/** Synchronous read. Returns the mirror, else localStorage (before hydration), else `fallback`. */
export function readLocal<T>(key: LocalKey, fallback: T): T {
  if (mirror.has(key)) return mirror.get(key) as T;
  if (backend === "localStorage") {
    try {
      const raw = localStorage.getItem(key);
      if (raw !== null) {
        const value = JSON.parse(raw) as T;
        mirror.set(key, value);
        return value;
      }
    } catch {
      // Unreadable or corrupt: behave as if the key were empty.
    }
  }
  return fallback;
}

// ── Writes ────────────────────────────────────────────────────────────────────

function notifyFailure(key: LocalKey): void {
  console.error("[localStore] save failed for", key);
  for (const listener of [...failureListeners]) {
    try {
      listener(key);
    } catch (err) {
      console.error("[localStore] save-failure listener threw", err);
    }
  }
}

/** Runs one readwrite transaction. Resolves true on commit, false on error or abort. Never rejects. */
function idbTransaction(conn: IDBDatabase, apply: (store: IDBObjectStore) => void): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let tx: IDBTransaction | null = null;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    try {
      tx = conn.transaction(STORE, "readwrite");
      tx.oncomplete = () => finish(true);
      // A failed request errors the transaction. Quota errors surface as an abort.
      tx.onerror = () => finish(false);
      tx.onabort = () => finish(false);
      apply(tx.objectStore(STORE));
    } catch {
      try {
        tx?.abort();
      } catch {
        // Already finished.
      }
      finish(false);
    }
  });
}

/** Runs the synchronous localStorage write. Resolves false when it throws (quota, blocked storage). */
function localStorageWrite(apply: () => void): Promise<boolean> {
  try {
    apply();
    return Promise.resolve(true);
  } catch {
    return Promise.resolve(false);
  }
}

function persist(
  key: LocalKey,
  idbApply: (store: IDBObjectStore) => void,
  lsApply: () => void,
): Promise<boolean> {
  const write = backend === "idb" && db
    ? idbTransaction(db, idbApply)
    : localStorageWrite(lsApply);
  return write.then((saved) => {
    if (!saved) notifyFailure(key);
    return saved;
  });
}

/**
 * Read-modify-write of one key. `fn` receives the stored value (or `fallback`
 * when none is stored) and returns the next value. It must be pure: it can run
 * more than once, on the mirror and again inside the IndexedDB transaction.
 * Two tabs updating the same key never overwrite each other. A failed save keeps
 * the change in memory, and the next update of that key saves it too. Never
 * throws or rejects. Resolves false if the save or the updater failed.
 */
export function updateLocal<T>(key: LocalKey, fallback: T, fn: (current: T) => T): Promise<boolean> {
  const step: Step = { seq: ++stepCount, fallback, fn: (current) => fn(current as T) };
  return backend === "idb" && db ? updateIdb(db, key, step) : updateLegacy(key, step);
}

function updateIdb(conn: IDBDatabase, key: LocalKey, step: Step): Promise<boolean> {
  // The mirror already holds every unsaved update, so the new one runs on it.
  let next: unknown;
  try {
    next = step.fn(mirror.has(key) ? mirror.get(key) : step.fallback);
  } catch (err) {
    console.error("[localStore] updater threw; nothing changed for", key, err);
    notifyFailure(key);
    return Promise.resolve(false);
  }
  setMirror(key, next);
  noteWrite(key);
  const seq = writeSeq.get(key);
  setUnsaved(key, [...(unsaved.get(key) ?? []), step]);

  let due: Step[] = [];
  let committed: unknown;
  let dropped: Step[] = [];
  return idbTransaction(conn, (store) => {
    const req = store.get(key);
    req.onsuccess = () => {
      try {
        // Every unsaved update up to this one, in call order. Earlier failures are replayed here.
        due = (unsaved.get(key) ?? []).filter((s) => s.seq <= step.seq);
        const run = runSteps(req.result, due);
        committed = run.value;
        dropped = run.failed;
        if (committed === undefined) store.delete(key);
        else store.put(committed, key);
      } catch (err) {
        console.error("[localStore] update failed for", key, err);
        store.transaction.abort();
      }
    };
  }).then((saved) => {
    if (!saved) {
      notifyFailure(key);
      return false;
    }
    // Saved, or dropped because it throws. Either way it leaves the unsaved list.
    setUnsaved(key, (unsaved.get(key) ?? []).filter((s) => !due.includes(s)));
    // Keep the committed value, unless this tab has written the key since.
    if ((writeSeq.get(key) ?? 0) === seq) setMirror(key, committed);
    broadcast(key);
    if (dropped.includes(step)) {
      notifyFailure(key);
      return false;
    }
    return true;
  });
}

/**
 * localStorage mode. The shared copy is read live, because another tab may have written it since this
 * tab's mirror was set. This tab's unsaved updates are replayed on top of it first.
 */
function updateLegacy(key: LocalKey, step: Step): Promise<boolean> {
  const earlier = unsaved.get(key) ?? [];
  const run = runSteps(readStored(key), [...earlier, step]);
  const keep = earlier.filter((s) => !run.failed.includes(s));
  if (run.failed.includes(step)) {
    setUnsaved(key, keep);
    notifyFailure(key);
    return Promise.resolve(false);
  }
  // The mirror shows every unsaved update, including one whose save fails below.
  setMirror(key, run.value);
  noteWrite(key);
  const saved = writeStored(key, run.value);
  // A step lives in exactly one place. If its save failed, it is in `unsaved` and is
  // replayed on top of the merged value. If it was stored, `pending` takes the stored
  // value for the hydrate merge. Never both, or the hydrate would apply it twice.
  setUnsaved(key, saved ? [] : [...keep, step]);
  if (saved && hydrating) {
    pending.set(key, run.value === undefined ? { remove: true } : { remove: false, value: run.value });
  }
  if (!saved) {
    notifyFailure(key);
    return Promise.resolve(false);
  }
  broadcast(key);
  return Promise.resolve(true);
}

/** The localStorage copy of a key, or undefined when there is none or it cannot be parsed. */
function readStored(key: LocalKey): unknown {
  const raw = readLegacy(key);
  if (raw === null) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

/** Writes, or removes when the value is undefined, the localStorage copy. Returns false when storage refuses. */
function writeStored(key: LocalKey, value: unknown): boolean {
  try {
    if (value === undefined) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

/** Removes a key from the mirror and storage. Resolves false (never rejects) if the removal failed. */
export function removeLocal(key: LocalKey): Promise<boolean> {
  mirror.delete(key);
  // Removing the key supersedes its updates that were not saved yet.
  unsaved.delete(key);
  noteWrite(key);
  if (hydrating) pending.set(key, { remove: true });
  return persist(
    key,
    (store) => { store.delete(key); },
    () => { localStorage.removeItem(key); },
  ).then((removed) => {
    if (removed) broadcast(key);
    return removed;
  });
}

/** Calls `listener` with the key whenever a save fails. Returns an unsubscribe function. */
export function subscribeLocalSaveFailures(listener: (key: LocalKey) => void): () => void {
  failureListeners.add(listener);
  return () => { failureListeners.delete(listener); };
}

// ── Hydration and merge ───────────────────────────────────────────────────────

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => { req.result.createObjectStore(STORE); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** Reads every managed key that IndexedDB holds. */
function readAll(conn: IDBDatabase): Promise<Map<LocalKey, unknown>> {
  return new Promise((resolve, reject) => {
    const tx = conn.transaction(STORE, "readonly");
    const store = tx.objectStore(STORE);
    const found = new Map<LocalKey, unknown>();
    for (const key of LOCAL_KEYS) {
      const req = store.get(key);
      req.onsuccess = () => {
        if (req.result !== undefined) found.set(key, req.result);
      };
    }
    tx.oncomplete = () => resolve(found);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

function readLegacy(key: LocalKey): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** What one merge transaction has to apply. `values` are merged into what IndexedDB already holds. */
type MergeEntry = { remove: true } | { remove: false; values: unknown[] };

/**
 * One readwrite transaction: each key's values are merged into the copy IndexedDB
 * holds at that moment (read and written in the same transaction), or deleted.
 * Resolves the committed values, or null when the transaction failed.
 */
function mergeTx(
  conn: IDBDatabase,
  entries: Map<LocalKey, MergeEntry>,
): Promise<Map<LocalKey, unknown> | null> {
  return new Promise((resolve) => {
    const results = new Map<LocalKey, unknown>();
    let settled = false;
    let tx: IDBTransaction | null = null;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok ? results : null);
    };
    try {
      tx = conn.transaction(STORE, "readwrite");
      tx.oncomplete = () => finish(true);
      tx.onerror = () => finish(false);
      tx.onabort = () => finish(false);
      const store = tx.objectStore(STORE);
      for (const [key, entry] of entries) {
        if (entry.remove) {
          store.delete(key);
          results.set(key, undefined);
          continue;
        }
        const req = store.get(key);
        req.onsuccess = () => {
          let merged: unknown = req.result;
          for (const value of entry.values) merged = mergeLocalValue(key, merged, value);
          if (merged === undefined) store.delete(key);
          else store.put(merged, key);
          results.set(key, merged);
        };
      }
    } catch {
      try {
        tx?.abort();
      } catch {
        // Already finished.
      }
      finish(false);
    }
  });
}

interface Round {
  entries: Map<LocalKey, MergeEntry>;
  /** The localStorage text each key held when the round was taken. Removal happens only while it still matches. */
  raw: Map<LocalKey, string | null>;
}

/** Takes one round of work: localStorage leftovers (first round only) and the pending writes. */
function takeRound(withLeftovers: boolean): Round {
  const entries = new Map<LocalKey, MergeEntry>();
  const raw = new Map<LocalKey, string | null>();
  if (withLeftovers) {
    for (const key of LOCAL_KEYS) {
      const text = readLegacy(key);
      if (text === null) continue;
      try {
        entries.set(key, { remove: false, values: [JSON.parse(text)] });
        raw.set(key, text);
      } catch {
        console.warn(`[localStore] ignoring unreadable localStorage copy of ${key}`);
      }
    }
  }
  for (const [key, op] of pending) {
    raw.set(key, readLegacy(key));
    if (op.remove) {
      entries.set(key, { remove: true });
    } else {
      const prior = entries.get(key);
      const values = prior && !prior.remove ? [...prior.values, op.value] : [op.value];
      entries.set(key, { remove: false, values });
    }
  }
  pending.clear();
  return { entries, raw };
}

function requestPersistence(): void {
  // Best effort: ask the browser not to evict this origin's storage under pressure.
  try {
    void navigator.storage?.persist?.().catch(() => {});
  } catch {
    // Not supported here.
  }
}

/**
 * Opens IndexedDB and merges every key's sources into it. Resolves "idb" once
 * the mirror is live, otherwise "localStorage" (never rejects). Once
 * `isAbandoned()` is true it writes nothing and changes no state, and it
 * keeps every localStorage copy.
 */
async function loadFromIdb(isAbandoned: () => boolean): Promise<LocalBackend> {
  if (typeof indexedDB === "undefined") {
    console.warn("[localStore] IndexedDB is unavailable; using localStorage");
    return "localStorage";
  }
  requestPersistence();

  let conn: IDBDatabase | null = null;
  let adopted = false;
  try {
    conn = await openDb();
    if (isAbandoned()) return "localStorage";
    const committed = await readAll(conn);
    if (isAbandoned()) return "localStorage";

    let withLeftovers = true;
    while (withLeftovers || pending.size > 0) {
      if (isAbandoned()) return "localStorage";
      const round = takeRound(withLeftovers);
      withLeftovers = false;
      const results = await mergeTx(conn, round.entries);
      if (!results) throw new Error("IndexedDB merge failed");
      for (const [key, value] of results) {
        if (value === undefined) committed.delete(key);
        else committed.set(key, value);
        // The merged copy is in IndexedDB now. Other tabs re-read it, even if this hydration is abandoned.
        broadcast(key);
      }
      // Only now does IndexedDB hold these copies. Remove them, unless another write has changed one.
      if (!isAbandoned()) {
        for (const [key, text] of round.raw) {
          try {
            if (localStorage.getItem(key) === text) localStorage.removeItem(key);
          } catch {
            // Storage blocked. The IndexedDB copy is authoritative either way.
          }
        }
      }
    }

    // Nothing below awaits: a write issued from here on sees hydrating === false.
    if (isAbandoned()) return "localStorage";
    mirror.clear();
    for (const key of LOCAL_KEYS) mirrorFromStored(key, committed.get(key));
    db = conn;
    backend = "idb";
    hydrating = false;
    adopted = true;
    return "idb";
  } catch (err) {
    console.warn("[localStore] IndexedDB unavailable; using localStorage", err);
    return "localStorage";
  } finally {
    if (!adopted) conn?.close();
  }
}

/** Hydration gave up. The mirror and localStorage already hold every pending write, so only the bookkeeping changes. */
function finishFallback(): void {
  hydrating = false;
  pending.clear();
  flushRereads();
}

/** Re-attempts the saves that failed earlier, now that IndexedDB is live. */
function retryUnsaved(): void {
  if (backend !== "idb" || !db) return;
  for (const key of [...unsaved.keys()]) {
    void updateIdb(db, key, { seq: ++stepCount, fallback: undefined, fn: (current) => current });
  }
}

function flushRereads(): void {
  const keys = [...pendingRereads];
  pendingRereads.clear();
  for (const key of keys) refreshKey(key);
}

async function runHydration(timeoutMs: number): Promise<LocalBackend> {
  hydrating = true;
  let abandoned = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      abandoned = true;
      resolve("timeout");
    }, timeoutMs);
  });
  const outcome = await Promise.race([loadFromIdb(() => abandoned), timedOut]);
  clearTimeout(timer);
  if (outcome === "idb") {
    flushRereads();
    retryUnsaved();
    return "idb";
  }
  if (outcome === "timeout") {
    console.warn(`[localStore] IndexedDB did not open within ${timeoutMs} ms; staying on localStorage`);
  }
  finishFallback();
  return "localStorage";
}

/**
 * Opens IndexedDB, merges each key's localStorage leftovers and any writes made
 * meanwhile into it, then makes IndexedDB the mirror. Resolves "idb", or
 * "localStorage" when IndexedDB is missing, fails or takes longer than
 * `timeoutMs`. Never rejects. Idempotent: later calls return the same result.
 */
export function hydrateLocalStore(timeoutMs = 3000): Promise<LocalBackend> {
  hydration ??= runHydration(timeoutMs);
  return hydration;
}

/** Test-only. Clears all state and returns to localStorage mode. IndexedDB data is kept. */
export function __resetLocalStoreForTests(): void {
  mirror.clear();
  db?.close();
  db = null;
  backend = "localStorage";
  hydration = null;
  hydrating = false;
  pending.clear();
  pendingRereads.clear();
  writeSeq.clear();
  unsaved.clear();
}
