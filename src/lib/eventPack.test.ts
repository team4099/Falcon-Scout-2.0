/**
 * The event pack on the device (src/lib/eventPack.ts): when a pack expires,
 * which packs are evicted, whose pack is shown, the legacy cache cleanup, and
 * the memory copy that screens read. IndexedDB is not available in jsdom, so
 * storage calls fail quietly here and only the memory side is exercised.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  clearAllPacks,
  getEventPackSlot,
  getRememberedEventKey,
  isUnchanged,
  markNoPack,
  packExpiresAt,
  packsToEvict,
  removeLegacyScheduleCache,
  rememberEventKey,
  savePack,
  subscribeEventPack,
  visiblePack,
  withTimeout,
  type EventPack,
  type StoredPack,
} from "./eventPack";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

// Only endsAt and userId are read by the functions under test.
function pack(endsAt: number | null, userId = "scout-a"): EventPack {
  return { endsAt, userId } as unknown as EventPack;
}

function entry(eventKey: string, endsAt: number | null, savedAt = NOW, userId = "scout-a"): StoredPack {
  return { eventKey, savedAt, pack: pack(endsAt, userId) };
}

describe("packExpiresAt", () => {
  test("is the event's end when the schedule gives one", () => {
    expect(packExpiresAt(pack(NOW + 5 * DAY), NOW)).toBe(NOW + 5 * DAY);
  });

  test("is a week after the last save when the event has no schedule", () => {
    expect(packExpiresAt(pack(null), NOW)).toBe(NOW + 7 * DAY);
  });
});

describe("packsToEvict", () => {
  test("keeps the current event's pack while it is not over", () => {
    expect(packsToEvict([entry("cur", NOW + DAY)], "cur", NOW)).toEqual([]);
  });

  test("drops the current event's pack once it is over", () => {
    expect(packsToEvict([entry("cur", NOW - 1)], "cur", NOW)).toEqual(["cur"]);
  });

  test("drops a pack the moment it expires, not a moment later", () => {
    expect(packsToEvict([entry("cur", NOW)], "cur", NOW)).toEqual(["cur"]);
  });

  test("drops every pack for another event, even one that has not expired", () => {
    const out = packsToEvict([entry("old", NOW + 30 * DAY), entry("cur", NOW + DAY)], "cur", NOW);
    expect(out).toEqual(["old"]);
  });

  test("with the current event unknown, keeps unexpired packs but still drops expired ones", () => {
    const out = packsToEvict([entry("a", NOW + DAY), entry("b", NOW - 1)], null, NOW);
    expect(out).toEqual(["b"]);
  });

  test("an unscheduled pack lives a week from its last save", () => {
    const saved = NOW - 8 * DAY;
    expect(packsToEvict([entry("cur", null, saved)], "cur", NOW)).toEqual(["cur"]);
    expect(packsToEvict([entry("cur", null, NOW - 6 * DAY)], "cur", NOW)).toEqual([]);
  });

  test("drops a pack made for another scout once the viewer is known", () => {
    expect(packsToEvict([entry("cur", NOW + DAY, NOW, "scout-b")], "cur", NOW, "scout-a")).toEqual(["cur"]);
    expect(packsToEvict([entry("cur", NOW + DAY, NOW, "scout-a")], "cur", NOW, "scout-a")).toEqual([]);
  });

  test("with the viewer unknown, a pack made for someone else is kept", () => {
    expect(packsToEvict([entry("cur", NOW + DAY, NOW, "scout-b")], "cur", NOW, null)).toEqual([]);
  });
});

describe("visiblePack", () => {
  const mine = pack(NOW + DAY, "scout-a");

  test("nothing known yet is undefined", () => {
    expect(visiblePack(undefined, "scout-a")).toBeUndefined();
  });

  test("the viewer's own pack is shown", () => {
    expect(visiblePack(mine, "scout-a")).toBe(mine);
  });

  test("another scout's pack is never shown", () => {
    expect(visiblePack(pack(NOW + DAY, "scout-b"), "scout-a")).toBeUndefined();
  });

  test("a pack is not shown while the viewer is unknown", () => {
    expect(visiblePack(mine, null)).toBeUndefined();
  });

  test("a server 'no pack' answer is null for a known viewer", () => {
    expect(visiblePack(null, "scout-a")).toBeNull();
  });

  test("a server 'no pack' answer is undefined while the viewer is unknown", () => {
    expect(visiblePack(null, null)).toBeUndefined();
  });
});

describe("isUnchanged", () => {
  test("a record that is gone is not unchanged", () => {
    expect(isUnchanged(undefined, { savedAt: NOW })).toBe(false);
  });

  test("a record with the same save time is unchanged", () => {
    expect(isUnchanged({ savedAt: NOW }, { savedAt: NOW })).toBe(true);
  });

  test("a record saved again since the read is changed", () => {
    expect(isUnchanged({ savedAt: NOW + 1 }, { savedAt: NOW })).toBe(false);
  });
});

describe("removeLegacyScheduleCache", () => {
  beforeEach(() => localStorage.clear());

  test("removes the per-query schedule caches for every event", () => {
    localStorage.setItem("falconscout_convex_my_assignments_2026vaale", "[]");
    localStorage.setItem("falconscout_convex_my_pit_rotations_2026vaale", "[]");
    localStorage.setItem("falconscout_convex_my_pit_scouting_team_2025chcmp", "null");
    localStorage.setItem("falconscout_convex_my_pit_checkins_none", "[]");
    expect(removeLegacyScheduleCache()).toBe(4);
    expect(Object.keys(localStorage)).toEqual([]);
  });

  test("leaves everything else alone, including the cached forms and the pack's own keys", () => {
    const keep = [
      "falconscout_convex_active_templates",
      "falconscout_convex_my_submissions_2026vaale",
      "falconscout_convex_my_preferences_2026vaale",
      "falconscout_offline_queue",
    ];
    for (const k of keep) localStorage.setItem(k, "x");
    localStorage.setItem("falconscout_convex_my_assignments_2026vaale", "[]");
    removeLegacyScheduleCache();
    expect(Object.keys(localStorage).sort()).toEqual([...keep].sort());
  });
});

describe("memory copy", () => {
  test("a saved pack is what the screens read, and subscribers hear about it", () => {
    let heard = 0;
    const unsubscribe = subscribeEventPack(() => { heard++; });
    const p = pack(NOW + DAY);
    savePack("mem-saved", p, NOW);
    expect(getEventPackSlot("mem-saved")).toEqual({ savedAt: NOW, pack: p });
    expect(heard).toBeGreaterThan(0);
    unsubscribe();
  });

  test("the slot object stays the same until the pack changes", () => {
    savePack("mem-stable", pack(NOW + DAY), NOW);
    expect(getEventPackSlot("mem-stable")).toBe(getEventPackSlot("mem-stable"));
  });

  test("a server 'no pack' answer never hides this viewer's pack", () => {
    savePack("mem-keep", pack(NOW + DAY, "scout-a"), NOW);
    markNoPack("mem-keep", "scout-a");
    expect(getEventPackSlot("mem-keep")?.pack).not.toBeNull();
  });

  test("a server 'no pack' answer replaces another scout's pack", () => {
    savePack("mem-other", pack(NOW + DAY, "scout-b"), NOW);
    markNoPack("mem-other", "scout-a");
    expect(getEventPackSlot("mem-other")?.pack).toBeNull();
  });

  test("a 'no pack' answer is ignored while the viewer is unknown", () => {
    savePack("mem-unknown", pack(NOW + DAY, "scout-a"), NOW);
    markNoPack("mem-unknown", null);
    expect(getEventPackSlot("mem-unknown")?.pack).not.toBeNull();
  });

  test("a 'no pack' answer is recorded when nothing is held", () => {
    markNoPack("mem-denied", "scout-a");
    expect(getEventPackSlot("mem-denied")?.pack).toBeNull();
  });

  test("an unknown event key reads as nothing held", () => {
    expect(getEventPackSlot(null)).toBeUndefined();
    expect(getEventPackSlot("mem-never-saved")).toBeUndefined();
  });

  test("the last admin event seen is remembered in memory", () => {
    rememberEventKey("2026remembered");
    expect(getRememberedEventKey()).toBe("2026remembered");
  });
});

describe("clearAllPacks", () => {
  beforeEach(() => localStorage.clear());

  test("sign-out forgets every pack held in memory", async () => {
    savePack("mem-signed-in", pack(NOW + DAY, "scout-a"), NOW);
    await clearAllPacks();
    expect(getEventPackSlot("mem-signed-in")).toBeUndefined();
  });
});

describe("withTimeout", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test("resolves as soon as the work settles, and leaves no timer behind", async () => {
    let resolved = false;
    void withTimeout(Promise.resolve("done"), 1500).then(() => { resolved = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(resolved).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("resolves only after the timeout when the work never settles", async () => {
    let resolved = false;
    void withTimeout(new Promise<never>(() => {}), 1500).then(() => { resolved = true; });
    await vi.advanceTimersByTimeAsync(1499);
    expect(resolved).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(resolved).toBe(true);
  });

  test("never rejects, even when the work fails", async () => {
    await expect(withTimeout(Promise.reject(new Error("boom")), 1500)).resolves.toBeUndefined();
  });
});
