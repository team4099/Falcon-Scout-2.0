/**
 * Betting/TBA sync: markets close once TBA says the match has started, and pay
 * out automatically the moment TBA posts that match's winner — judged from
 * server-fetched TBA data only, and only the right market is ever touched.
 */
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import schema from "./schema";
import { matchTied, matchWinner, nextWakeMs, shouldLock, tbaMatchLabel } from "./bettingSync";

const modules = import.meta.glob("./**/*.ts");
const EVENT = "2026vaale1";

const match = (
  level: string, set: number, num: number, red: number, blue: number,
  actual: number | null = null, winningAlliance: "red" | "blue" | "" | null = null,
) => ({
  comp_level: level, set_number: set, match_number: num, actual_time: actual,
  winning_alliance: winningAlliance,
  alliances: { red: { score: red }, blue: { score: blue } },
});

async function setup() {
  const t = convexTest(schema, modules);
  const userId = await t.run((ctx) => ctx.db.insert("users", { name: "S", email: "s@team4099.com" }));
  const ids: Record<string, string> = {};
  await t.run(async (ctx) => {
    for (const [title, n] of [["Q1", 1], ["Q2", 2], ["F1M2", 2]] as const) {
      ids[title] = await ctx.db.insert("bettingMarkets", {
        eventKey: EVENT, title: `${title} — Match Winner`, description: "", type: "match_winner",
        matchNumber: n,
        options: [
          { id: "red", label: "Red", winProb: 50 },
          { id: "blue", label: "Blue", winProb: 50 },
        ],
        status: "open", createdAt: Date.now(), createdBy: userId,
      });
    }
  });
  const as = t.withIdentity({ subject: userId, issuer: "test", email: "s@team4099.com" });
  return { t, as, userId, ids };
}

const status = (t: ReturnType<typeof convexTest>, id: string) =>
  t.run(async (ctx) => (await ctx.db.get(id as never) as { status: string }).status);

/** The event's pending tick jobs, from the scheduler's own table. */
const pendingTicks = (t: ReturnType<typeof convexTest>) =>
  t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect())
    .filter((j) => j.name.endsWith("tick") && j.state.kind === "pending"));

/** Stand-in for the pending tick starting to run: it stops being "pending". */
const startPendingTicks = async (t: ReturnType<typeof convexTest>) => {
  for (const j of await pendingTicks(t)) await t.run((ctx) => ctx.scheduler.cancel(j._id));
};

const chainRow = (t: ReturnType<typeof convexTest>) =>
  t.run((ctx) => ctx.db.query("bettingSyncJobs").withIndex("by_event", (q) => q.eq("eventKey", EVENT)).first());

describe("shouldLock / matchWinner / tbaMatchLabel", () => {
  test("scores or a past actual_time mean started; -1 scores and no time do not", () => {
    expect(shouldLock(match("qm", 1, 1, 30, 20), Date.now())).toBe(true);
    expect(shouldLock(match("qm", 1, 2, -1, -1), Date.now())).toBe(false);
    expect(shouldLock(match("qm", 1, 3, -1, -1, 1000), Date.now())).toBe(true);
    expect(shouldLock(match("qm", 1, 4, -1, -1, Math.floor(Date.now() / 1000) + 3600), Date.now())).toBe(false);
  });
  test("locks at the start time, using the predicted time over the scheduled one", () => {
    const now = Date.now();
    const at = (min: number) => Math.floor(now / 1000) + min * 60;
    const m = (time: number | null, predicted: number | null) => ({ ...match("qm", 1, 5, -1, -1), time, predicted_time: predicted });
    expect(shouldLock(m(at(4), null), now)).toBe(false);
    expect(shouldLock(m(at(-1), null), now)).toBe(true);
    // Scheduled soon but running 20 minutes late: still open.
    expect(shouldLock(m(at(2), at(20)), now)).toBe(false);
    expect(shouldLock(m(at(30), at(-1)), now)).toBe(true);
  });

  test("labels match what the client writes into market titles", () => {
    expect(tbaMatchLabel(match("qm", 1, 11, 0, 0))).toBe("Q11");
    expect(tbaMatchLabel(match("f", 1, 2, 0, 0))).toBe("F1M2");
  });

  test("prefers TBA's winning_alliance over comparing scores", () => {
    // Score says blue, but a foul/tiebreaker flipped the official result to red.
    expect(matchWinner(match("qm", 1, 1, 40, 50, null, "red"))).toBe("red");
  });
  test("falls back to comparing scores when winning_alliance is absent", () => {
    expect(matchWinner(match("qm", 1, 1, 50, 40))).toBe("red");
    expect(matchWinner(match("qm", 1, 1, 40, 50))).toBe("blue");
  });
  test("a tie or an unplayed match has no winner", () => {
    expect(matchWinner(match("qm", 1, 1, 40, 40))).toBeNull();
    expect(matchWinner(match("qm", 1, 1, -1, -1))).toBeNull();
    expect(matchWinner(match("qm", 1, 1, 40, 40, null, ""))).toBeNull();
  });
});

describe("matchTied", () => {
  test("a qualification tie is final, so it is refunded", () => {
    expect(matchTied(match("qm", 1, 1, 40, 40))).toBe(true);
  });
  test("a playoff tie is refunded only once its score breakdown is present", () => {
    expect(matchTied(match("sf", 1, 1, 40, 40))).toBe(false);
    expect(matchTied({ ...match("sf", 1, 1, 40, 40), score_breakdown: {} })).toBe(true);
  });
  test("an unplayed match is not a tie", () => {
    expect(matchTied(match("qm", 1, 2, -1, -1))).toBe(false);
    expect(matchTied({ ...match("sf", 1, 2, -1, -1), score_breakdown: {} })).toBe(false);
  });
  test("a match with a winner is not a tie, even with equal scores", () => {
    expect(matchTied(match("qm", 1, 1, 40, 40, null, "red"))).toBe(false);
  });
});

// nextWakeMs runs on a fixed clock, so its expectations are exact.
const NOW = Date.UTC(2026, 10, 28, 12, 0, 0);
const min = (n: number) => n * 60_000;
const sec = (ms: number) => Math.floor(ms / 1000);
type Opts = { predictedMs?: number; actualMs?: number; scores?: [number, number]; winner?: "red" | "blue" };
/** A TBA qualification match starting `startMs` from NOW (null: no start time). */
const tm = (num: number, startMs: number | null, o: Opts = {}) => ({
  comp_level: "qm", set_number: 1, match_number: num,
  time: startMs === null ? null : sec(NOW + startMs),
  predicted_time: o.predictedMs === undefined ? null : sec(NOW + o.predictedMs),
  actual_time: o.actualMs === undefined ? null : sec(NOW + o.actualMs),
  winning_alliance: o.winner ?? null,
  alliances: { red: { score: o.scores?.[0] ?? -1 }, blue: { score: o.scores?.[1] ?? -1 } },
});
const titles = (...nums: number[]) => new Set(nums.map((n) => `Q${n} — Match Winner`));

describe("nextWakeMs", () => {
  test("wakes at the earliest future lock moment, using the predicted time when TBA has one", () => {
    expect(nextWakeMs([tm(5, min(30)), tm(6, min(10))], titles(5, 6), NOW)).toBe(NOW + min(10));
    expect(nextWakeMs([tm(7, min(5), { predictedMs: min(20) })], titles(7), NOW)).toBe(NOW + min(20));
  });

  test("a started but unscored match is polled 4 min after its start, at least 2 min out", () => {
    expect(nextWakeMs([tm(1, -min(1))], titles(1), NOW)).toBe(NOW + min(3));
    expect(nextWakeMs([tm(1, -min(30))], titles(1), NOW)).toBe(NOW + min(2));
  });

  test("an unscored match more than 3 h after its start is skipped for an admin", () => {
    expect(nextWakeMs([tm(1, -min(181))], titles(1), NOW)).toBeNull();
    expect(nextWakeMs([tm(1, -min(179))], titles(1), NOW)).toBe(NOW + min(2));
  });

  test("a played, unscored match with no start time is capped from its actual time", () => {
    // Tie: scores in, no winner, no scheduled/predicted time.
    expect(nextWakeMs([tm(1, null, { actualMs: -min(200), scores: [40, 40] })], titles(1), NOW)).toBeNull();
    expect(nextWakeMs([tm(1, null, { actualMs: -min(10), scores: [40, 40] })], titles(1), NOW)).toBe(NOW + min(2));
  });

  test("a match with no start time is rechecked in 15 min only while the event is live", () => {
    const untimed = tm(2, null);
    expect(nextWakeMs([untimed], titles(2), NOW)).toBeNull();
    // Another match got an actual time 30 min ago: the event is live.
    const finished = tm(9, -min(40), { actualMs: -min(30), scores: [50, 40] });
    expect(nextWakeMs([untimed, finished], titles(2), NOW)).toBe(NOW + min(15));
    // Last actual time is 4 h old: not live.
    const stale = tm(9, -min(250), { actualMs: -min(240), scores: [50, 40] });
    expect(nextWakeMs([untimed, stale], titles(2), NOW)).toBeNull();
  });

  test("markets that are not unresolved, or already have a winner, are ignored", () => {
    const decided = tm(3, min(5), { scores: [50, 40] });
    const byWinnerField = tm(3, min(5), { winner: "red" });
    const unrelated = tm(4, min(5));
    expect(nextWakeMs([decided, unrelated], titles(3), NOW)).toBeNull();
    expect(nextWakeMs([byWinnerField], titles(3), NOW)).toBeNull();
    expect(nextWakeMs([unrelated], titles(3), NOW)).toBeNull();
  });

  test("null when nothing is unresolved", () => {
    expect(nextWakeMs([], new Set(), NOW)).toBeNull();
    expect(nextWakeMs([tm(1, min(5))], new Set(), NOW)).toBeNull();
  });

  test("never sooner than a minute out", () => {
    expect(nextWakeMs([tm(1, min(0.5))], titles(1), NOW)).toBe(NOW + min(1));
  });
});

describe("applyOdds", () => {
  test("updates open no-bet markets by match label, never one that has a bet", async () => {
    const { t, as, ids } = await setup();
    await t.run(async (ctx) => {
      const u = (await ctx.db.query("users").first())!;
      await ctx.db.insert("userBalances", { userId: u._id, eventKey: EVENT, balance: 1000, totalWon: 0, totalLost: 0, totalBet: 0, totalBegs: 0 });
    });
    await as.mutation(api.betting.placeBet, { marketId: ids.Q2 as never, optionId: "red", amount: 10 });

    const n = await t.mutation(internal.bettingSync.applyOdds, {
      eventKey: EVENT,
      odds: [{ label: "Q1", winRed: 87.4 }, { label: "Q2", winRed: 12 }, { label: "Q99", winRed: 60 }],
    });
    expect(n).toBe(1);
    const probs = (id: string) => t.run(async (ctx) =>
      (await ctx.db.get(id as never) as { options: { winProb: number }[] }).options.map((o) => o.winProb));
    expect(await probs(ids.Q1)).toEqual([87, 13]);
    expect(await probs(ids.Q2)).toEqual([50, 50]);
  });
});

describe("syncPlayedMatches (lock + auto-payout)", () => {
  beforeEach(() => {
    // Fake timers: a scheduled tick must not run on its own during a test.
    vi.useFakeTimers();
    process.env.TBA_API_KEY = "k".repeat(40);
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify([
        match("qm", 1, 1, 50, 40, 1000, "red"), // played, red won
        match("qm", 1, 2, -1, -1),              // upcoming, untouched
      ]), { status: 200 })));
  });
  afterEach(() => { delete process.env.TBA_API_KEY; vi.unstubAllGlobals(); vi.useRealTimers(); });

  test("locks the imminent/started match and pays out the finished one in the same pass", async () => {
    const { t, as, ids } = await setup();
    const result = await as.action(api.bettingSync.syncPlayedMatches, { eventKey: EVENT });
    expect(result.resolved).toBe(1);
    // Q1 both "should lock" and has a winner — it ends up resolved, not stuck locked.
    expect(await status(t, ids.Q1)).toBe("resolved");
    expect(await status(t, ids.Q2)).toBe("open");
    expect(await status(t, ids.F1M2)).toBe("open"); // same match number, different level — not confused
  });

  test("a page open sets the next wake from its own fetch (one TBA call, no extra tick)", async () => {
    const { t, as } = await setup();
    const lockAt = Math.floor(Date.now() / 1000) + 30 * 60;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify([
      { ...match("qm", 1, 2, -1, -1), time: lockAt, predicted_time: lockAt },
    ]), { status: 200 })));
    await as.action(api.bettingSync.syncPlayedMatches, { eventKey: EVENT });
    expect(fetch).toHaveBeenCalledTimes(1);
    const pending = await pendingTicks(t);
    expect(pending).toHaveLength(1);
    expect(pending[0].scheduledTime).toBe(lockAt * 1000);
  });

  test("winning bettor is paid out and the loser gets nothing, without any admin action", async () => {
    const { t, as, userId, ids } = await setup();
    const otherId = await t.run((ctx) => ctx.db.insert("users", { name: "L", email: "l@team4099.com" }));
    const asLoser = t.withIdentity({ subject: otherId, issuer: "test", email: "l@team4099.com" });
    await t.run(async (ctx) => {
      for (const uid of [userId, otherId]) {
        await ctx.db.insert("userBalances", { userId: uid as never, eventKey: EVENT, balance: 1000, totalWon: 0, totalLost: 0, totalBet: 0, totalBegs: 0 });
      }
    });
    await as.mutation(api.betting.placeBet, { marketId: ids.Q1 as never, optionId: "red", amount: 100 });
    await asLoser.mutation(api.betting.placeBet, { marketId: ids.Q1 as never, optionId: "blue", amount: 100 });

    await as.action(api.bettingSync.syncPlayedMatches, { eventKey: EVENT });

    const balance = (uid: string) => t.run(async (ctx) =>
      (await ctx.db.query("userBalances").withIndex("by_user_event", (q) => q.eq("userId", uid as never).eq("eventKey", EVENT)).first())!);
    const winner = await balance(userId);
    const loser = await balance(otherId);
    expect(winner.balance).toBe(1000 - 100 + 200); // 2.00x on a 50/50 market
    expect(winner.totalWon).toBe(200);
    expect(loser.balance).toBe(1000 - 100);
    expect(loser.totalLost).toBe(100);

    const bets = await t.run((ctx) => ctx.db.query("bets").withIndex("by_market", (q) => q.eq("marketId", ids.Q1 as never)).collect());
    expect(bets.every((b) => b.settled)).toBe(true);
  });

  test("running it twice never pays out a second time", async () => {
    const { t, as, userId, ids } = await setup();
    await t.run(async (ctx) => {
      await ctx.db.insert("userBalances", { userId: userId as never, eventKey: EVENT, balance: 1000, totalWon: 0, totalLost: 0, totalBet: 0, totalBegs: 0 });
    });
    await as.mutation(api.betting.placeBet, { marketId: ids.Q1 as never, optionId: "red", amount: 100 });

    await as.action(api.bettingSync.syncPlayedMatches, { eventKey: EVENT });
    const first = await t.run(async (ctx) =>
      (await ctx.db.query("userBalances").withIndex("by_user_event", (q) => q.eq("userId", userId as never).eq("eventKey", EVENT)).first())!.balance);

    const second = await as.action(api.bettingSync.syncPlayedMatches, { eventKey: EVENT });
    expect(second.resolved).toBe(0); // already resolved — skipped, not re-paid
    const after = await t.run(async (ctx) =>
      (await ctx.db.query("userBalances").withIndex("by_user_event", (q) => q.eq("userId", userId as never).eq("eventKey", EVENT)).first())!.balance);
    expect(after).toBe(first);
  });

  test("a tied qualification match refunds every stake in full, and only once", async () => {
    const { t, as, userId, ids } = await setup();
    const otherId = await t.run((ctx) => ctx.db.insert("users", { name: "L", email: "l@team4099.com" }));
    const asLoser = t.withIdentity({ subject: otherId, issuer: "test", email: "l@team4099.com" });
    await t.run(async (ctx) => {
      for (const uid of [userId, otherId]) {
        await ctx.db.insert("userBalances", { userId: uid as never, eventKey: EVENT, balance: 1000, totalWon: 0, totalLost: 0, totalBet: 0, totalBegs: 0 });
      }
    });
    await as.mutation(api.betting.placeBet, { marketId: ids.Q1 as never, optionId: "red", amount: 100 });
    await asLoser.mutation(api.betting.placeBet, { marketId: ids.Q1 as never, optionId: "blue", amount: 300 });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify([
      match("qm", 1, 1, 40, 40, 1000), // played, tied
    ]), { status: 200 })));

    const balance = (uid: string) => t.run(async (ctx) =>
      (await ctx.db.query("userBalances").withIndex("by_user_event", (q) => q.eq("userId", uid as never).eq("eventKey", EVENT)).first())!);
    const refundRows = async () => (await t.run((ctx) => ctx.db.query("coinTransactions").collect()))
      .filter((r) => r.type === "bet_refunded");

    const first = await as.action(api.bettingSync.syncPlayedMatches, { eventKey: EVENT });
    expect(first).toMatchObject({ refunded: 1, resolved: 0, totalPaid: 0 });
    expect(await status(t, ids.Q1)).toBe("cancelled");
    expect(await balance(userId)).toMatchObject({ balance: 1000, totalBet: 0 });
    expect(await balance(otherId)).toMatchObject({ balance: 1000, totalBet: 0 });

    const bets = await t.run((ctx) => ctx.db.query("bets").withIndex("by_market", (q) => q.eq("marketId", ids.Q1 as never)).collect());
    expect(bets).toHaveLength(2);
    expect(bets.every((b) => b.settled && b.payout === b.amount)).toBe(true);

    const rows = await refundRows();
    expect(rows.map((r) => r.amount).sort((a, b) => a - b)).toEqual([100, 300]);
    expect(rows.every((r) => r.note === "Q1 — Match Winner (tie)")).toBe(true);

    // The market is no longer unresolved, so a second pass refunds nothing.
    const second = await as.action(api.bettingSync.syncPlayedMatches, { eventKey: EVENT });
    expect(second.refunded).toBe(0);
    expect(await balance(userId)).toMatchObject({ balance: 1000, totalBet: 0 });
    expect(await refundRows()).toHaveLength(2);
  });

  test("a playoff tie with no score breakdown is left for an admin", async () => {
    const { t, as, ids } = await setup();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify([
      match("f", 1, 2, 40, 40, 1000), // F1M2: TBA may still be finishing the tiebreak
    ]), { status: 200 })));
    const res = await as.action(api.bettingSync.syncPlayedMatches, { eventKey: EVENT });
    expect(res).toMatchObject({ refunded: 0, resolved: 0 });
    expect(await status(t, ids.F1M2)).toBe("locked");
  });

  test("placing a bet on a locked market is rejected", async () => {
    const { t, as, ids } = await setup();
    await t.run(async (ctx) => {
      const u = (await ctx.db.query("users").first())!;
      await ctx.db.insert("userBalances", { userId: u._id, eventKey: EVENT, balance: 1000, totalWon: 0, totalLost: 0, totalBet: 0, totalBegs: 0 });
    });
    // Not started/scored, but its predicted start is inside the lock window.
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify([{ ...match("qm", 1, 1, -1, -1), predicted_time: Math.floor(Date.now() / 1000) - 60 }]), { status: 200 })));
    await as.action(api.bettingSync.syncPlayedMatches, { eventKey: EVENT });
    expect(await status(t, ids.Q1)).toBe("locked");
    await expect(
      as.mutation(api.betting.placeBet, { marketId: ids.Q1 as never, optionId: "red", amount: 10 }),
    ).rejects.toThrow(/not open/);
  });

  test("signed-out callers do nothing and never reach TBA", async () => {
    const { t, ids } = await setup();
    expect(await t.action(api.bettingSync.syncPlayedMatches, { eventKey: EVENT }))
      .toEqual({ locked: 0, resolved: 0, refunded: 0, totalPaid: 0 });
    expect(await status(t, ids.Q1)).toBe("open");
    expect(fetch).not.toHaveBeenCalled();
    expect(await pendingTicks(t)).toHaveLength(0);
  });

  test("a page open whose TBA fetch fails starts a stopped chain, and leaves a pending one alone", async () => {
    const { t, as } = await setup();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 503 })));
    await as.action(api.bettingSync.syncPlayedMatches, { eventKey: EVENT });
    const started = await pendingTicks(t);
    expect(started).toHaveLength(1);
    const jobId = (await chainRow(t))?.jobId;

    await as.action(api.bettingSync.syncPlayedMatches, { eventKey: EVENT });
    expect(await pendingTicks(t)).toHaveLength(1);
    expect((await chainRow(t))?.jobId).toBe(jobId);
  });
});

describe("the per-event tick chain", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    process.env.TBA_API_KEY = "k".repeat(40);
  });
  afterEach(() => { delete process.env.TBA_API_KEY; vi.unstubAllGlobals(); vi.useRealTimers(); });

  test("scheduleTick keeps exactly one pending tick per event, the earliest one asked for", async () => {
    const { t } = await setup();
    const soonest = Date.now() + 5 * 60_000;
    const soon = Date.now() + 10 * 60_000;
    const later = Date.now() + 60 * 60_000;
    await t.mutation(internal.bettingSync.scheduleTick, { eventKey: EVENT, runAt: soon });
    await t.mutation(internal.bettingSync.scheduleTick, { eventKey: EVENT, runAt: later });
    let pending = await pendingTicks(t);
    expect(pending).toHaveLength(1);
    expect(pending[0].scheduledTime).toBe(soon);

    await t.mutation(internal.bettingSync.scheduleTick, { eventKey: EVENT, runAt: soonest });
    pending = await pendingTicks(t);
    expect(pending).toHaveLength(1);
    expect(pending[0].scheduledTime).toBe(soonest);
    expect((await chainRow(t))?.runAt).toBe(soonest);
  });

  test("a market kicked while a tick runs is not dropped by that tick's later wake", async () => {
    const { t } = await setup();
    // The running tick computed its wake before the new market existed...
    vi.stubGlobal("fetch", vi.fn(async () => new Response("[]", { status: 200 })));
    await t.mutation(internal.bettingSync.scheduleTick, { eventKey: EVENT, runAt: Date.now() }); // the kick
    await t.mutation(internal.bettingSync.scheduleTick, { eventKey: EVENT, runAt: Date.now() + 60 * 60_000 });
    await t.mutation(internal.bettingSync.scheduleTick, { eventKey: EVENT, runAt: null });
    const pending = await pendingTicks(t);
    expect(pending).toHaveLength(1);
    expect(pending[0].scheduledTime).toBe(Date.now());
  });

  test("a null runAt stops the chain and clears the row's schedule once nothing is pending", async () => {
    const { t } = await setup();
    await t.mutation(internal.bettingSync.scheduleTick, { eventKey: EVENT, runAt: Date.now() + 60_000 });
    await startPendingTicks(t);
    await t.mutation(internal.bettingSync.scheduleTick, { eventKey: EVENT, runAt: null });
    expect(await pendingTicks(t)).toHaveLength(0);
    const row = await chainRow(t);
    expect(row?.jobId).toBeUndefined();
    expect(row?.runAt).toBeUndefined();
  });

  test("a tick syncs and payouts, then schedules the next wake at the next lock time", async () => {
    const { t, ids } = await setup();
    const lockAt = Math.floor(Date.now() / 1000) + 30 * 60;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(
      JSON.stringify(url.includes("thebluealliance.com")
        ? [match("qm", 1, 1, 50, 40, 1000, "red"), { ...match("qm", 1, 2, -1, -1), time: lockAt, predicted_time: lockAt }]
        : []),
      { status: 200 })));

    await t.action(internal.bettingSync.tick, { eventKey: EVENT });

    expect(await status(t, ids.Q1)).toBe("resolved");
    const pending = await pendingTicks(t);
    expect(pending).toHaveLength(1);
    expect(pending[0].scheduledTime).toBe(lockAt * 1000);
  });

  test("with nothing unresolved, a tick stops the chain without calling TBA", async () => {
    const { t, ids } = await setup();
    await t.run(async (ctx) => {
      for (const id of Object.values(ids)) await ctx.db.patch(id as never, { status: "cancelled" });
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("[]", { status: 200 })));
    await t.action(internal.bettingSync.tick, { eventKey: EVENT });
    expect(fetch).not.toHaveBeenCalled();
    expect(await pendingTicks(t)).toHaveLength(0);
  });

  test("without a TBA key the chain stops", async () => {
    const { t } = await setup();
    delete process.env.TBA_API_KEY;
    vi.stubGlobal("fetch", vi.fn(async () => new Response("[]", { status: 200 })));
    await t.action(internal.bettingSync.tick, { eventKey: EVENT });
    expect(fetch).not.toHaveBeenCalled();
    expect(await pendingTicks(t)).toHaveLength(0);
  });

  test("a failed TBA fetch retries in 5 min, and the chain stops after 12 failures in a row", async () => {
    const { t } = await setup();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 503 })));

    await t.action(internal.bettingSync.tick, { eventKey: EVENT });
    const retry = await pendingTicks(t);
    expect(retry).toHaveLength(1);
    expect(retry[0].scheduledTime).toBe(Date.now() + 5 * 60_000);

    for (let i = 2; i <= 11; i++) {
      await startPendingTicks(t);
      await t.action(internal.bettingSync.tick, { eventKey: EVENT });
    }
    expect(await pendingTicks(t)).toHaveLength(1);

    await startPendingTicks(t);
    await t.action(internal.bettingSync.tick, { eventKey: EVENT });
    expect(await pendingTicks(t)).toHaveLength(0);
    expect((await chainRow(t))?.failures).toBe(12);
  });
});
