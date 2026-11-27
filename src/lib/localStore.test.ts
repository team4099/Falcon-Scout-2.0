import "fake-indexeddb/auto";

// IndexedDB is provided by fake-indexeddb for this file only. eventPack.test.ts
// relies on IndexedDB being absent, so this must not move into test-setup.ts.

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  __resetLocalStoreForTests,
  hydrateLocalStore,
  readLocal,
  removeLocal,
  subscribeLocalSaveFailures,
  updateLocal,
  type LocalKey,
} from "./localStore";
import { clearAllCache } from "./persistentCache";

const QUEUE: LocalKey = "falconscout_offline_queue";
const BUFFERS: LocalKey = "falconscout_chunk_buffers";
const sample = [{ id: "a1", offlineId: "a1" }];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Sets a key to a value in one step. */
const setLocal = <T>(key: LocalKey, value: T) => updateLocal<T>(key, value, () => value);

/** A minimal form submission for the offline queue. */
const submission = (offlineId: string) => ({
  offlineId, templateId: "t", eventKey: "e", matchNumber: 1, teamNumber: 1, data: "{}",
});

/** Writes a key straight into IndexedDB, as an earlier session would have left it. */
function seedIdb(key: LocalKey, value: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("falconscout_local", 1);
    open.onupgradeneeded = () => { open.result.createObjectStore("kv"); };
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const conn = open.result;
      const tx = conn.transaction("kv", "readwrite");
      tx.objectStore("kv").put(value, key);
      tx.oncomplete = () => { conn.close(); resolve(); };
      tx.onerror = () => { conn.close(); reject(tx.error); };
    };
  });
}

/** Deletes the local database so each test starts with nothing stored. */
function deleteLocalDb(): Promise<void> {
  return new Promise((resolve) => {
    const req = indexedDB.deleteDatabase("falconscout_local");
    req.onsuccess = () => resolve();
    req.onerror = () => resolve();
    req.onblocked = () => resolve();
  });
}

/** Reads a key straight from IndexedDB, bypassing every in-memory mirror. */
function readIdb(key: LocalKey): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("falconscout_local", 1);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const conn = open.result;
      const get = conn.transaction("kv", "readonly").objectStore("kv").get(key);
      get.onsuccess = () => { conn.close(); resolve(get.result); };
      get.onerror = () => { conn.close(); reject(get.error); };
    };
  });
}

beforeEach(async () => {
  __resetLocalStoreForTests();
  localStorage.clear();
  await deleteLocalDb();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("migration from localStorage", () => {
  test("moves a localStorage queue into IndexedDB and drops the localStorage copy", async () => {
    localStorage.setItem(QUEUE, JSON.stringify(sample));

    expect(await hydrateLocalStore()).toBe("idb");
    expect(readLocal(QUEUE, [])).toEqual(sample);
    expect(localStorage.getItem(QUEUE)).toBeNull();

    // A fresh start has no localStorage copy left, so the queue must come from IndexedDB.
    __resetLocalStoreForTests();
    expect(await hydrateLocalStore()).toBe("idb");
    expect(readLocal(QUEUE, [])).toEqual(sample);
  });

  test("when both copies exist they merge: nothing is lost and the localStorage copy is removed", async () => {
    const stored = { id: "a1", offlineId: "a1", timestamp: 1 };
    const leftover = { id: "stale", offlineId: "stale", timestamp: 2 };
    await hydrateLocalStore();
    await setLocal(QUEUE, [stored]);
    __resetLocalStoreForTests();
    localStorage.setItem(QUEUE, JSON.stringify([leftover]));

    expect(await hydrateLocalStore()).toBe("idb");
    expect(readLocal(QUEUE, [])).toEqual([stored, leftover]);
    expect(localStorage.getItem(QUEUE)).toBeNull();
  });

  test("hydration is idempotent and returns the same mode on every call", async () => {
    expect(await hydrateLocalStore()).toBe("idb");
    expect(await hydrateLocalStore()).toBe("idb");
  });

  test("before hydration, reads come from localStorage", () => {
    localStorage.setItem(QUEUE, JSON.stringify(sample));
    expect(readLocal(QUEUE, [])).toEqual(sample);
  });
});

describe("writes", () => {
  test("a write is visible to the next synchronous read and persists across a restart", async () => {
    await hydrateLocalStore();
    const value = [{ id: "w1", offlineId: "w1" }];

    const saved = setLocal(QUEUE, value);
    expect(readLocal(QUEUE, [])).toEqual(value);
    await expect(saved).resolves.toBe(true);

    __resetLocalStoreForTests();
    await hydrateLocalStore();
    expect(readLocal(QUEUE, [])).toEqual(value);
  });

  test("removeLocal deletes the key from IndexedDB", async () => {
    await hydrateLocalStore();
    await setLocal(QUEUE, sample);
    await expect(removeLocal(QUEUE)).resolves.toBe(true);

    __resetLocalStoreForTests();
    await hydrateLocalStore();
    expect(readLocal(QUEUE, ["fallback"])).toEqual(["fallback"]);
  });

  test("updateLocal gives the updater the fallback when nothing is stored, and persists the result", async () => {
    await hydrateLocalStore();
    await expect(updateLocal<string[]>(QUEUE, ["none"], (q) => [...q, "x"])).resolves.toBe(true);
    expect(readLocal(QUEUE, [])).toEqual(["none", "x"]);

    __resetLocalStoreForTests();
    await hydrateLocalStore();
    expect(readLocal(QUEUE, [])).toEqual(["none", "x"]);
  });
});

describe("save failures", () => {
  test("an aborted IndexedDB write resolves false and notifies the failure listeners", async () => {
    await hydrateLocalStore();
    const failed: LocalKey[] = [];
    const unsubscribe = subscribeLocalSaveFailures((key) => failed.push(key));
    vi.spyOn(console, "error").mockImplementation(() => {});

    // A quota error aborts the transaction. Simulate that on the next put.
    const realPut = IDBObjectStore.prototype.put;
    vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(
      function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore["put"]>) {
        const req = realPut.apply(this, args);
        this.transaction.abort();
        return req;
      },
    );

    await expect(setLocal(QUEUE, sample)).resolves.toBe(false);
    expect(failed).toEqual([QUEUE]);
    unsubscribe();
  });

  test("in localStorage mode a quota error resolves false and notifies the failure listeners", async () => {
    const failed: LocalKey[] = [];
    const unsubscribe = subscribeLocalSaveFailures((key) => failed.push(key));
    vi.spyOn(console, "error").mockImplementation(() => {});

    const real = localStorage;
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => real.getItem(k),
      removeItem: (k: string) => real.removeItem(k),
      setItem: () => { throw new DOMException("quota", "QuotaExceededError"); },
    });

    await expect(setLocal(QUEUE, sample)).resolves.toBe(false);
    expect(failed).toEqual([QUEUE]);
    unsubscribe();
  });
});

describe("regressions", () => {
  test("a write made in a fallback session survives the next IndexedDB hydrate", async () => {
    const a = { id: "A", offlineId: "A", timestamp: 1 };
    const b = { id: "B", offlineId: "B", timestamp: 2 };
    await hydrateLocalStore();
    await setLocal(QUEUE, [a]);
    __resetLocalStoreForTests();

    // Session 2: IndexedDB unavailable, so the scout's write lands in localStorage.
    vi.stubGlobal("indexedDB", undefined);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await hydrateLocalStore()).toBe("localStorage");
    await setLocal(QUEUE, [...readLocal<unknown[]>(QUEUE, []), b]);
    vi.unstubAllGlobals();
    __resetLocalStoreForTests();

    // Session 3: IndexedDB is back. Both writes must survive.
    expect(await hydrateLocalStore()).toBe("idb");
    expect(readLocal(QUEUE, [])).toEqual([a, b]);
  });

  test("a write issued while hydration is pending survives the merge", async () => {
    const a = { id: "A", offlineId: "A", timestamp: 1 };
    const c = { id: "C", offlineId: "C", timestamp: 2 };
    await hydrateLocalStore();
    await setLocal(QUEUE, [a]);
    __resetLocalStoreForTests();

    const hydrated = hydrateLocalStore();
    const saved = setLocal(QUEUE, [c]); // issued before hydration finishes
    expect(await hydrated).toBe("idb");
    await expect(saved).resolves.toBe(true);
    expect(readLocal(QUEUE, [])).toEqual([a, c]);

    __resetLocalStoreForTests();
    await hydrateLocalStore();
    expect(readLocal(QUEUE, [])).toEqual([a, c]);
    expect(await readIdb(QUEUE)).toEqual([a, c]);
  });

  test("if hydration falls back, a write made while it was pending stays in memory and localStorage", async () => {
    const c = { id: "C", offlineId: "C", timestamp: 2 };
    vi.stubGlobal("indexedDB", undefined);
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const hydrated = hydrateLocalStore();
    const saved = setLocal(QUEUE, [c]);
    expect(await hydrated).toBe("localStorage");
    await expect(saved).resolves.toBe(true);
    expect(readLocal(QUEUE, [])).toEqual([c]);
    expect(JSON.parse(localStorage.getItem(QUEUE) ?? "null")).toEqual([c]);
  });

  test("a timeout that fires mid-migration loses nothing: leftovers merge on the next hydrate", async () => {
    const q1 = { id: "Q1", offlineId: "Q1", timestamp: 1 };
    const q2 = { id: "Q2", offlineId: "Q2", timestamp: 2 };
    localStorage.setItem(QUEUE, JSON.stringify([q1]));

    // Make the 1 s timeout fire while the migration write is in flight.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let fired = false;
    const realPut = IDBObjectStore.prototype.put;
    vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(
      function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore["put"]>) {
        const req = realPut.apply(this, args);
        if (!fired) {
          fired = true;
          vi.advanceTimersByTime(1000);
        }
        return req;
      },
    );
    expect(await hydrateLocalStore(1000)).toBe("localStorage");
    vi.useRealTimers();
    vi.restoreAllMocks();

    // Session 2 runs on localStorage and adds a second item.
    __resetLocalStoreForTests();
    await setLocal(QUEUE, [...readLocal<unknown[]>(QUEUE, []), q2]);

    // Session 3: IndexedDB already holds q1 from the abandoned migration.
    __resetLocalStoreForTests();
    expect(await hydrateLocalStore()).toBe("idb");
    expect(readLocal(QUEUE, [])).toEqual([q1, q2]);
  });

  test("concurrent writes in two tabs leave no tab with a stale mirror", async () => {
    vi.resetModules();
    const tabA = await import("./localStore");
    vi.resetModules();
    const tabB = await import("./localStore");
    try {
      await tabA.hydrateLocalStore();
      await tabB.hydrateLocalStore();
      await Promise.all([
        tabA.updateLocal<Record<string, string>>(BUFFERS, {}, () => ({ w: "a" })),
        tabB.updateLocal<Record<string, string>>(BUFFERS, {}, () => ({ w: "b" })),
      ]);
      // Give the broadcasts and their re-reads time to land.
      await new Promise((resolve) => setTimeout(resolve, 100));

      const truth = await readIdb(BUFFERS);
      expect(tabA.readLocal(BUFFERS, {})).toEqual(truth);
      expect(tabB.readLocal(BUFFERS, {})).toEqual(truth);
    } finally {
      tabA.__resetLocalStoreForTests();
      tabB.__resetLocalStoreForTests();
    }
  });

  test("two tabs queuing at once keep both items: a stale mirror cannot overwrite another tab's write", async () => {
    vi.resetModules();
    const queueA = await import("./offlineQueue");
    const storeA = await import("./localStore");
    vi.resetModules();
    const queueB = await import("./offlineQueue");
    const storeB = await import("./localStore");
    try {
      await storeA.hydrateLocalStore();
      await storeB.hydrateLocalStore();
      const x = queueA.enqueueOfflineSubmission(submission("x"));
      await x.saved;
      await sleep(100); // tab B learns about x from tab A's broadcast

      // Both calls run before either tab hears about the other, so tab B's mirror still lacks y.
      const y = queueA.enqueueOfflineSubmission(submission("y"));
      const z = queueB.enqueueOfflineSubmission(submission("z"));
      await Promise.all([y.saved, z.saved]);
      await sleep(100);

      const truth = (await readIdb(QUEUE)) as { offlineId: string }[];
      expect(truth.map((s) => s.offlineId)).toEqual(["x", "y", "z"]);
      expect(queueA.getOfflineQueue()).toEqual(truth);
      expect(queueB.getOfflineQueue()).toEqual(truth);
    } finally {
      storeA.__resetLocalStoreForTests();
      storeB.__resetLocalStoreForTests();
    }
  });

  test("a tab learns about a merge that another tab's hydration committed", async () => {
    const x = { id: "X", offlineId: "X", timestamp: 1 };
    const leftover = { id: "L", offlineId: "L", timestamp: 2 };
    const w = { id: "W", offlineId: "W", timestamp: 3 };
    await seedIdb(QUEUE, [x]);
    vi.resetModules();
    const tabB = await import("./localStore");
    vi.resetModules();
    const tabA = await import("./localStore");
    try {
      await tabB.hydrateLocalStore(); // tab B's mirror: [x]
      localStorage.setItem(QUEUE, JSON.stringify([leftover])); // an older session's copy
      await tabA.hydrateLocalStore(); // tab A merges it into IndexedDB: [x, leftover]
      await sleep(100);

      expect(tabB.readLocal(QUEUE, [])).toEqual([x, leftover]);
      await tabB.updateLocal<unknown[]>(QUEUE, [], (queue) => [...queue, w]);
      expect(await readIdb(QUEUE)).toEqual([x, leftover, w]);
    } finally {
      tabA.__resetLocalStoreForTests();
      tabB.__resetLocalStoreForTests();
    }
  });
});

describe("failed updates", () => {
  type Item = { id: string };
  const x = { id: "x", offlineId: "x", timestamp: 1 };
  const a = { id: "A", offlineId: "A", timestamp: 2 };
  const withA = (q: Item[]) => [...q, a];
  const withoutX = (q: Item[]) => q.filter((s) => s.id !== "x");

  /** Makes localStorage refuse the next setItem, as a quota error would. */
  function refuseNextSetItem(): void {
    const real = localStorage;
    let failNext = true;
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => real.getItem(k),
      removeItem: (k: string) => real.removeItem(k),
      setItem: (k: string, v: string) => {
        if (failNext) {
          failNext = false;
          throw new DOMException("quota", "QuotaExceededError");
        }
        real.setItem(k, v);
      },
    });
  }

  test("IndexedDB: a failed update stays in memory, and the next successful update saves it", async () => {
    await hydrateLocalStore();
    await updateLocal<Item[]>(QUEUE, [], () => [x]);
    vi.spyOn(console, "error").mockImplementation(() => {});

    // Abort the next put, as a quota error would.
    const realPut = IDBObjectStore.prototype.put;
    let failNext = true;
    vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(
      function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore["put"]>) {
        const req = realPut.apply(this, args);
        if (failNext) {
          failNext = false;
          this.transaction.abort();
        }
        return req;
      },
    );
    await expect(updateLocal<Item[]>(QUEUE, [], withA)).resolves.toBe(false);
    expect(readLocal<Item[]>(QUEUE, [])).toEqual([x, a]);
    vi.restoreAllMocks();

    await expect(updateLocal<Item[]>(QUEUE, [], withoutX)).resolves.toBe(true);
    expect(readLocal<Item[]>(QUEUE, [])).toEqual([a]);
    expect(await readIdb(QUEUE)).toEqual([a]);

    __resetLocalStoreForTests();
    expect(await hydrateLocalStore()).toBe("idb");
    expect(readLocal<Item[]>(QUEUE, [])).toEqual([a]);
  });

  test("localStorage: a failed update stays in memory, and the next update saves it", async () => {
    localStorage.setItem(QUEUE, JSON.stringify([x]));
    vi.spyOn(console, "error").mockImplementation(() => {});
    refuseNextSetItem();

    await expect(updateLocal<Item[]>(QUEUE, [], withA)).resolves.toBe(false);
    expect(readLocal<Item[]>(QUEUE, [])).toEqual([x, a]);

    await expect(updateLocal<Item[]>(QUEUE, [], withoutX)).resolves.toBe(true);
    expect(readLocal<Item[]>(QUEUE, [])).toEqual([a]);
    vi.unstubAllGlobals();
    expect(JSON.parse(localStorage.getItem(QUEUE) ?? "null")).toEqual([a]);

    __resetLocalStoreForTests();
    expect(await hydrateLocalStore()).toBe("idb");
    expect(readLocal<Item[]>(QUEUE, [])).toEqual([a]);
  });

  test("localStorage: a failed save reaches IndexedDB at the next hydrate", async () => {
    localStorage.setItem(QUEUE, JSON.stringify([x]));
    vi.spyOn(console, "error").mockImplementation(() => {});
    refuseNextSetItem();

    await expect(updateLocal<Item[]>(QUEUE, [], withA)).resolves.toBe(false);
    vi.unstubAllGlobals();

    expect(await hydrateLocalStore()).toBe("idb");
    expect(readLocal<Item[]>(QUEUE, [])).toEqual([x, a]);
    expect(await readIdb(QUEUE)).toEqual([x, a]);
  });

  test("an updater that throws resolves false and leaves the mirror unchanged", async () => {
    await hydrateLocalStore();
    await updateLocal<Item[]>(QUEUE, [], () => [x]);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const failed: LocalKey[] = [];
    const unsubscribe = subscribeLocalSaveFailures((key) => failed.push(key));

    await expect(updateLocal<Item[]>(QUEUE, [], () => { throw new Error("bug"); })).resolves.toBe(false);
    expect(readLocal<Item[]>(QUEUE, [])).toEqual([x]);
    expect(failed).toEqual([QUEUE]);
    expect(await readIdb(QUEUE)).toEqual([x]);
    unsubscribe();
  });

  test("in localStorage mode a throwing updater resolves false and leaves the copy unchanged", async () => {
    localStorage.setItem(QUEUE, JSON.stringify([x]));
    vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(updateLocal<Item[]>(QUEUE, [], () => { throw new Error("bug"); })).resolves.toBe(false);
    expect(readLocal<Item[]>(QUEUE, [])).toEqual([x]);
    expect(JSON.parse(localStorage.getItem(QUEUE) ?? "null")).toEqual([x]);
  });

  test("a save that fails while hydrating is applied once, not twice", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    refuseNextSetItem();
    const hydrated = hydrateLocalStore();
    await expect(updateLocal<Item[]>(QUEUE, [], withA)).resolves.toBe(false);
    vi.unstubAllGlobals();

    expect(await hydrated).toBe("idb");
    expect(readLocal<Item[]>(QUEUE, [])).toEqual([a]);
    expect(await readIdb(QUEUE)).toEqual([a]);

    __resetLocalStoreForTests();
    expect(await hydrateLocalStore()).toBe("idb");
    expect(readLocal<Item[]>(QUEUE, [])).toEqual([a]);
  });

  test("a save that fails while hydrating, after an earlier save in the same hydration, is applied once", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const hydrated = hydrateLocalStore();
    await expect(updateLocal<Item[]>(QUEUE, [], () => [x])).resolves.toBe(true);
    refuseNextSetItem();
    await expect(updateLocal<Item[]>(QUEUE, [], withA)).resolves.toBe(false);
    vi.unstubAllGlobals();

    expect(await hydrated).toBe("idb");
    expect(readLocal<Item[]>(QUEUE, [])).toEqual([x, a]);
    expect(await readIdb(QUEUE)).toEqual([x, a]);

    __resetLocalStoreForTests();
    expect(await hydrateLocalStore()).toBe("idb");
    expect(readLocal<Item[]>(QUEUE, [])).toEqual([x, a]);
  });
});

describe("clearAllCache", () => {
  test("clears API caches but leaves localStore data alone", async () => {
    await hydrateLocalStore();
    await setLocal(QUEUE, sample);
    localStorage.setItem("falconscout_cache_tba_teams_2025chcmp", "{}");

    clearAllCache();
    expect(localStorage.getItem("falconscout_cache_tba_teams_2025chcmp")).toBeNull();
    expect(readLocal(QUEUE, [])).toEqual(sample);

    __resetLocalStoreForTests();
    await hydrateLocalStore();
    expect(readLocal(QUEUE, [])).toEqual(sample);
  });
});

describe("without IndexedDB", () => {
  test("hydration stays on localStorage and reads and writes still work", async () => {
    vi.stubGlobal("indexedDB", undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(await hydrateLocalStore()).toBe("localStorage");
    await expect(setLocal(QUEUE, sample)).resolves.toBe(true);
    expect(readLocal(QUEUE, [])).toEqual(sample);
    expect(JSON.parse(localStorage.getItem(QUEUE) ?? "null")).toEqual(sample);
    expect(warn).toHaveBeenCalled();
  });
});
