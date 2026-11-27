// The event pack on this device (what it holds: convex/eventPack.ts).
//
// One copy per event, in its own IndexedDB database. It is not in
// persistentCache's store, because Settings → Clear Cache wipes that store and
// the pack must survive it. A copy is also kept in memory so screens read it
// synchronously once hydrated. Every storage call is guarded: private mode or
// blocked storage means "no offline copy", never a crash.
//
// Lifetime: a pack is dropped when its event is over (see packExpiresAt), when
// the admin switches to another event, or when another scout is on this device.
// Reconnecting never drops one; signing out clears them all.
//
// Ownership: a pack is only ever shown to the scout it was made for (visiblePack).

import type { FunctionReturnType } from "convex/server";
import type { api } from "../../convex/_generated/api";

export type EventPack = NonNullable<FunctionReturnType<typeof api.eventPack.getEventPack>>;

export interface StoredPack {
  eventKey: string;
  savedAt: number;
  pack: EventPack;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** Lifetime of a pack whose event has no schedule to end it: 7 days after the last save. */
const UNSCHEDULED_LIFETIME_MS = 7 * DAY_MS;

// ── Pure ──────────────────────────────────────────────────────────────────────

/** When a pack stops being kept: the event's end, or a week after the last save if unknown. */
export function packExpiresAt(pack: Pick<EventPack, "endsAt">, savedAt: number): number {
  return pack.endsAt ?? savedAt + UNSCHEDULED_LIFETIME_MS;
}

/**
 * Keys of the packs to delete: expired ones, every pack for an event other than
 * the current one, and every pack made for another scout. A null event or viewer
 * means it isn't known yet, so nothing counts as "other" then.
 */
export function packsToEvict(
  entries: StoredPack[],
  currentEventKey: string | null,
  now: number,
  viewerId: string | null = null,
): string[] {
  return entries
    .filter((e) =>
      (currentEventKey !== null && e.eventKey !== currentEventKey) ||
      (viewerId !== null && e.pack.userId !== viewerId) ||
      packExpiresAt(e.pack, e.savedAt) <= now,
    )
    .map((e) => e.eventKey);
}

/**
 * The pack a screen may show: only one made for `viewerId`. Undefined while the
 * viewer or the pack is unknown, so another scout's copy is never shown.
 */
export function visiblePack(
  pack: EventPack | null | undefined,
  viewerId: string | null,
): EventPack | null | undefined {
  if (pack === undefined || viewerId === null) return undefined;
  if (pack === null) return null;
  return pack.userId === viewerId ? pack : undefined;
}

/** True when a stored record is still the one a sync read, so deleting it is safe. */
export function isUnchanged(current: { savedAt: number } | undefined, read: { savedAt: number }): boolean {
  return current !== undefined && current.savedAt === read.savedAt;
}

/**
 * Resolves once `work` settles, or after `ms` if it has not. Never rejects, so a
 * best-effort step cannot hold up whatever waits on it.
 */
export function withTimeout(work: Promise<unknown>, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => resolve(), ms);
    const done = () => { clearTimeout(timer); resolve(); };
    work.then(done, done);
  });
}

// localStorage copies of the per-query results the pack replaces.
const LEGACY_SCHEDULE_KEY = /^falconscout_convex_my_(assignments|pit_rotations|pit_scouting_team|pit_checkins)_/;

/** Removes the legacy per-query schedule caches from localStorage. Returns how many. */
export function removeLegacyScheduleCache(): number {
  let removed = 0;
  try {
    for (const k of Object.keys(localStorage)) {
      if (!LEGACY_SCHEDULE_KEY.test(k)) continue;
      localStorage.removeItem(k);
      removed++;
    }
  } catch { /* storage blocked */ }
  return removed;
}

// ── IndexedDB ─────────────────────────────────────────────────────────────────

const DB_NAME = "falconscout_pack";
const DB_VERSION = 2;
const PACKS = "packs";
const META = "meta";
const ADMIN_EVENT = "adminEvent";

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
      for (const name of [PACKS, META]) {
        if (!req.result.objectStoreNames.contains(name)) req.result.createObjectStore(name);
      }
    };
    // Another tab still holds an older connection. Fail now, so callers treat
    // storage as unavailable. The request may finish later; if it does, close it.
    req.onblocked = () => {
      gaveUp = true;
      reject(new Error("event pack database is blocked"));
    };
    req.onsuccess = () => {
      const conn = req.result;
      if (gaveUp) { conn.close(); return; }
      conn.onversionchange = () => {
        conn.close();
        if (dbConn === conn) dbConn = null;
      };
      // The browser can close it too (site data cleared) — reopen next call.
      conn.onclose = () => { if (dbConn === conn) dbConn = null; };
      dbConn = conn;
      resolve(conn);
    };
    req.onerror = () => reject(req.error);
  }).finally(() => { opening = null; }); // a failed open is retried on the next call
  return opening;
}

/** One read from a store. Null when storage is unavailable. */
function readStore<T>(name: string, read: (store: IDBObjectStore) => IDBRequest<T>): Promise<T | null> {
  return openDb()
    .then((db) => new Promise<T | null>((resolve, reject) => {
      const tx = db.transaction(name, "readonly");
      const req = read(tx.objectStore(name));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    }))
    .catch(() => null);
}

/** Writes in one transaction. Failures are ignored: the memory copy still works. */
function writeStore(name: string, run: (store: IDBObjectStore) => void): Promise<void> {
  return openDb()
    .then((db) => new Promise<void>((resolve) => {
      const tx = db.transaction(name, "readwrite");
      run(tx.objectStore(name));
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    }))
    .catch(() => { /* storage unavailable */ });
}

async function readStoredPacks(): Promise<StoredPack[]> {
  const rows = await readStore<StoredPack[]>(PACKS, (store) => store.getAll());
  return rows ?? [];
}

async function readRememberedEventKey(): Promise<string | null> {
  const key = await readStore<unknown>(META, (store) => store.get(ADMIN_EVENT));
  return typeof key === "string" ? key : null;
}

/**
 * Deletes the records that are still the ones a sync read. A save that landed
 * after the read has a newer savedAt and survives.
 */
function deleteUnchanged(read: StoredPack[]): void {
  if (read.length === 0) return;
  void writeStore(PACKS, (store) => {
    for (const r of read) {
      const req = store.get(r.eventKey);
      req.onsuccess = () => {
        if (isUnchanged(req.result as StoredPack | undefined, r)) store.delete(r.eventKey);
      };
    }
  });
}

// ── Memory ────────────────────────────────────────────────────────────────────

/** `pack` is null when the server holds no pack for this viewer (signed out, or not on the roster). */
interface Slot {
  savedAt: number;
  pack: EventPack | null;
}

const slots = new Map<string, Slot>();
let rememberedEventKey: string | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function subscribeEventPack(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The current copy for an event, or undefined when none is held. Same object until it changes. */
export function getEventPackSlot(eventKey: string | null): Slot | undefined {
  return eventKey === null ? undefined : slots.get(eventKey);
}

/** The admin event this device last saw. Read by the pack when the live lookup is missing. */
export function getRememberedEventKey(): string | null {
  return rememberedEventKey;
}

export function rememberEventKey(eventKey: string): void {
  if (rememberedEventKey === eventKey) return;
  rememberedEventKey = eventKey;
  notify();
  void writeStore(META, (store) => { store.put(eventKey, ADMIN_EVENT); });
}

/** Keeps a fresh copy from the server, in memory and on disk. */
export function savePack(eventKey: string, pack: EventPack, savedAt = Date.now()): void {
  slots.set(eventKey, { savedAt, pack });
  notify();
  void writeStore(PACKS, (store) => { store.put({ eventKey, savedAt, pack } satisfies StoredPack, eventKey); });
}

/**
 * The server answered with no pack for this viewer. Replaces a pack made for
 * someone else, but keeps one made for this viewer, so a momentary null while
 * auth settles never hides it. Does nothing while the viewer is unknown.
 */
export function markNoPack(eventKey: string, viewerId: string | null): void {
  if (viewerId === null) return;
  const held = slots.get(eventKey);
  if (held?.pack === null) return;
  if (held?.pack && held.pack.userId === viewerId) return;
  slots.set(eventKey, { savedAt: 0, pack: null });
  notify();
}

/**
 * Loads stored packs into memory and deletes the ones that should go. Runs on
 * startup and whenever the admin event or the viewer changes. Null values mean
 * "not known yet": nothing is dropped for being another event or scout then.
 */
export async function syncStoredPacks(
  currentEventKey: string | null,
  viewerId: string | null,
  now = Date.now(),
): Promise<void> {
  const [entries, remembered] = await Promise.all([readStoredPacks(), readRememberedEventKey()]);
  if (rememberedEventKey === null && remembered !== null) rememberedEventKey = remembered;

  const dropKeys = new Set(packsToEvict(entries, currentEventKey, now, viewerId));
  const drop = entries.filter((e) => dropKeys.has(e.eventKey));
  deleteUnchanged(drop);
  for (const e of drop) {
    // Memory follows disk: only the copy that was read is dropped, never a newer live save.
    if (isUnchanged(slots.get(e.eventKey), e)) slots.delete(e.eventKey);
  }
  for (const e of entries) {
    if (dropKeys.has(e.eventKey)) continue;
    const held = slots.get(e.eventKey);
    if (!held || held.savedAt < e.savedAt) slots.set(e.eventKey, { savedAt: e.savedAt, pack: e.pack });
  }
  notify();
}

/** Sign-out: forget every pack, in memory and on disk. */
export async function clearAllPacks(): Promise<void> {
  slots.clear();
  notify();
  await writeStore(PACKS, (store) => { store.clear(); });
}
