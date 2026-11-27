// ── Server-side qualification match schedule ─────────────────────────────────
//
// A compact copy of each event's qual schedule (match -> 6 teams + scheduled
// time), kept in eventMatchSchedules. tba.fetchTba writes it whenever a TBA
// matches response passes through, so assignment cards can resolve team numbers
// here without the device calling TBA.
//
// upsertFromTba is internal: the data always comes from TBA's server-side
// response, so a client can't put its own schedule in.

import { v } from "convex/values";
import { internalMutation } from "./_generated/server";
import type { QueryCtx } from "./_generated/server";

export type CompactMatch = {
  m: number;
  t?: number;
  red: number[];
  blue: number[];
};

export type MatchPosition = "red1" | "red2" | "red3" | "blue1" | "blue2" | "blue3";

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

// Exactly three "frcNNNN" keys, or null. Anything else makes the whole alliance
// unusable, so the caller drops the match.
function teamsFrom(alliance: unknown): number[] | null {
  if (!isRecord(alliance) || !Array.isArray(alliance.team_keys)) return null;
  const keys: unknown[] = alliance.team_keys;
  if (keys.length !== 3) return null;
  const teams: number[] = [];
  for (const key of keys) {
    const found = typeof key === "string" ? /^frc([1-9]\d{0,4})$/.exec(key) : null;
    if (!found) return null;
    teams.push(Number(found[1]));
  }
  return teams;
}

/**
 * Reduces a raw TBA `/event/{key}/matches` response to the qual matches the app
 * needs: comp_level "qm" only, team numbers parsed from "frc254"-style keys,
 * scheduled `time` kept as `t`, malformed entries dropped, sorted by match
 * number. Non-array input gives [].
 */
export function compactSchedule(tbaMatches: unknown): CompactMatch[] {
  if (!Array.isArray(tbaMatches)) return [];
  const out: CompactMatch[] = [];
  for (const entry of tbaMatches) {
    if (!isRecord(entry) || entry.comp_level !== "qm") continue;
    const m = entry.match_number;
    if (typeof m !== "number" || !Number.isInteger(m) || m < 1) continue;
    const alliances = isRecord(entry.alliances) ? entry.alliances : null;
    const red = teamsFrom(alliances?.red);
    const blue = teamsFrom(alliances?.blue);
    if (!red || !blue) continue;
    const match: CompactMatch = { m, red, blue };
    if (typeof entry.time === "number" && Number.isFinite(entry.time)) match.t = entry.time;
    out.push(match);
  }
  return out.sort((a, b) => a.m - b.m);
}

/** Team number at one alliance slot, or null when the match doesn't have it. */
export function teamForPosition(match: CompactMatch, position: MatchPosition): number | null {
  const alliance = position.startsWith("red") ? match.red : match.blue;
  const team = alliance[Number(position.charAt(position.length - 1)) - 1];
  return team === undefined ? null : team;
}

/** The event's stored qual matches, or [] when none has been synced yet. */
export async function loadMatchSchedule(ctx: QueryCtx, eventKey: string): Promise<CompactMatch[]> {
  const doc = await ctx.db
    .query("eventMatchSchedules")
    .withIndex("by_event", (q) => q.eq("eventKey", eventKey))
    .first();
  return doc?.matches ?? [];
}

// Compares a fixed projection, not raw JSON, so key order and absent-vs-null `t`
// can't make an identical schedule look changed.
function scheduleKey(matches: CompactMatch[]): string {
  return JSON.stringify(matches.map((x) => [x.m, x.t ?? null, x.red, x.blue]));
}

/**
 * Stores an event's schedule. An empty list is ignored, so a failed or empty
 * TBA response never wipes a good schedule. An identical list is ignored too,
 * which keeps repeat fetches free of writes and leaves subscriptions alone.
 */
export const upsertFromTba = internalMutation({
  args: {
    eventKey: v.string(),
    matches: v.array(v.object({
      m:    v.number(),
      t:    v.optional(v.number()),
      red:  v.array(v.number()),
      blue: v.array(v.number()),
    })),
  },
  handler: async (ctx, { eventKey, matches }) => {
    if (matches.length === 0) return;
    const existing = await ctx.db
      .query("eventMatchSchedules")
      .withIndex("by_event", (q) => q.eq("eventKey", eventKey))
      .first();
    if (existing && scheduleKey(existing.matches) === scheduleKey(matches)) return;
    if (existing) {
      await ctx.db.patch(existing._id, { matches, updatedAt: Date.now() });
    } else {
      await ctx.db.insert("eventMatchSchedules", { eventKey, matches, updatedAt: Date.now() });
    }
  },
});
