import { describe, expect, test, vi } from "vitest";
import { LOCAL_KEYS, type LocalKey } from "./localStore";
import {
  LOCAL_QR_BACKUP_FAILED_TOAST_ID,
  LOCAL_SAVE_FAILED_TOAST_ID,
  LOCAL_SCANNED_FAILED_TOAST_ID,
  LOCAL_SCAN_FAILED_TOAST_ID,
  LOCAL_STORE_DEGRADED_TOAST_ID,
  localSaveNotice,
  watchLocalStore,
  type LocalToastDeps,
} from "./localSaveToasts";

const QR_BACKUP: LocalKey = "falconscout_my_submissions";
const SCAN_BUFFER: LocalKey = "falconscout_chunk_buffers";
const SCANNED: LocalKey = "falconscout_scanned_submissions";
const QUEUE: LocalKey = "falconscout_offline_queue";

/** Fake subscription and toast calls. `fail(key)` plays the part of a failed save of that key. */
function fakeDeps() {
  const listeners = new Set<(key: LocalKey) => void>();
  const unsubscribe = vi.fn();
  const subscribe = vi.fn((listener: (key: LocalKey) => void) => {
    listeners.add(listener);
    return () => {
      unsubscribe();
      listeners.delete(listener);
    };
  });
  const error = vi.fn();
  const warning = vi.fn();
  return {
    deps: { subscribe, toast: { error, warning } } as unknown as LocalToastDeps,
    error,
    warning,
    unsubscribe,
    fail: (key: LocalKey) => listeners.forEach((listener) => listener(key)),
  };
}

describe("localSaveNotice", () => {
  test("every managed key maps to one of four notices", () => {
    const ids = new Set(LOCAL_KEYS.map((key) => localSaveNotice(key).id));
    expect([...ids].sort()).toEqual(
      [
        LOCAL_SAVE_FAILED_TOAST_ID,
        LOCAL_QR_BACKUP_FAILED_TOAST_ID,
        LOCAL_SCAN_FAILED_TOAST_ID,
        LOCAL_SCANNED_FAILED_TOAST_ID,
      ].sort(),
    );
  });

  test("the queue keys get the full, sticky warning with a close button", () => {
    const notQueue: readonly LocalKey[] = [QR_BACKUP, SCAN_BUFFER, SCANNED];
    const queueKeys = LOCAL_KEYS.filter((key) => !notQueue.includes(key));
    expect(queueKeys.length).toBeGreaterThan(0);
    for (const key of queueKeys) {
      expect(localSaveNotice(key)).toMatchObject({
        id: LOCAL_SAVE_FAILED_TOAST_ID,
        level: "error",
        duration: Infinity,
        closeButton: true,
      });
    }
    expect(localSaveNotice(QUEUE).description).toContain("will send when you're online");
  });

  test("scanned teammate data points to the Scanned from teammates list, not My QR Codes copies", () => {
    const notice = localSaveNotice(SCANNED);
    expect(notice).toMatchObject({
      id: LOCAL_SCANNED_FAILED_TOAST_ID,
      level: "error",
      duration: Infinity,
      closeButton: true,
    });
    expect(notice.description).toContain("Scanned from teammates");
    expect(notice.description).not.toContain("show it from My QR Codes");
    expect(notice.description).toContain("uploads when you're online");
  });

  test("the My QR Codes copy gets a milder warning that says the submission itself is unaffected", () => {
    const notice = localSaveNotice(QR_BACKUP);
    expect(notice).toMatchObject({ id: LOCAL_QR_BACKUP_FAILED_TOAST_ID, level: "warning" });
    expect(notice.duration).not.toBe(Infinity);
    expect(notice.description).toContain("not affected");
  });

  test("a partial scan does not promise that it will send", () => {
    const notice = localSaveNotice(SCAN_BUFFER);
    expect(notice).toMatchObject({ id: LOCAL_SCAN_FAILED_TOAST_ID, level: "error", closeButton: true });
    expect(notice.description).not.toContain("will send");
  });

  test("the four notices have distinct ids, so one never overwrites another", () => {
    const ids = [
      LOCAL_SAVE_FAILED_TOAST_ID,
      LOCAL_QR_BACKUP_FAILED_TOAST_ID,
      LOCAL_SCAN_FAILED_TOAST_ID,
      LOCAL_SCANNED_FAILED_TOAST_ID,
    ];
    expect(new Set(ids).size).toBe(4);
  });
});

describe("watchLocalStore", () => {
  test("on IndexedDB it shows no warning, and repeat failures reuse one error toast id", () => {
    const fake = fakeDeps();
    watchLocalStore("idb", fake.deps);

    expect(fake.warning).not.toHaveBeenCalled();
    fake.fail(QUEUE);
    fake.fail(QUEUE);

    expect(fake.error).toHaveBeenCalledTimes(2);
    for (const [, options] of fake.error.mock.calls) {
      expect(options).toMatchObject({ id: LOCAL_SAVE_FAILED_TOAST_ID, duration: Infinity, closeButton: true });
    }
  });

  test("a QR backup failure does not replace the full warning from a queue failure", () => {
    const fake = fakeDeps();
    watchLocalStore("idb", fake.deps);
    fake.fail(QUEUE);
    fake.fail(QR_BACKUP);

    const ids = [...fake.error.mock.calls, ...fake.warning.mock.calls].map(([, options]) => options.id);
    expect(ids).toEqual([LOCAL_SAVE_FAILED_TOAST_ID, LOCAL_QR_BACKUP_FAILED_TOAST_ID]);
    expect(fake.warning).toHaveBeenCalledTimes(1);
  });

  test("on the localStorage fallback it warns once that offline storage is limited", () => {
    const fake = fakeDeps();
    watchLocalStore("localStorage", fake.deps);

    expect(fake.warning).toHaveBeenCalledTimes(1);
    expect(fake.warning.mock.calls[0][1]).toMatchObject({ id: LOCAL_STORE_DEGRADED_TOAST_ID });
  });

  test("a save failure on the fallback still raises the error toast", () => {
    const fake = fakeDeps();
    watchLocalStore("localStorage", fake.deps);
    fake.fail(QUEUE);

    expect(fake.error).toHaveBeenCalledTimes(1);
    expect(fake.error.mock.calls[0][1]).toMatchObject({ id: LOCAL_SAVE_FAILED_TOAST_ID });
  });

  test("the returned function unsubscribes, so later failures are silent", () => {
    const fake = fakeDeps();
    const stop = watchLocalStore("idb", fake.deps);
    stop();

    expect(fake.unsubscribe).toHaveBeenCalledTimes(1);
    fake.fail(QUEUE);
    expect(fake.error).not.toHaveBeenCalled();
  });
});
