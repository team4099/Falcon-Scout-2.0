/**
 * The event submissions store (src/lib/submissionSync.ts): delta application,
 * cursor movement, sort order, and the IndexedDB copy. fake-indexeddb is loaded
 * for this file only. eventPack.test.ts relies on IndexedDB being absent.
 */
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  ADVANCE_AT,
  HYDRATE_TIMEOUT_MS,
  OVERLAP_MS,
  __pendingHydratesForTests,
  __resetSubmissionSyncForTests,
  applyDelta,
  applySubmissionsResult,
  clearSubmissionCache,
  getSubmissionsState,
  hydrateSubmissions,
  nextSince,
  removeLegacySubmissionCache,
  sortRows,
  type EventSubmissionRow,
  type SubmissionsDelta,
} from "./submissionSync";

const BASE = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

/** A row with only the fields the store reads, cast to the full Doc type. */
function doc(id: string, syncedAt: number, teamNumber = 1, creation = syncedAt): EventSubmissionRow {
  return { _id: id, _creationTime: creation, teamNumber, syncedAt, eventKey: "evA", templateId: "t", matchNumber: 1, data: "{}" } as unknown as EventSubmissionRow;
}

function delta(rows: EventSubmissionRow[], more = false, deletedIds: string[] = []): SubmissionsDelta {
  return { rows, more, deletedIds };
}

function asMap(rows: EventSubmissionRow[]): Map<string, EventSubmissionRow> {
  return new Map(rows.map((r) => [r._id, r] as const));
}

/** Applies a result the way the hook does: with the cursor the store holds now. */
function apply(eventKey: string, result: SubmissionsDelta | null): void {
  applySubmissionsResult(eventKey, result, getSubmissionsState(eventKey).since);
}

/** Hydrates an event with no stored copy, so the store accepts results for it. */
const ready = (eventKey: string) => hydrateSubmissions(eventKey);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// ── IndexedDB, read and written straight from the test ────────────────────────

function openRaw(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("falconscout_subs", 1);
    req.onupgradeneeded = () => { req.result.createObjectStore("events"); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function rawTx<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openRaw();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction("events", mode);
      const req = run(tx.objectStore("events"));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

const rawGet = (key: string) => rawTx<unknown>("readonly", (s) => s.get(key));
const rawPut = (key: string, value: unknown) => rawTx("readwrite", (s) => s.put(value, key));

function deleteDb(): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase("falconscout_subs");
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

/** Waits for the debounced write (about 1 s) to reach IndexedDB. */
function waitForStored(eventKey: string): Promise<void> {
  return vi.waitFor(async () => {
    expect(await rawGet(eventKey)).toBeDefined();
  }, { timeout: 3000 });
}

beforeEach(async () => {
  __resetSubmissionSyncForTests();
  localStorage.clear();
  await deleteDb();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// ── Pure ──────────────────────────────────────────────────────────────────────

describe("applyDelta", () => {
  test("upserts new rows and replaces changed ones, without touching prev", () => {
    const prev = asMap([doc("a", 1, 1), doc("b", 2, 2)]);
    const next = applyDelta(prev, delta([doc("b", 5, 2), doc("c", 3, 3)]));
    expect(next?.size).toBe(3);
    expect(next?.get("b")?.syncedAt).toBe(5);
    expect(next?.get("c")).toBeDefined();
    expect(prev.get("b")?.syncedAt).toBe(2);
    expect(prev.size).toBe(2);
  });

  test("drops deleted ids", () => {
    const next = applyDelta(asMap([doc("a", 1), doc("b", 2)]), delta([], false, ["a"]));
    expect(next?.has("a")).toBe(false);
    expect(next?.has("b")).toBe(true);
  });

  test("returns null when nothing changed", () => {
    const prev = asMap([doc("a", 1, 1)]);
    expect(applyDelta(prev, delta([doc("a", 1, 1)]))).toBeNull();
    expect(applyDelta(prev, delta([], false, ["unknown"]))).toBeNull();
  });
});

describe("nextSince", () => {
  test("a small tail keeps the cursor", () => {
    expect(nextSince(100, delta([doc("a", 5000)]))).toBe(100);
  });

  test("no rows keep the cursor, even when more is set", () => {
    expect(nextSince(42, delta([], true))).toBe(42);
  });

  test("ADVANCE_AT rows or more move the cursor to the newest row minus the overlap", () => {
    expect(OVERLAP_MS).toBe(120_000);
    const rows = Array.from({ length: ADVANCE_AT }, (_, i) => doc(`r${i}`, 1_000_000 + i));
    expect(nextSince(0, delta(rows))).toBe(1_000_000 + ADVANCE_AT - 1 - OVERLAP_MS);
  });

  test("more=true moves the cursor even with a short tail", () => {
    expect(nextSince(0, delta([doc("a", 1_000_000)], true))).toBe(1_000_000 - OVERLAP_MS);
  });

  test("a burst bigger than a page inside the overlap steps to just below the top row", () => {
    const since = 1_000_000;
    const rows = Array.from({ length: 300 }, (_, i) => doc(`r${i}`, since + 1 + i));
    expect(nextSince(since, delta(rows, true))).toBe(since + 300 - 1);
  });

  test("never moves the cursor back", () => {
    const since = 10_000_000;
    const rows = Array.from({ length: 30 }, (_, i) => doc(`r${i}`, since + 1 + i));
    expect(nextSince(since, delta(rows))).toBe(since);
    expect(nextSince(since, delta([doc("a", since + 1)], true))).toBe(since);
  });
});

describe("sortRows", () => {
  test("orders by team number, then creation time", () => {
    const rows = [doc("a", 1, 7, 300), doc("b", 1, 2, 500), doc("c", 1, 7, 100), doc("d", 1, 2, 50)];
    expect(sortRows(asMap(rows)).map((r) => r._id)).toEqual(["d", "b", "c", "a"]);
  });
});

// ── Store ─────────────────────────────────────────────────────────────────────

describe("the store", () => {
  test("a null result changes nothing; an empty answer makes rows []", async () => {
    await ready("evF");
    const before = getSubmissionsState("evF");
    applySubmissionsResult("evF", null, 0);
    expect(getSubmissionsState("evF")).toBe(before);
    expect(before.rows).toBeUndefined();

    apply("evF", delta([]));
    expect(getSubmissionsState("evF").rows).toEqual([]);
  });

  test("the state object is the same until something changes", async () => {
    await ready("evG");
    apply("evG", delta([doc("g1", BASE)]));
    const state = getSubmissionsState("evG");
    expect(getSubmissionsState("evG")).toBe(state);
    // Another hook's copy of the same row: nothing new to show.
    apply("evG", delta([doc("g1", BASE)]));
    expect(getSubmissionsState("evG")).toBe(state);
  });

  test("a result object is applied once, even when several hooks deliver it", async () => {
    await ready("evE");
    const first = delta([doc("d1", BASE)]);
    apply("evE", first);
    apply("evE", first);
    expect(getSubmissionsState("evE").rows).toHaveLength(1);

    // The row is deleted, then the same stale object arrives again: it must not come back.
    apply("evE", delta([], false, ["d1"]));
    apply("evE", first);
    expect(getSubmissionsState("evE").rows).toEqual([]);
  });

  test("after a clear, the same result object handed back fills the emptied store", async () => {
    await ready("evR");
    const answer = delta([doc("r1", BASE)]);
    apply("evR", answer);
    await clearSubmissionCache();
    await ready("evR");
    // Unchanged query args (since 0): Convex hands back the very same object.
    apply("evR", answer);
    expect(getSubmissionsState("evR").rows?.map((r) => r._id)).toEqual(["r1"]);
  });

  test("with no IndexedDB, hydrate still resolves and the store works from memory", async () => {
    vi.stubGlobal("indexedDB", undefined);
    await ready("evH");
    expect(getSubmissionsState("evH").hydrated).toBe(true);
    expect(getSubmissionsState("evH").rows).toBeUndefined();

    apply("evH", delta([doc("h1", BASE)]));
    expect(getSubmissionsState("evH").rows).toHaveLength(1);
  });

  test("if IndexedDB never answers, hydrate gives up after HYDRATE_TIMEOUT_MS", async () => {
    // An open request that never fires, as a stuck browser might leave it.
    vi.stubGlobal("indexedDB", { open: () => ({}) });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const done = hydrateSubmissions("evS");
      await vi.advanceTimersByTimeAsync(HYDRATE_TIMEOUT_MS);
      await done;
    } finally {
      vi.useRealTimers();
    }
    expect(getSubmissionsState("evS").hydrated).toBe(true);
    expect(getSubmissionsState("evS").rows).toBeUndefined();
  });

  test("clearSubmissionCache forgets memory and the stored copy", async () => {
    await ready("evC");
    apply("evC", delta([doc("c1", BASE)]));
    await waitForStored("evC");
    const before = getSubmissionsState("evC");

    await clearSubmissionCache();

    const after = getSubmissionsState("evC");
    expect(after).not.toBe(before);
    // Unhydrated: a screen still mounted re-reads the (now empty) store before it subscribes.
    expect(after.hydrated).toBe(false);
    expect(after.since).toBe(0);
    expect(after.rows).toBeUndefined();
    expect(await rawGet("evC")).toBeUndefined();
  });

  test("a result arriving after a clear, while unhydrated, is ignored and never stored", async () => {
    await ready("evU");
    apply("evU", delta([doc("u1", BASE)]));
    await waitForStored("evU");

    await clearSubmissionCache();
    applySubmissionsResult("evU", delta([doc("u2", BASE + 1)]), 0);
    expect(getSubmissionsState("evU").rows).toBeUndefined();

    // Past the debounce: a write would have landed by now.
    await sleep(1_100);
    expect(await rawGet("evU")).toBeUndefined();
    expect(getSubmissionsState("evU").rows).toBeUndefined();
  });

  test("a result asked with a newer cursor than the store holds is ignored, before and after a clear", async () => {
    const rows = Array.from({ length: ADVANCE_AT + 5 }, (_, i) => doc(`q${i}`, BASE + i));
    await ready("evQ");
    apply("evQ", delta(rows));
    const before = getSubmissionsState("evQ");
    expect(before.since).toBeGreaterThan(0);

    applySubmissionsResult("evQ", delta([doc("late", BASE + 500)]), before.since + 1);
    expect(getSubmissionsState("evQ")).toBe(before);

    // After a clear the store is back at since 0. A result fetched at the old cursor must not move it.
    await clearSubmissionCache();
    await ready("evQ");
    applySubmissionsResult("evQ", delta(rows), before.since);
    expect(getSubmissionsState("evQ").since).toBe(0);
    expect(getSubmissionsState("evQ").rows).toBeUndefined();
  });

  test("a hydrate started before a clear cannot remove the entry of one started after it", async () => {
    // IndexedDB never answers, so each read waits for its give-up timer.
    vi.stubGlobal("indexedDB", { open: () => ({}) });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      void hydrateSubmissions("evJ");                  // first read, waiting on IndexedDB
      await vi.advanceTimersByTimeAsync(1_000);
      void clearSubmissionCache();                     // drops the first read's entry
      void hydrateSubmissions("evJ");                  // second read, now the entry
      expect(__pendingHydratesForTests()).toBe(1);
      await vi.advanceTimersByTimeAsync(HYDRATE_TIMEOUT_MS - 1_000); // first read gives up
      expect(__pendingHydratesForTests()).toBe(1);     // the second read still owns the entry
      await vi.advanceTimersByTimeAsync(1_000);        // second read gives up
      expect(__pendingHydratesForTests()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a read that finishes after a clear does not restore the copy it found", async () => {
    await rawPut("evK", { eventKey: "evK", version: 1, since: 5, savedAt: Date.now(), rows: [doc("k1", BASE)] });
    const pending = hydrateSubmissions("evK");
    await clearSubmissionCache();
    await pending;
    const state = getSubmissionsState("evK");
    expect(state.hydrated).toBe(true);
    expect(state.rows).toBeUndefined();
    expect(state.since).toBe(0);
  });
});

// ── IndexedDB ─────────────────────────────────────────────────────────────────

describe("the stored copy", () => {
  test("comes back after a reload, with its cursor", async () => {
    await ready("evA");
    const rows = Array.from({ length: ADVANCE_AT + 5 }, (_, i) => doc(`r${i}`, BASE + i, 1 + (i % 3)));
    apply("evA", delta(rows));
    const since = getSubmissionsState("evA").since;
    expect(since).toBe(BASE + ADVANCE_AT + 4 - OVERLAP_MS);
    await waitForStored("evA");

    // A page reload: memory is gone, the database is only reopened.
    __resetSubmissionSyncForTests();
    await hydrateSubmissions("evA");

    const state = getSubmissionsState("evA");
    expect(state.hydrated).toBe(true);
    expect(state.since).toBe(since);
    expect(state.rows?.map((r) => r._id).sort()).toEqual(rows.map((r) => r._id).sort());
  });

  test("a record with another version is ignored, so the next read is a full refetch", async () => {
    await rawPut("evB", { eventKey: "evB", version: 2, since: 99, savedAt: Date.now(), rows: [doc("x", 1)] });
    await hydrateSubmissions("evB");
    const state = getSubmissionsState("evB");
    expect(state.hydrated).toBe(true);
    expect(state.since).toBe(0);
    expect(state.rows).toBeUndefined();
  });

  test("records not written for 30 days are deleted on the first read of a session", async () => {
    const now = Date.now();
    await rawPut("old", { eventKey: "old", version: 1, since: 5, savedAt: now - 31 * DAY, rows: [] });
    await rawPut("fresh", { eventKey: "fresh", version: 1, since: 5, savedAt: now, rows: [] });

    await hydrateSubmissions("old");

    expect(await rawGet("old")).toBeUndefined();
    expect(await rawGet("fresh")).toBeDefined();
    expect(getSubmissionsState("old").rows).toBeUndefined();
  });

  test("a stored copy with a malformed row is ignored, and hydrate still resolves", async () => {
    await rawPut("bad", { eventKey: "bad", version: 1, since: 5, savedAt: Date.now(), rows: [null, doc("b1", BASE)] });
    await hydrateSubmissions("bad");
    const state = getSubmissionsState("bad");
    expect(state.hydrated).toBe(true);
    expect(state.rows).toBeUndefined();
    expect(state.since).toBe(0);
  });
});

describe("legacy localStorage copies", () => {
  test("removes the per-event submissions copies and leaves my_submissions alone", () => {
    localStorage.setItem("falconscout_convex_submissions_evD", "[]");
    localStorage.setItem("falconscout_convex_my_submissions_evD", "[]");

    expect(removeLegacySubmissionCache()).toBe(1);
    expect(localStorage.getItem("falconscout_convex_submissions_evD")).toBeNull();
    expect(localStorage.getItem("falconscout_convex_my_submissions_evD")).toBe("[]");
  });

  test("the first hydrate of a session removes them too", async () => {
    localStorage.setItem("falconscout_convex_submissions_evI", "[]");
    await hydrateSubmissions("evI");
    expect(localStorage.getItem("falconscout_convex_submissions_evI")).toBeNull();
  });
});
