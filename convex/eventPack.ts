// ── Event pack ────────────────────────────────────────────────────────────────
//
// Everything one scout needs offline for one event, in one query: their match
// assignments with team numbers resolved, pit duty, pit scouting, check-ins,
// the active forms, the team roster and the qual schedule. The client keeps the
// last copy in IndexedDB (src/lib/eventPack.ts). Read-only, and the caller only
// ever gets their own rows.

import { v } from "convex/values";
import { query } from "./_generated/server";
import { eventViewerId } from "./adminAuth";
import { loadMatchSchedule, teamForPosition, type CompactMatch } from "./matchSchedule";
import { scoutAssignments, scoutPitCheckIns, scoutPitRotations } from "./schedules";
import { scoutPitTeams } from "./pitScouting";
import { activeLiveTemplates, eventTeamNumbers } from "./forms";

/** How long after the last scheduled qual the event counts as over. */
export const EVENT_TAIL_MS = 36 * 60 * 60 * 1000;

/** Unix ms when the event is over, from its last scheduled qual; null if no times. */
export function eventEndsAt(schedule: CompactMatch[]): number | null {
  let last: number | null = null;
  for (const m of schedule) {
    if (m.t !== undefined && (last === null || m.t > last)) last = m.t;
  }
  return last === null ? null : last * 1000 + EVENT_TAIL_MS;
}

/** The caller's pack for one event, or null when they may not see it. */
export const getEventPack = query({
  args: { eventKey: v.string() },
  handler: async (ctx, { eventKey }) => {
    const userId = await eventViewerId(ctx, eventKey);
    if (!userId) return null;

    const schedule = await loadMatchSchedule(ctx, eventKey);
    const byMatch = new Map(schedule.map((m) => [m.m, m]));

    const [assignments, pitRotations, pitScoutingTeams, pitCheckIns, templates, roster] = await Promise.all([
      scoutAssignments(ctx, eventKey, userId),
      scoutPitRotations(ctx, eventKey, userId),
      scoutPitTeams(ctx, eventKey, userId),
      scoutPitCheckIns(ctx, eventKey, userId),
      activeLiveTemplates(ctx),
      eventTeamNumbers(ctx, eventKey),
    ]);

    return {
      // The client shows a pack only to the scout it was made for.
      userId,
      assignments: assignments.map((a) => {
        const match = byMatch.get(a.matchNumber);
        return { ...a, teamNumber: match ? teamForPosition(match, a.position) : null };
      }),
      pitRotations,
      pitScoutingTeams,
      pitCheckIns,
      templates,
      roster,
      schedule,
      endsAt: eventEndsAt(schedule),
    };
  },
});
