// Submissions for one event, shared by every screen that shows them.
//
// forms.submissionsSince sends only rows newer than a cursor (`since`, a
// syncedAt value) and the ids deleted since then. This module keeps those rows
// in memory and in IndexedDB (`falconscout_subs`), so a reload starts from the
// stored copy and downloads only what changed. Screens read it through
// hooks/useEventSubmissions.ts.
//
// Storage failure means "no offline copy", never a crash. Sign-out and
// Settings → Clear Cache call clearSubmissionCache().

import type { Doc } from "../../convex/_generated/dataModel";

export type EventSubmissionRow = Doc<"formSubmissions">;

/** The fields the sync logic reads. Every formSubmissions row has them. */
export interface SyncRow {
  _id: string;
  _creationTime: number;
  teamNumber: number;
  syncedAt: number;
}

/** What forms.submissionsSince returns. */
export interface SubmissionsDelta<R extends SyncRow = EventSubmissionRow> {
  /** syncedAt > since, ascending by syncedAt, at most one page. */
  rows: R[];
  /** Rows past this page exist. */
  more: boolean;
  /** Ids deleted after `since`. */
  deletedIds: string[];
}

/** How far behind the newest row the cursor trails. */
export const OVERLAP_MS = 120_000;
/**
 * A tail this long moves the cursor. A shorter tail keeps it, so a new
 * submission costs one query re-run instead of a re-run plus a resubscribe.
 */
export const ADVANCE_AT = 25;

// ── Pure ──────────────────────────────────────────────────────────────────────

/** Field-by-field equality. Rows are plain values, so a re-sent identical row is no change. */
function sameRow<R extends object>(a: R, b: R): boolean {
  const keys = Object.keys(b) as (keyof R)[];
  return Object.keys(a).length === keys.length && keys.every((k) => a[k] === b[k]);
}

/**
 * `prev` with the delta applied: deleted ids dropped, rows upserted by _id.
 * Null when nothing changed. `prev` itself is never modified.
 */
export function applyDelta<R extends SyncRow>(prev: Map<string, R>, delta: SubmissionsDelta<R>): Map<string, R> | null {
  const next = new Map(prev);
  let changed = false;
  for (const id of delta.deletedIds) {
    if (next.delete(id)) changed = true;
  }
  for (const row of delta.rows) {
    const held = next.get(row._id);
    if (held !== undefined && sameRow(held, row)) continue;
    next.set(row._id, row);
    changed = true;
  }
  return changed ? next : null;
}

/**
 * The cursor after `delta`, which was fetched with cursor `since`. Never moves back.
 *
 * The cursor trails the newest row by OVERLAP_MS because mutations commit out
 * of syncedAt order: a row stamped earlier can become visible after a later
 * stamp, and the overlap picks it up on the next query.
 */
export function nextSince(since: number, delta: SubmissionsDelta<SyncRow>): number {
  if (delta.rows.length === 0) return since;
  if (!delta.more && delta.rows.length < ADVANCE_AT) return since;
  const top = delta.rows.reduce((max, r) => Math.max(max, r.syncedAt), -Infinity);
  let candidate = top - OVERLAP_MS;
  // A burst bigger than one page, all inside the overlap window. Step to just
  // below the top row so the next page still gets past it.
  if (delta.more && candidate <= since) candidate = top - 1;
  return candidate > since ? candidate : since;
}

/** Rows in the order the old by_event_team index read gave: team, then creation time. */
export function sortRows<R extends SyncRow>(map: Map<string, R>): R[] {
  return [...map.values()].sort((a, b) => a.teamNumber - b.teamNumber || a._creationTime - b._creationTime);
}

// ── IndexedDB ─────────────────────────────────────────────────────────────────

const DB_NAME = "falconscout_subs";
const DB_VERSION = 1;
const STORE = "events";
/** A record with another version is ignored, so the next read is a full refetch. */
const RECORD_VERSION = 1;
const PERSIST_DEBOUNCE_MS = 1_000;
/** Longest wait for the stored copy. A stuck IndexedDB must not keep a screen from subscribing. */
export const HYDRATE_TIMEOUT_MS = 2_000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Stored copies not written for this long are deleted on the first read of a session. */
const STALE_RECORD_MS = 30 * DAY_MS;

interface StoredRecord {
  eventKey: string;
  version: number;
  since: number;
  savedAt: number;
  rows: EventSubmissionRow[];
}

// The open connection and the open in progress. This tab drops its connection
// when another tab needs to upgrade the database, so it never blocks one.
let dbConn: IDBDatabase | null = null;
let opening: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbConn) return Promise.resolve(dbConn);
  opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    let gaveUp = false;
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
    };
    // Another tab still holds an older connection. Fail now, so callers treat
    // storage as unavailable. If the request finishes later, close it.
    req.onblocked = () => {
      gaveUp = true;
      reject(new Error("submissions database is blocked"));
    };
    req.onsuccess = () => {
      const conn = req.result;
      if (gaveUp) { conn.close(); return; }
      conn.onversionchange = () => {
        conn.close();
        if (dbConn === conn) dbConn = null;
      };
      // The browser can close it too (site data cleared). Reopen on the next call.
      conn.onclose = () => { if (dbConn === conn) dbConn = null; };
      dbConn = conn;
      resolve(conn);
    };
    req.onerror = () => reject(req.error);
  }).finally(() => { opening = null; }); // a failed open is retried on the next call
  return opening;
}

/** One read. Null when storage is unavailable. */
function readStore<T>(read: (store: IDBObjectStore) => IDBRequest<T>): Promise<T | null> {
  return openDb()
    .then((db) => new Promise<T | null>((resolve, reject) => {
      const tx = db.transaction(STORE, "readonly");
      const req = read(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    }))
    .catch(() => null);
}

/** Writes in one transaction. Failures are ignored: the memory copy still works. */
function writeStore(run: (store: IDBObjectStore) => void): Promise<void> {
  return openDb()
    .then((db) => new Promise<void>((resolve) => {
      const tx = db.transaction(STORE, "readwrite");
      run(tx.objectStore(STORE));
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    }))
    .catch(() => { /* storage unavailable */ });
}

/** A row the store can key and sort: an object with a string _id. */
const isStoredRow = (r: unknown): r is EventSubmissionRow =>
  typeof r === "object" && r !== null && typeof (r as { _id?: unknown })._id === "string";

async function readRecord(eventKey: string): Promise<StoredRecord | null> {
  const rec = await readStore<StoredRecord | undefined>((store) => store.get(eventKey));
  // A record that does not match this version's shape counts as missing.
  if (!rec || rec.version !== RECORD_VERSION || typeof rec.since !== "number") return null;
  if (!Array.isArray(rec.rows) || !rec.rows.every(isStoredRow)) return null;
  return rec;
}

/** Deletes stored copies that have not been written for STALE_RECORD_MS. */
function dropStaleRecords(): Promise<void> {
  const cutoff = Date.now() - STALE_RECORD_MS;
  return writeStore((store) => {
    const req = store.openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return;
      // A record with no date is dropped too: it cannot be trusted to be recent.
      const rec = cursor.value as Partial<StoredRecord> | undefined;
      if ((rec?.savedAt ?? 0) < cutoff) cursor.delete();
      cursor.continue();
    };
  });
}

// ── Memory ────────────────────────────────────────────────────────────────────

export interface EventSubmissionsState {
  /** The stored copy has been read, or storage is unavailable: safe to subscribe. */
  hydrated: boolean;
  /** Everything with syncedAt <= since has been fetched into `map`. */
  since: number;
  /** Sorted rows. Undefined until a stored copy or a server answer exists. */
  rows: EventSubmissionRow[] | undefined;
  map: Map<string, EventSubmissionRow>;
}

const states = new Map<string, EventSubmissionsState>();
const listeners = new Set<() => void>();
/**
 * Result objects already applied. Several hook instances receive the same
 * object, and a stale one must never re-add a row deleted since. A clear starts
 * a new set, so the same object handed back after a Clear Cache (unchanged
 * query args) fills the emptied store again.
 */
let applied = new WeakSet<object>();
/** Reads in flight, so each event is read once. */
const hydrating = new Map<string, Promise<void>>();
const persistTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** Bumped by clearSubmissionCache, so a read that started before it cannot bring its copy back. */
let generation = 0;
let housekeeping: Promise<void> | null = null;

function freshState(hydrated: boolean): EventSubmissionsState {
  return { hydrated, since: 0, rows: undefined, map: new Map() };
}

function notify(): void {
  for (const listener of listeners) listener();
}

export function subscribeSubmissions(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The state for an event: the same object until it changes. */
export function getSubmissionsState(eventKey: string): EventSubmissionsState {
  let state = states.get(eventKey);
  if (!state) {
    state = freshState(false);
    states.set(eventKey, state);
  }
  return state;
}

function setState(eventKey: string, state: EventSubmissionsState): void {
  states.set(eventKey, state);
  notify();
}

/** Old per-event copies that useCached kept in localStorage. They filled the 5 MB quota. */
const LEGACY_SUBMISSIONS_KEY = /^falconscout_convex_submissions_/;

/** Removes the legacy per-event copies from localStorage. Returns how many. */
export function removeLegacySubmissionCache(): number {
  let removed = 0;
  try {
    for (const k of Object.keys(localStorage)) {
      if (!LEGACY_SUBMISSIONS_KEY.test(k)) continue;
      localStorage.removeItem(k);
      removed++;
    }
  } catch { /* storage blocked */ }
  return removed;
}

async function loadStored(eventKey: string, gen: number): Promise<void> {
  if (!housekeeping) {
    removeLegacySubmissionCache();
    housekeeping = dropStaleRecords();
  }
  await housekeeping;
  const rec = await readRecord(eventKey);
  const held = getSubmissionsState(eventKey);
  // Skipped when cleared while reading, or when a server answer already arrived.
  if (gen === generation && rec && held.rows === undefined) {
    const map = new Map(rec.rows.map((r): [string, EventSubmissionRow] => [r._id, r]));
    setState(eventKey, { hydrated: true, since: rec.since, map, rows: sortRows(map) });
  }
}

/**
 * Loads the stored copy for an event, once per session. Resolves when the
 * event is ready to subscribe: with the copy, without one (none stored, storage
 * unavailable), or after HYDRATE_TIMEOUT_MS if IndexedDB never answers.
 */
export function hydrateSubmissions(eventKey: string): Promise<void> {
  if (getSubmissionsState(eventKey).hydrated) return Promise.resolve();
  const inFlight = hydrating.get(eventKey);
  if (inFlight) return inFlight;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const giveUp = new Promise<void>((resolve) => { timer = setTimeout(resolve, HYDRATE_TIMEOUT_MS); });
  const run: Promise<void> = Promise.race([loadStored(eventKey, generation), giveUp]).finally(() => {
    clearTimeout(timer);
    // A clear may have dropped this run, and a newer run may own the entry now.
    if (hydrating.get(eventKey) === run) hydrating.delete(eventKey);
    const held = getSubmissionsState(eventKey);
    if (!held.hydrated) setState(eventKey, { ...held, hydrated: true });
  });
  hydrating.set(eventKey, run);
  return run;
}

function persistNow(eventKey: string): void {
  const { since, rows } = getSubmissionsState(eventKey);
  if (!rows) return;
  const record: StoredRecord = { eventKey, version: RECORD_VERSION, since, savedAt: Date.now(), rows };
  void writeStore((store) => { store.put(record, eventKey); });
}

function schedulePersist(eventKey: string): void {
  clearTimeout(persistTimers.get(eventKey));
  persistTimers.set(eventKey, setTimeout(() => {
    persistTimers.delete(eventKey);
    persistNow(eventKey);
  }, PERSIST_DEBOUNCE_MS));
}

/**
 * Applies one query result for an event. `queriedSince` is the cursor the query
 * was sent with. Ignored: null (auth still settling), a store that is not
 * hydrated, and a result asked with a newer cursor than the store holds (sent
 * before a clear). Applying that one would move the cursor past rows the store
 * never got. A result object is applied once.
 */
export function applySubmissionsResult(
  eventKey: string,
  result: SubmissionsDelta<EventSubmissionRow> | null | undefined,
  queriedSince: number,
): void {
  if (!result || applied.has(result)) return;
  const cur = getSubmissionsState(eventKey);
  if (!cur.hydrated || queriedSince > cur.since) return;
  applied.add(result);
  const changed = applyDelta(cur.map, result);
  const since = nextSince(cur.since, result);
  if (changed === null && since === cur.since && cur.rows !== undefined) return;
  const map = changed ?? cur.map;
  setState(eventKey, {
    hydrated: cur.hydrated,
    since,
    map,
    rows: changed === null && cur.rows ? cur.rows : sortRows(map),
  });
  schedulePersist(eventKey);
}

/**
 * Forgets every event's copy, in memory and on disk. Sign-out and Settings →
 * Clear Cache call it. Every event becomes unhydrated, so a screen still mounted
 * re-reads the (now empty) store and subscribes from since 0.
 */
export async function clearSubmissionCache(): Promise<void> {
  generation++;
  for (const timer of persistTimers.values()) clearTimeout(timer);
  persistTimers.clear();
  hydrating.clear();
  applied = new WeakSet<object>();
  for (const eventKey of states.keys()) states.set(eventKey, freshState(false));
  // Registered before notify, so any re-hydrate's read runs after this clear.
  const cleared = writeStore((store) => { store.clear(); });
  notify();
  await cleared;
}

/** Tests only: forgets memory and closes the database, as a page load would. */
export function __resetSubmissionSyncForTests(): void {
  states.clear();
  applied = new WeakSet<object>();
  hydrating.clear();
  for (const timer of persistTimers.values()) clearTimeout(timer);
  persistTimers.clear();
  housekeeping = null;
  dbConn?.close();
  dbConn = null;
  opening = null;
  notify();
}

/** Tests only: how many hydrate reads are in flight. */
export function __pendingHydratesForTests(): number {
  return hydrating.size;
}
