// ── Auto-lock markets shortly before a match, pay out once it ends ────────────
//
// Betting used to stay open forever and every match had to be resolved by hand
// in FalconBet's admin UI, so bets sat unpaid long after the match finished.
// This closes betting the moment a match is scheduled to start and pays out the
// moment TBA posts a winner (or refunds a tie TBA treats as final), from TBA data
// fetched *server-side* (never client-supplied, so nobody can lock or resolve a
// market by lying about a match).
//
// The work is a per-event chain of scheduled `tick` jobs, not a cron. A tick
// syncs TBA once, then schedules the next tick for the moment something can
// change (`nextWakeMs`): a lock time, or a results check for a match that has
// started. When no market is left, or nothing can change, the chain stops and
// costs nothing. A market being created or unlocked starts the chain
// (`kickBettingSync`); a signed-in client opening the Betting page restarts it
// if it stopped on a TBA outage, a missing key, or an error (`reviveChain`).
// A tick on an event with nothing unresolved returns before touching TBA.

import { v } from "convex/values";
import { action, internalAction, internalMutation, internalQuery } from "./_generated/server";
import type { ActionCtx, MutationCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { multiplierFor } from "./betting";

const TBA_BASE = "https://www.thebluealliance.com/api/v3";
const LEVEL_PREFIX: Record<string, string> = { qm: "Q", ef: "EF", qf: "QF", sf: "SF", f: "F" };

const MIN_GAP_MS = 60_000;                   // never tick more often than this
const RESULT_POLL_MS = 2 * 60_000;           // results check while a started match is unscored
const SCORE_AFTER_START_MS = 4 * 60_000;     // a match is rarely scored sooner than this after its start
const GIVE_UP_AFTER_START_MS = 3 * 60 * 60_000; // unscored this long after start: an admin resolves it
const LIVE_WINDOW_MS = 3 * 60 * 60_000;      // a match with an actual time this recent means the event is live
const UNKNOWN_START_RECHECK_MS = 15 * 60_000;
const ODDS_EVERY_MS = 10 * 60_000;
const RETRY_MS = 5 * 60_000;                 // after a failed TBA fetch
const MAX_FAILURES = 12;                     // consecutive failures before the chain stops

type TbaMatch = {
  comp_level: string;
  set_number: number;
  match_number: number;
  time?: number | null;           // scheduled start (unix s)
  predicted_time?: number | null; // TBA's running estimate (unix s), follows delays
  actual_time?: number | null;
  winning_alliance?: "red" | "blue" | "" | null;
  alliances?: { red?: { score?: number }; blue?: { score?: number } };
  score_breakdown?: unknown;
};

/**
 * The match's winner, if it has one. Prefers TBA's own `winning_alliance`
 * (authoritative — accounts for fouls, tiebreakers, etc.); falls back to
 * comparing scores for older data that lacks the field. Ties and unplayed
 * matches return null; `matchTied` says which ties get refunded.
 */
export function matchWinner(m: TbaMatch): "red" | "blue" | null {
  if (m.winning_alliance === "red" || m.winning_alliance === "blue") return m.winning_alliance;
  const red = m.alliances?.red?.score ?? -1;
  const blue = m.alliances?.blue?.score ?? -1;
  if (red < 0 || blue < 0 || red === blue) return null;
  return red > blue ? "red" : "blue";
}

/**
 * A finished match with no winner, to be refunded. Qualification ties are
 * final. A playoff tie only counts once `score_breakdown` is present: TBA breaks
 * playoff ties from it, so without it the result may just be incomplete, and a
 * refund can't be undone. Those stay with an admin.
 */
export function matchTied(m: TbaMatch): boolean {
  if (matchWinner(m)) return false;
  const red = m.alliances?.red?.score ?? -1;
  const blue = m.alliances?.blue?.score ?? -1;
  if (red < 0 || blue < 0 || red !== blue) return false;
  return m.comp_level === "qm" || (m.score_breakdown !== null && m.score_breakdown !== undefined);
}

/** Same labels the client writes into market titles (BettingPage matchLabel). */
export function tbaMatchLabel(m: TbaMatch): string {
  const prefix = LEVEL_PREFIX[m.comp_level] ?? m.comp_level.toUpperCase();
  return m.comp_level === "qm"
    ? `${prefix}${m.match_number}`
    : `${prefix}${m.set_number}M${m.match_number}`;
}

/**
 * Should betting be closed? Yes once the match's start time has arrived
 * (predicted time, which follows schedule slips, else the
 * scheduled time), and always once it has started or been scored (-1 scores = none).
 */
export function shouldLock(m: TbaMatch, nowMs: number): boolean {
  const red = m.alliances?.red?.score ?? -1;
  const blue = m.alliances?.blue?.score ?? -1;
  if (red >= 0 && blue >= 0) return true;
  if (typeof m.actual_time === "number" && m.actual_time * 1000 <= nowMs) return true;
  const start = m.predicted_time ?? m.time;
  return typeof start === "number" && start * 1000 <= nowMs;
}

/**
 * When the event's markets next need a sync, from TBA's matches. Pure, so the
 * schedule can be tested without Convex. Only markets in `unresolvedTitles`
 * count; a market with a winner already is skipped.
 *
 * - Not started, start known: wake at the lock moment.
 * - Started or locked, unscored: poll for the result, no sooner than 2 min and
 *   no earlier than 4 min after the start.
 * - Started more than 3 h ago and still unscored (never scored, or a playoff tie
 *   with no breakdown): skip. An admin resolves it by hand.
 * - Start unknown: recheck in 15 min, but only while the event is live (some
 *   match in the list has an actual time within the last 3 h).
 *
 * Returns the earliest wake, at least a minute out, or null when nothing needs one.
 */
export function nextWakeMs(matches: TbaMatch[], unresolvedTitles: Set<string>, nowMs: number): number | null {
  const live = matches.some((m) => {
    if (typeof m.actual_time !== "number") return false;
    const age = nowMs - m.actual_time * 1000;
    return age >= 0 && age <= LIVE_WINDOW_MS;
  });
  const candidates: number[] = [];

  for (const m of matches) {
    if (!unresolvedTitles.has(`${tbaMatchLabel(m)} — Match Winner`) || matchWinner(m)) continue;
    const startSec = m.predicted_time ?? m.time;
    const start = typeof startSec === "number" ? startSec * 1000 : undefined;

    if (shouldLock(m, nowMs)) {
      // Cap from the start time, else when it was played; with neither, only
      // while the event is live, so an untimed unscored match can't poll forever.
      const anchor = start ?? (typeof m.actual_time === "number" ? m.actual_time * 1000 : undefined);
      if (anchor === undefined ? !live : nowMs - anchor > GIVE_UP_AFTER_START_MS) continue;
      candidates.push(Math.max(nowMs + RESULT_POLL_MS, (anchor ?? nowMs) + SCORE_AFTER_START_MS));
    } else if (start !== undefined) {
      candidates.push(start);
    } else if (live) {
      candidates.push(nowMs + UNKNOWN_START_RECHECK_MS);
    }
  }

  if (candidates.length === 0) return null;
  return Math.max(Math.min(...candidates), nowMs + MIN_GAP_MS);
}

export const openMarkets = internalQuery({
  args: { eventKey: v.string() },
  handler: async (ctx, { eventKey }) =>
    (await ctx.db
      .query("bettingMarkets")
      .withIndex("by_event", (q) => q.eq("eventKey", eventKey))
      .collect())
      .filter((m) => m.status === "open")
      .map((m) => ({ id: m._id, title: m.title })),
});

/** Open or locked — not yet paid out, and not cancelled. What auto-resolve and auto-refund look at. */
export const unresolvedMarkets = internalQuery({
  args: { eventKey: v.string() },
  handler: async (ctx, { eventKey }) =>
    (await ctx.db
      .query("bettingMarkets")
      .withIndex("by_event", (q) => q.eq("eventKey", eventKey))
      .collect())
      .filter((m) => m.status === "open" || m.status === "locked")
      .map((m) => ({ id: m._id, title: m.title })),
});

export const lockMarkets = internalMutation({
  args: { ids: v.array(v.id("bettingMarkets")) },
  handler: async (ctx, { ids }) => {
    let locked = 0;
    for (const id of ids) {
      const m = await ctx.db.get(id);
      if (m && m.status === "open") {
        await ctx.db.patch(id, { status: "locked" });
        locked++;
      }
    }
    return locked;
  },
});

type SyncResult =
  | { status: "no-unresolved" }
  | { status: "no-key" }
  | { status: "fetch-failed" }
  | {
      status: "ok";
      locked: number;
      resolved: number;
      refunded: number;
      totalPaid: number;
      matches: TbaMatch[];
      /** Titles of markets still open or locked after this pass. */
      unresolvedTitles: Set<string>;
    };

async function syncEventMatches(ctx: ActionCtx, eventKey: string): Promise<SyncResult> {
  // A malformed key has no TBA event behind it, so there is nothing to sync.
  if (!/^\d{4}[a-z0-9]{1,20}$/.test(eventKey)) return { status: "no-unresolved" };
  const unresolved = await ctx.runQuery(internal.bettingSync.unresolvedMarkets, { eventKey });
  if (unresolved.length === 0) return { status: "no-unresolved" };

  const key = await ctx.runQuery(internal.tba.getKey);
  if (!key) return { status: "no-key" };
  let matches: TbaMatch[];
  try {
    const res = await fetch(`${TBA_BASE}/event/${eventKey}/matches`, {
      headers: { "X-TBA-Auth-Key": key },
    });
    if (!res.ok) return { status: "fetch-failed" };
    matches = (await res.json()) as TbaMatch[];
  } catch {
    return { status: "fetch-failed" };
  }
  if (!Array.isArray(matches)) return { status: "fetch-failed" };

  const now = Date.now();
  const byTitle = new Map(unresolved.map((m) => [m.title, m]));

  // Lock first: a match can be both "should lock" and already have a winner
  // (payout still resolves it below — resolved markets aren't "locked", so
  // there's no conflict between the two states).
  const toLock = matches
    .filter((m) => shouldLock(m, now))
    .map((m) => byTitle.get(`${tbaMatchLabel(m)} — Match Winner`))
    .filter((m): m is { id: Id<"bettingMarkets">; title: string } => m !== undefined)
    .map((m) => m.id);
  const locked = toLock.length > 0
    ? await ctx.runMutation(internal.bettingSync.lockMarkets, { ids: toLock })
    : 0;

  let resolved = 0;
  let refunded = 0;
  let totalPaid = 0;
  const unresolvedTitles = new Set(unresolved.map((m) => m.title));
  for (const m of matches) {
    const winner = matchWinner(m);
    if (!winner && !matchTied(m)) continue;
    const title = `${tbaMatchLabel(m)} — Match Winner`;
    if (!byTitle.has(title)) continue;
    if (winner) {
      const result = await ctx.runMutation(internal.betting.autoResolveMarket, {
        eventKey, matchLabel: tbaMatchLabel(m), winner,
      });
      unresolvedTitles.delete(title); // settled now, or already closed by someone else
      if (result) {
        resolved++;
        totalPaid += result.totalPaid;
      }
    } else {
      const result = await ctx.runMutation(internal.betting.autoRefundMarket, {
        eventKey, matchLabel: tbaMatchLabel(m),
      });
      unresolvedTitles.delete(title); // refunded now, or already closed by someone else
      if (result) refunded++;
    }
  }

  return { status: "ok", locked, resolved, refunded, totalPaid, matches, unresolvedTitles };
}

/**
 * Called by the Betting page. Approved users only; takes no trusted input.
 * Returns the sync's counts, then restarts the event's chain if it has stopped.
 */
export const syncPlayedMatches = action({
  args: { eventKey: v.string() },
  handler: async (ctx, { eventKey }): Promise<{ locked: number; resolved: number; refunded: number; totalPaid: number }> => {
    const none = { locked: 0, resolved: 0, refunded: 0, totalPaid: 0 };
    if (!(await ctx.runQuery(internal.tba.isApproved))) return none;
    const res = await syncEventMatches(ctx, eventKey);
    if (res.status === "ok") {
      // Reuse this fetch to set the next wake rather than kicking a tick that
      // would fetch TBA again. Earliest wins, so a sooner pending tick stays.
      await ctx.runMutation(internal.bettingSync.scheduleTick, {
        eventKey,
        runAt: nextWakeMs(res.matches, res.unresolvedTitles, Date.now()),
        failures: 0,
      });
    } else if (res.status === "fetch-failed") {
      await ctx.runMutation(internal.bettingSync.reviveChain, { eventKey }); // let the chain retry
    }
    return res.status === "ok"
      ? { locked: res.locked, resolved: res.resolved, refunded: res.refunded, totalPaid: res.totalPaid }
      : none;
  },
});

// ── The per-event chain ───────────────────────────────────────────────────────

async function jobRow(ctx: MutationCtx, eventKey: string) {
  return await ctx.db
    .query("bettingSyncJobs")
    .withIndex("by_event", (q) => q.eq("eventKey", eventKey))
    .first();
}

/** The scheduled job, if it is still waiting to run (not running, done, or cancelled). */
async function pendingJob(ctx: MutationCtx, jobId: Id<"_scheduled_functions"> | undefined) {
  if (!jobId) return null;
  const job = await ctx.db.system.get(jobId);
  return job?.state.kind === "pending" ? job : null;
}

/**
 * Ask for the event's next tick at `runAt` (null = nothing needs one).
 * Earliest wins: a pending tick that runs sooner is kept, because it may have
 * been kicked by a market created or unlocked while this tick was running, and
 * this tick's `runAt` was computed without that market. The kept tick
 * recomputes when it runs, so keeping it is always safe. There is only ever
 * one pending tick per event. Fields left out keep their stored values.
 */
async function writeSchedule(
  ctx: MutationCtx,
  eventKey: string,
  runAt: number | null,
  fields: { failures?: number; lastOddsAt?: number },
): Promise<void> {
  const row = await jobRow(ctx, eventKey);
  const pending = await pendingJob(ctx, row?.jobId);
  let jobId: Id<"_scheduled_functions"> | undefined;
  let at: number | undefined;
  if (pending && (runAt === null || pending.scheduledTime <= runAt)) {
    jobId = pending._id;
    at = pending.scheduledTime;
  } else {
    if (pending) await ctx.scheduler.cancel(pending._id);
    jobId = runAt === null
      ? undefined
      : await ctx.scheduler.runAt(runAt, internal.bettingSync.tick, { eventKey });
    at = runAt ?? undefined;
  }
  const state = {
    jobId,
    runAt: at,
    failures: fields.failures ?? row?.failures,
    lastOddsAt: fields.lastOddsAt ?? row?.lastOddsAt,
  };
  if (row) await ctx.db.patch(row._id, state);
  else await ctx.db.insert("bettingSyncJobs", { eventKey, ...state });
}

/** Tick now, unless a pending tick already runs before `keepUntil`. Resets failures. */
async function kick(ctx: MutationCtx, eventKey: string, keepUntil: number): Promise<void> {
  const pending = await pendingJob(ctx, (await jobRow(ctx, eventKey))?.jobId);
  if (pending && pending.scheduledTime <= keepUntil) return;
  await writeSchedule(ctx, eventKey, Date.now(), { failures: 0 });
}

/** Called by the mutations that create or unlock a market: tick soon, so it locks on time. */
export async function kickBettingSync(ctx: MutationCtx, eventKey: string): Promise<void> {
  await kick(ctx, eventKey, Date.now() + MIN_GAP_MS);
}

/** Called by the Betting page: restart the chain only if nothing is pending. */
export const reviveChain = internalMutation({
  args: { eventKey: v.string() },
  handler: async (ctx, { eventKey }): Promise<void> => {
    await kick(ctx, eventKey, Number.POSITIVE_INFINITY);
  },
});

/** Set (or with runAt null, clear) the event's next tick. */
export const scheduleTick = internalMutation({
  args: {
    eventKey: v.string(),
    runAt: v.union(v.number(), v.null()),
    failures: v.optional(v.number()),
    lastOddsAt: v.optional(v.number()),
  },
  handler: async (ctx, { eventKey, runAt, failures, lastOddsAt }): Promise<void> => {
    await writeSchedule(ctx, eventKey, runAt, { failures, lastOddsAt });
  },
});

export const chainState = internalQuery({
  args: { eventKey: v.string() },
  handler: async (ctx, { eventKey }) => {
    const row = await ctx.db
      .query("bettingSyncJobs")
      .withIndex("by_event", (q) => q.eq("eventKey", eventKey))
      .first();
    return { failures: row?.failures ?? 0, lastOddsAt: row?.lastOddsAt };
  },
});

/**
 * One step of an event's chain: sync TBA, refresh odds when due, schedule the
 * next wake. Stops when nothing is unresolved or the key is gone; a failed fetch
 * retries in 5 min, and the chain stops after 12 failures in a row.
 */
export const tick = internalAction({
  args: { eventKey: v.string() },
  handler: async (ctx, { eventKey }): Promise<void> => {
    let failures = 0;
    try {
      const state = await ctx.runQuery(internal.bettingSync.chainState, { eventKey });
      failures = state.failures;
      await runTick(ctx, eventKey, state);
    } catch (err) {
      // Anything unexpected retries like a TBA outage, so the chain never dies silently.
      console.error(`betting tick failed for ${eventKey}`, err);
      failures++;
      await ctx.runMutation(internal.bettingSync.scheduleTick, {
        eventKey,
        runAt: failures >= MAX_FAILURES ? null : Date.now() + RETRY_MS,
        failures,
      });
    }
  },
});

async function runTick(
  ctx: ActionCtx,
  eventKey: string,
  state: { failures: number; lastOddsAt?: number },
): Promise<void> {
  const res = await syncEventMatches(ctx, eventKey);
  if (res.status === "fetch-failed") throw new Error("TBA fetch failed"); // tick's catch retries
  if (res.status !== "ok") {
    await ctx.runMutation(internal.bettingSync.scheduleTick, { eventKey, runAt: null, failures: 0 });
    return;
  }
  const now = Date.now();
  let lastOddsAt = state.lastOddsAt;
  if ((lastOddsAt === undefined || now - lastOddsAt >= ODDS_EVERY_MS)
      && (await ctx.runQuery(internal.bettingSync.openMarkets, { eventKey })).length > 0) {
    // Odds are cosmetic next to locking and paying, so a Statbotics outage must not stop the chain.
    await refreshOdds(ctx, eventKey).catch(() => 0);
    lastOddsAt = now;
  }
  await ctx.runMutation(internal.bettingSync.scheduleTick, {
    eventKey,
    runAt: nextWakeMs(res.matches, res.unresolvedTitles, Date.now()),
    failures: 0,
    lastOddsAt,
  });
}

// ── Odds refresh ──────────────────────────────────────────────────────────────
// Statbotics' predictions move as results come in, and markets are written once,
// so without this the odds stay whatever they were when an admin last pressed
// "Generate". Only open markets nobody has bet on are touched: a placed bet
// already locked its multiplier, and nobody's odds shift under them. Refreshed
// from the tick, at most every 10 minutes.

const STATBOTICS_HOSTS = [
  "https://api-statbotics.popcornpenguins.com/v3",
  "https://statbotics-production.up.railway.app/v3",
  "https://api.statbotics.io/v3",
];

type SbMatch = TbaMatch & { pred?: { red_win_prob?: number | null } | null };

export const applyOdds = internalMutation({
  args: { eventKey: v.string(), odds: v.array(v.object({ label: v.string(), winRed: v.number() })) },
  handler: async (ctx, { eventKey, odds }) => {
    const byTitle = new Map(odds.map((o) => [`${o.label} — Match Winner`, o.winRed]));
    const markets = await ctx.db
      .query("bettingMarkets")
      .withIndex("by_event", (q) => q.eq("eventKey", eventKey))
      .collect();
    let updated = 0;
    for (const m of markets) {
      const raw = byTitle.get(m.title);
      if (raw === undefined || m.status !== "open") continue;
      const winRed = Math.max(1, Math.min(99, Math.round(raw)));
      if (m.options[0]?.winProb === winRed) continue;
      const hasBet = await ctx.db.query("bets").withIndex("by_market", (q) => q.eq("marketId", m._id)).first();
      if (hasBet) continue;
      const winBlue = 100 - winRed;
      await ctx.db.patch(m._id, {
        description:
          `Statbotics predicts Red ${winRed}% · Blue ${winBlue}%. ` +
          `Pays ${multiplierFor(winRed).toFixed(2)}x on Red, ${multiplierFor(winBlue).toFixed(2)}x on Blue.`,
        options: [
          { id: "red",  label: "Red Alliance",  winProb: winRed  },
          { id: "blue", label: "Blue Alliance", winProb: winBlue },
        ],
      });
      updated++;
    }
    return updated;
  },
});

async function refreshOdds(ctx: ActionCtx, eventKey: string): Promise<number> {
  if (!/^\d{4}[a-z0-9]{1,20}$/.test(eventKey)) return 0;
  if ((await ctx.runQuery(internal.bettingSync.openMarkets, { eventKey })).length === 0) return 0;

  // First host with a non-empty answer wins; an empty list means "not synced".
  for (const host of STATBOTICS_HOSTS) {
    try {
      const res = await fetch(`${host}/matches?event=${eventKey}&limit=1000`, {
        signal: AbortSignal.timeout(90_000),
      });
      if (!res.ok) continue;
      const rows = (await res.json()) as SbMatch[];
      if (!Array.isArray(rows) || rows.length === 0) continue;
      const odds = rows.flatMap((m) => {
        const p = m.pred?.red_win_prob;
        return typeof p === "number" && Number.isFinite(p)
          ? [{ label: tbaMatchLabel(m), winRed: p * 100 }] : [];
      });
      if (odds.length === 0) continue;
      return await ctx.runMutation(internal.bettingSync.applyOdds, { eventKey, odds });
    } catch { /* try the next host */ }
  }
  return 0;
}
