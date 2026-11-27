import { afterEach, describe, expect, test, vi } from "vitest";
import {
  confirmSaves,
  settleWithin,
  unsentSubmitNotice,
  type SaveOutcome,
  type UnsentPath,
} from "./saveOutcome";

afterEach(() => {
  vi.useRealTimers();
});

describe("settleWithin", () => {
  test("passes through a save that settles in time, true or false", async () => {
    await expect(settleWithin(Promise.resolve(true), 100)).resolves.toBe(true);
    await expect(settleWithin(Promise.resolve(false), 100)).resolves.toBe(false);
  });

  test("a rejected save counts as not confirmed", async () => {
    await expect(settleWithin(Promise.reject(new Error("boom")), 100)).resolves.toBe(false);
  });

  test("a save still pending at the limit counts as not confirmed", async () => {
    vi.useFakeTimers();
    const result = settleWithin(new Promise<boolean>(() => {}), 3000);
    await vi.advanceTimersByTimeAsync(3000);
    await expect(result).resolves.toBe(false);
  });

  test("a result that arrives after the limit does not change the answer", async () => {
    vi.useFakeTimers();
    let finish!: (ok: boolean) => void;
    const save = new Promise<boolean>((resolve) => { finish = resolve; });
    const result = settleWithin(save, 100);
    await vi.advanceTimersByTimeAsync(100);
    finish(true);
    await expect(result).resolves.toBe(false);
  });
});

describe("confirmSaves", () => {
  test("reports each save on its own, so one slow save does not hide the other", async () => {
    vi.useFakeTimers();
    const outcome = confirmSaves(Promise.resolve(true), new Promise<boolean>(() => {}), 500);
    await vi.advanceTimersByTimeAsync(500);
    await expect(outcome).resolves.toEqual({ copied: true, queued: false });
  });

  test("both saves confirmed gives both flags true", async () => {
    await expect(confirmSaves(Promise.resolve(true), Promise.resolve(true))).resolves.toEqual({
      copied: true,
      queued: true,
    });
  });
});

describe("unsentSubmitNotice", () => {
  const cases: Array<{ path: UnsentPath; outcome: SaveOutcome; level: string; text: string }> = [
    { path: "offline", outcome: { copied: true, queued: true }, level: "success", text: "Saved offline — will sync" },
    {
      path: "offline",
      outcome: { copied: false, queued: true },
      level: "warning",
      text: "Saved offline — will sync when connection returns. (QR backup copy couldn't be saved.)",
    },
    { path: "offline", outcome: { copied: true, queued: false }, level: "error", text: "It may still finish saving. Check My QR Codes before resubmitting" },
    { path: "offline", outcome: { copied: false, queued: false }, level: "error", text: "It may still finish saving. Check My QR Codes before resubmitting" },
    {
      path: "submit-failed",
      outcome: { copied: true, queued: true },
      level: "error",
      text: "Submission failed — saved offline instead.",
    },
    {
      path: "submit-failed",
      outcome: { copied: false, queued: true },
      level: "error",
      text: "Submission failed — saved offline; will sync when connection returns. (QR backup copy couldn't be saved.)",
    },
    {
      path: "submit-failed",
      outcome: { copied: true, queued: false },
      level: "error",
      text: "Submission failed — not confirmed as saved on this phone. It may still finish saving. Check My QR Codes before resubmitting",
    },
    {
      path: "submit-failed",
      outcome: { copied: false, queued: false },
      level: "error",
      text: "Submission failed — not confirmed as saved on this phone. It may still finish saving. Check My QR Codes before resubmitting",
    },
  ];

  test.each(cases)("$path with copied=$outcome.copied, queued=$outcome.queued", ({ path, outcome, level, text }) => {
    const notice = unsentSubmitNotice(path, outcome);
    expect(notice.level).toBe(level);
    expect(notice.message).toContain(text);
  });

  test("never claims the submission is saved offline unless the queue entry is confirmed", () => {
    const paths: UnsentPath[] = ["offline", "submit-failed"];
    const copies = [true, false];
    for (const path of paths) {
      for (const copied of copies) {
        const notice = unsentSubmitNotice(path, { copied, queued: false });
        expect(notice.message).not.toMatch(/saved offline/i);
        expect(notice.message).not.toMatch(/memory/i);
      }
    }
  });

  test("an unconfirmed submit says the save may still finish, and to check My QR Codes first", () => {
    for (const path of ["offline", "submit-failed"] as const) {
      for (const copied of [true, false]) {
        const { message } = unsentSubmitNotice(path, { copied, queued: false });
        expect(message).toContain("It may still finish saving");
        expect(message).toContain("Check My QR Codes before resubmitting");
        expect(message).toContain("keep this app open");
      }
    }
  });

  test("never tells the scout to resubmit without a check when the queue entry is confirmed", () => {
    for (const path of ["offline", "submit-failed"] as const) {
      for (const copied of [true, false]) {
        const notice = unsentSubmitNotice(path, { copied, queued: true });
        expect(notice.message).toMatch(/will sync|saved offline/);
        expect(notice.message).not.toMatch(/Check My QR Codes/);
      }
    }
  });
});
