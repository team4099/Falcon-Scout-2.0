import { ConvexError, v } from "convex/values";
import { mutation, query, type QueryCtx } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { canViewEvent, eventViewerId, getApprovedUserId, isCurrentUserAdminEligible, requireAdmin } from "./adminAuth";
import { awardCoins, revokeCoins, PIT_DUTY_REWARD } from "./betting";

const positionValidator = v.union(
  v.literal("red1"), v.literal("red2"), v.literal("red3"),
  v.literal("blue1"), v.literal("blue2"), v.literal("blue3")
);

/** Upper bound on a manually-entered qual count. The largest FRC events run
 *  well under this; the cap exists so a typo can't spawn a 100k-row grid. */
const MAX_PLANNED_QUALS = 400;

// ── Match Plan ────────────────────────────────────────────────────────────────
// TBA usually publishes the qual schedule only hours before the event starts,
// which used to leave the scheduling grid empty and un-assignable until then.
// An admin can instead enter the qual match count up front and assign against
// plain match numbers; once TBA publishes, the real matches take over the grid
// and the already-saved assignments resolve against them by match number.

/** The admin-entered qual match count for an event (null if never set). */
export const getMatchPlan = query({
  args: { eventKey: v.string() },
  handler: async (ctx, { eventKey }) => {
    if (!(await canViewEvent(ctx, eventKey))) return null;
    return await ctx.db
      .query("eventMatchPlans")
      .withIndex("by_event", (q) => q.eq("eventKey", eventKey))
      .first();
  },
});

/** Set the qual match count for an event. Passing 0 clears the plan. */
export const setMatchPlan = mutation({
  args: {
    eventKey: v.string(),
    qualMatchCount: v.number(),
    adminKey: v.optional(v.string()),
  },
  handler: async (ctx, { eventKey, qualMatchCount, adminKey }) => {
    await requireAdmin(ctx, adminKey);
    if (!Number.isInteger(qualMatchCount) || qualMatchCount < 0 || qualMatchCount > MAX_PLANNED_QUALS) {
      throw new Error(`Match count must be a whole number between 0 and ${MAX_PLANNED_QUALS}`);
    }
    const existing = await ctx.db
      .query("eventMatchPlans")
      .withIndex("by_event", (q) => q.eq("eventKey", eventKey))
      .first();

    // 0 means "no plan" — drop the row rather than storing a count that would
    // render an empty grid indistinguishable from a real zero-match event.
    // A row that also carries a rotation size or scouts-per-team setting is
    // kept, with its count zeroed.
    if (qualMatchCount === 0 && existing?.matchesPerRotation === undefined && existing?.scoutsPerTeam === undefined) {
      if (existing) await ctx.db.delete(existing._id);
      return;
    }

    if (existing) {
      await ctx.db.patch(existing._id, { qualMatchCount, updatedAt: Date.now() });
    } else {
      await ctx.db.insert("eventMatchPlans", { eventKey, qualMatchCount, updatedAt: Date.now() });
    }
  },
});

/** Longest rotation an admin can set — past this a "rotation" is most of a day. */
const MAX_MATCHES_PER_ROTATION = 20;

/** Set how many matches a scout group covers before rotating out. Only changes
 *  how the grid groups matches and what Auto-Generate fills from now on —
 *  saved assignments are per match and are never touched. */
export const setRotationSize = mutation({
  args: {
    eventKey: v.string(),
    matchesPerRotation: v.number(),
    adminKey: v.optional(v.string()),
  },
  handler: async (ctx, { eventKey, matchesPerRotation, adminKey }) => {
    await requireAdmin(ctx, adminKey);
    if (!Number.isInteger(matchesPerRotation) || matchesPerRotation < 1 || matchesPerRotation > MAX_MATCHES_PER_ROTATION) {
      throw new Error(`Matches per rotation must be a whole number between 1 and ${MAX_MATCHES_PER_ROTATION}`);
    }
    const existing = await ctx.db
      .query("eventMatchPlans")
      .withIndex("by_event", (q) => q.eq("eventKey", eventKey))
      .first();
    if (existing) {
      await ctx.db.patch(existing._id, { matchesPerRotation, updatedAt: Date.now() });
    } else {
      await ctx.db.insert("eventMatchPlans", { eventKey, qualMatchCount: 0, matchesPerRotation, updatedAt: Date.now() });
    }
  },
});

/** Most scouts an event can put on one robot per match. */
const MAX_SCOUTS_PER_TEAM = 3;

/** Set how many scouts watch each robot per match. Lowering it deletes the
 *  assignments in the slots that no longer exist, so no scout keeps a duty the
 *  grid can't show. Returns how many were removed. */
export const setScoutsPerTeam = mutation({
  args: {
    eventKey: v.string(),
    scoutsPerTeam: v.number(),
    adminKey: v.optional(v.string()),
  },
  handler: async (ctx, { eventKey, scoutsPerTeam, adminKey }) => {
    await requireAdmin(ctx, adminKey);
    if (!Number.isInteger(scoutsPerTeam) || scoutsPerTeam < 1 || scoutsPerTeam > MAX_SCOUTS_PER_TEAM) {
      throw new Error(`Scouts per team must be a whole number between 1 and ${MAX_SCOUTS_PER_TEAM}`);
    }
    const existing = await ctx.db
      .query("eventMatchPlans")
      .withIndex("by_event", (q) => q.eq("eventKey", eventKey))
      .first();
    if (existing) {
      await ctx.db.patch(existing._id, { scoutsPerTeam, updatedAt: Date.now() });
    } else {
      await ctx.db.insert("eventMatchPlans", { eventKey, qualMatchCount: 0, scoutsPerTeam, updatedAt: Date.now() });
    }
    const all = await ctx.db
      .query("matchAssignments")
      .withIndex("by_event", (q) => q.eq("eventKey", eventKey))
      .collect();
    const dropped = all.filter((a) => (a.slot ?? 0) >= scoutsPerTeam);
    await Promise.all(dropped.map((a) => ctx.db.delete(a._id)));
    return dropped.length;
  },
});

/** Refuse a slot the event isn't configured for (old rows/clients use 0). */
async function assertSlotsInRange(ctx: QueryCtx, eventKey: string, slots: number[]) {
  if (slots.every((s) => s === 0)) return;
  const plan = await ctx.db
    .query("eventMatchPlans")
    .withIndex("by_event", (q) => q.eq("eventKey", eventKey))
    .first();
  const max = plan?.scoutsPerTeam ?? 1;
  for (const s of slots) {
    if (!Number.isInteger(s) || s < 0 || s >= max) {
      throw new ConvexError(`This event is set to ${max} scout${max === 1 ? "" : "s"} per team, so slot ${s + 1} doesn't exist.`);
    }
  }
}

/** Find the row holding one (match, position, slot) cell. */
async function findSlot(ctx: QueryCtx, eventKey: string, matchNumber: number, position: string, slot: number) {
  const rows = await ctx.db
    .query("matchAssignments")
    .withIndex("by_event_match", (q) => q.eq("eventKey", eventKey).eq("matchNumber", matchNumber))
    .filter((q) => q.eq(q.field("position"), position))
    .collect();
  return rows.find((r) => (r.slot ?? 0) === slot) ?? null;
}

/** Delete every assignment for an event above `maxMatchNumber`.
 *
 *  Used when TBA publishes a schedule shorter than the planned count: those
 *  assignments reference matches that will never exist, so the grid can no
 *  longer show them and they'd otherwise be stranded in the table forever.
 *  Admin-triggered, never automatic — they represent real planning work.
 */
export const clearMatchAssignmentsAbove = mutation({
  args: {
    eventKey: v.string(),
    maxMatchNumber: v.number(),
    adminKey: v.optional(v.string()),
  },
  handler: async (ctx, { eventKey, maxMatchNumber, adminKey }) => {
    await requireAdmin(ctx, adminKey);
    const all = await ctx.db
      .query("matchAssignments")
      .withIndex("by_event", (q) => q.eq("eventKey", eventKey))
      .collect();
    const orphans = all.filter((a) => a.matchNumber > maxMatchNumber);
    await Promise.all(orphans.map((a) => ctx.db.delete(a._id)));
    return orphans.length;
  },
});

// ── Match Assignments ─────────────────────────────────────────────────────────

/** All assignments for an event (admin view) */
export const listMatchAssignments = query({
  args: { eventKey: v.string() },
  handler: async (ctx, { eventKey }) => {
    if (!(await canViewEvent(ctx, eventKey))) return [];
    return await ctx.db
      .query("matchAssignments")
      .withIndex("by_event", (q) => q.eq("eventKey", eventKey))
      .collect();
  },
});

/** One scout's match assignment rows for an event. Callers check access first. */
export async function scoutAssignments(ctx: QueryCtx, eventKey: string, userId: Id<"users">) {
  return await ctx.db
    .query("matchAssignments")
    .withIndex("by_scout_event", (q) => q.eq("scoutId", userId).eq("eventKey", eventKey))
    .collect();
}

/** Current user's match assignments for an event */
export const getMyMatchAssignments = query({
  args: { eventKey: v.string() },
  handler: async (ctx, { eventKey }) => {
    const userId = await eventViewerId(ctx, eventKey);
    if (!userId) return [];
    return await scoutAssignments(ctx, eventKey, userId);
  },
});

/** Refuse match assignments that land inside a scout's qual pit-rotation window.
 *  Pit rotations are planned first; upsertPitRotation clears conflicting match
 *  slots, so this is the mirror check for the other order of operations. */
async function assertNoPitConflict(
  ctx: QueryCtx,
  eventKey: string,
  assignments: { matchNumber: number; scoutId: Id<"users"> }[],
) {
  const rotations = (await ctx.db
    .query("pitRotations")
    .withIndex("by_event", (q) => q.eq("eventKey", eventKey))
    .collect()
  ).filter((r) => !r.isElims && r.startMatch != null && r.endMatch != null);
  if (rotations.length === 0) return;

  const conflicts = new Map<string, { scoutId: Id<"users">; range: string }>();
  for (const { matchNumber, scoutId } of assignments) {
    const rot = rotations.find(
      (r) => r.scoutIds.includes(scoutId) && matchNumber >= r.startMatch! && matchNumber <= r.endMatch!,
    );
    if (rot) conflicts.set(`${scoutId}-${rot._id}`, { scoutId, range: `Q${rot.startMatch}–Q${rot.endMatch}` });
  }
  if (conflicts.size === 0) return;

  const names: string[] = [];
  for (const { scoutId, range } of conflicts.values()) {
    const user = await ctx.db.get(scoutId);
    names.push(`${user?.name ?? "This scout"} is on pit rotation ${range}`);
  }
  throw new ConvexError(`${names.join("; ")}. Remove them from the pit rotation first, or pick another scout.`);
}

/** Upsert a single position slot */
export const setMatchAssignment = mutation({
  args: {
    eventKey: v.string(),
    matchNumber: v.number(),
    matchLabel: v.string(),
    position: positionValidator,
    scoutId: v.id("users"),
    slot: v.optional(v.number()),
    adminKey: v.optional(v.string()),
  },
  handler: async (ctx, { eventKey, matchNumber, matchLabel, position, scoutId, slot = 0, adminKey }) => {
    await requireAdmin(ctx, adminKey);
    await assertSlotsInRange(ctx, eventKey, [slot]);
    await assertNoPitConflict(ctx, eventKey, [{ matchNumber, scoutId }]);
    const existing = await findSlot(ctx, eventKey, matchNumber, position, slot);

    if (existing) {
      await ctx.db.patch(existing._id, { scoutId, matchLabel });
    } else {
      await ctx.db.insert("matchAssignments", {
        eventKey, matchNumber, matchLabel, position, scoutId,
        ...(slot > 0 ? { slot } : {}),
      });
    }
  },
});

/** Clear a single position slot */
export const clearMatchAssignment = mutation({
  args: {
    eventKey: v.string(),
    matchNumber: v.number(),
    position: positionValidator,
    slot: v.optional(v.number()),
    adminKey: v.optional(v.string()),
  },
  handler: async (ctx, { eventKey, matchNumber, position, slot = 0, adminKey }) => {
    await requireAdmin(ctx, adminKey);
    const existing = await findSlot(ctx, eventKey, matchNumber, position, slot);
    if (existing) await ctx.db.delete(existing._id);
  },
});

/**
 * Batch-upsert many assignments in one mutation.
 * Used by the "Apply to range" bulk-assign feature on the admin scheduling page.
 */
export const batchSetMatchAssignments = mutation({
  args: {
    eventKey: v.string(),
    assignments: v.array(v.object({
      matchNumber: v.number(),
      matchLabel: v.string(),
      position: positionValidator,
      scoutId: v.id("users"),
      slot: v.optional(v.number()),
    })),
    adminKey: v.optional(v.string()),
  },
  handler: async (ctx, { eventKey, assignments, adminKey }) => {
    await requireAdmin(ctx, adminKey);
    await assertSlotsInRange(ctx, eventKey, assignments.map((a) => a.slot ?? 0));
    await assertNoPitConflict(ctx, eventKey, assignments);
    for (const { matchNumber, matchLabel, position, scoutId, slot = 0 } of assignments) {
      const existing = await findSlot(ctx, eventKey, matchNumber, position, slot);

      if (existing) {
        await ctx.db.patch(existing._id, { scoutId, matchLabel });
      } else {
        await ctx.db.insert("matchAssignments", {
          eventKey, matchNumber, matchLabel, position, scoutId,
          ...(slot > 0 ? { slot } : {}),
        });
      }
    }
  },
});

/**
 * Batch-clear many position slots in one mutation.
 * Used to unassign an entire scouting cycle (block of matches) at once.
 */
export const batchClearMatchAssignments = mutation({
  args: {
    eventKey: v.string(),
    slots: v.array(v.object({
      matchNumber: v.number(),
      position: positionValidator,
      slot: v.optional(v.number()),
    })),
    adminKey: v.optional(v.string()),
  },
  handler: async (ctx, { eventKey, slots, adminKey }) => {
    await requireAdmin(ctx, adminKey);
    for (const { matchNumber, position, slot = 0 } of slots) {
      const existing = await findSlot(ctx, eventKey, matchNumber, position, slot);
      if (existing) await ctx.db.delete(existing._id);
    }
  },
});

/** Delete every match assignment for an event — used by the "Clear All" button */
export const clearAllMatchAssignments = mutation({
  args: { eventKey: v.string(), adminKey: v.optional(v.string()) },
  handler: async (ctx, { eventKey, adminKey }) => {
    await requireAdmin(ctx, adminKey);
    const all = await ctx.db
      .query("matchAssignments")
      .withIndex("by_event", (q) => q.eq("eventKey", eventKey))
      .collect();
    await Promise.all(all.map((a) => ctx.db.delete(a._id)));
  },
});

// ── Pit Rotations ─────────────────────────────────────────────────────────────

/** All pit rotation ranges for an event */
export const listPitRotations = query({
  args: { eventKey: v.string() },
  handler: async (ctx, { eventKey }) => {
    if (!(await canViewEvent(ctx, eventKey))) return [];
    return await ctx.db
      .query("pitRotations")
      .withIndex("by_event", (q) => q.eq("eventKey", eventKey))
      .collect();
  },
});

/** Pit rotations at an event that include one scout. Callers check access first. */
export async function scoutPitRotations(ctx: QueryCtx, eventKey: string, userId: Id<"users">) {
  const all = await ctx.db
    .query("pitRotations")
    .withIndex("by_event", (q) => q.eq("eventKey", eventKey))
    .collect();
  return all.filter((r) => r.scoutIds.includes(userId));
}

/** Pit rotations that include the current user */
export const getMyPitRotations = query({
  args: { eventKey: v.string() },
  handler: async (ctx, { eventKey }) => {
    const userId = await eventViewerId(ctx, eventKey);
    if (!userId) return [];
    return await scoutPitRotations(ctx, eventKey, userId);
  },
});

/** Create or update a pit rotation (qual range or elims).
 *
 * For qual rotations (startMatch + endMatch present), any match assignments
 * the newly-assigned scouts have within that match range are automatically
 * deleted to keep the schedule self-consistent.
 */
export const upsertPitRotation = mutation({
  args: {
    id: v.optional(v.id("pitRotations")),
    eventKey: v.string(),
    label: v.optional(v.string()),
    startMatch: v.optional(v.number()),
    endMatch: v.optional(v.number()),
    isElims: v.optional(v.boolean()),
    scoutIds: v.array(v.id("users")),
    driveTeamScoutIds: v.optional(v.array(v.id("users"))),
    adminKey: v.optional(v.string()),
  },
  handler: async (ctx, { id, eventKey, label, startMatch, endMatch, isElims, scoutIds, driveTeamScoutIds, adminKey }) => {
    await requireAdmin(ctx, adminKey);
    // A drive team flag only means anything for someone actually on the
    // rotation — dropping a scout from scoutIds must not leave them flagged.
    const onRotation = new Set<string>(scoutIds);
    const driveTeam = (driveTeamScoutIds ?? []).filter((sid) => onRotation.has(sid));
    // ── Determine which scouts are being newly added ───────────────────────────
    let prevScoutIds: string[] = [];
    if (id) {
      const existing = await ctx.db.get(id);
      prevScoutIds = existing?.scoutIds ?? [];
    }
    const prevSet = new Set(prevScoutIds);
    const newlyAdded = scoutIds.filter((sid) => !prevSet.has(sid));

    // ── Save the rotation ──────────────────────────────────────────────────────
    if (id) {
      await ctx.db.patch(id, { label, startMatch, endMatch, isElims, scoutIds, driveTeamScoutIds: driveTeam });
    } else {
      await ctx.db.insert("pitRotations", { eventKey, label, startMatch, endMatch, isElims, scoutIds, driveTeamScoutIds: driveTeam });
    }

    // ── Clear conflicting match assignments (qual rotations only) ─────────────
    // Elims rotations don't have a fixed match-number range, so skip them.
    if (!isElims && startMatch != null && endMatch != null && newlyAdded.length > 0) {
      // Fetch all assignments in the event for efficiency (by_event index covers all matches)
      const allAssignments = await ctx.db
        .query("matchAssignments")
        .withIndex("by_event", (q) => q.eq("eventKey", eventKey))
        .collect();

      const newlyAddedSet = new Set(newlyAdded);

      const toDelete = allAssignments.filter(
        (a) =>
          newlyAddedSet.has(a.scoutId) &&
          a.matchNumber >= startMatch &&
          a.matchNumber <= endMatch
      );

      await Promise.all(toDelete.map((a) => ctx.db.delete(a._id)));
    }
  },
});

/** Delete a pit rotation */
export const deletePitRotation = mutation({
  args: { id: v.id("pitRotations"), adminKey: v.optional(v.string()) },
  handler: async (ctx, { id, adminKey }) => {
    await requireAdmin(ctx, adminKey);
    await ctx.db.delete(id);
  },
});

// ── Scout Preferences ─────────────────────────────────────────────────────────

/** Current user's preferences for an event (null if never set) */
// ── Pit duty check-ins ────────────────────────────────────────────────────────

/** One scout's pit-duty check-ins at an event. Callers check access first. */
export async function scoutPitCheckIns(ctx: QueryCtx, eventKey: string, userId: Id<"users">) {
  const rows = await ctx.db
    .query("pitDutyCheckIns")
    .withIndex("by_scout_event", (q) => q.eq("scoutId", userId).eq("eventKey", eventKey))
    .collect();
  return rows.map((r) => ({ rotationId: r.rotationId, reportedAt: r.reportedAt }));
}

/** The signed-in scout's pit-duty check-ins at an event. */
export const getMyPitDutyCheckIns = query({
  args: { eventKey: v.string() },
  handler: async (ctx, { eventKey }) => {
    const userId = await eventViewerId(ctx, eventKey);
    if (!userId) return [];
    return await scoutPitCheckIns(ctx, eventKey, userId);
  },
});

/** Report for a pit-duty shift. Idempotent — reporting twice keeps the first
 *  timestamp rather than inserting a second row.
 *
 *  A scout may only check in to a rotation they are actually rostered on, and
 *  the roster is read from the rotation row here rather than trusted from the
 *  client. Hiding the button is not a gate.
 */
export const reportPitDuty = mutation({
  args: { eventKey: v.string(), rotationId: v.id("pitRotations") },
  handler: async (ctx, { eventKey, rotationId }) => {
    const userId = await eventViewerId(ctx, eventKey);
    if (!userId) throw new Error("Not authenticated");

    const rotation = await ctx.db.get(rotationId);
    if (!rotation || rotation.eventKey !== eventKey) {
      throw new Error("Pit rotation not found at this event");
    }
    if (!rotation.scoutIds.includes(userId)) {
      throw new Error("You are not assigned to this pit rotation");
    }

    const existing = await ctx.db
      .query("pitDutyCheckIns")
      .withIndex("by_scout_rotation", (q) => q.eq("scoutId", userId).eq("rotationId", rotationId))
      .first();
    if (existing) return existing._id;

    const id = await ctx.db.insert("pitDutyCheckIns", {
      scoutId: userId, eventKey, rotationId, reportedAt: Date.now(),
    });
    // Pit duty produces no form submission, so this is its own payout —
    // paid once per rotation since a repeat report short-circuits above.
    await awardCoins(
      ctx, userId, eventKey, PIT_DUTY_REWARD, "pit_duty_reward",
      "Pit duty", rotationId,
    );
    return id;
  },
});

/** Undo a check-in — a mis-tap on a phone mid-event has to be recoverable.
 *  Only ever deletes the caller's own row. */
export const unreportPitDuty = mutation({
  args: { rotationId: v.id("pitRotations") },
  handler: async (ctx, { rotationId }) => {
    const userId = await getApprovedUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    const existing = await ctx.db
      .query("pitDutyCheckIns")
      .withIndex("by_scout_rotation", (q) => q.eq("scoutId", userId).eq("rotationId", rotationId))
      .first();
    if (existing) {
      await ctx.db.delete(existing._id);
      // Reverse the reportPitDuty payout — otherwise report→undo→report
      // repeated farms unlimited coins. Claw back what the ledger says this
      // rotation actually paid (net of earlier revokes), not the current
      // constant, so check-ins made before a reward change or before the
      // ledger existed can't be over- or under-reversed.
      const txns = await ctx.db
        .query("coinTransactions")
        .withIndex("by_user_event", (q) => q.eq("userId", userId).eq("eventKey", existing.eventKey))
        .collect();
      const outstanding = txns
        .filter(
          (t) =>
            t.relatedId === rotationId &&
            (t.type === "pit_duty_reward" || t.type === "pit_duty_revoked")
        )
        .reduce((sum, t) => sum + t.amount, 0);
      await revokeCoins(
        ctx, userId, existing.eventKey, outstanding, "pit_duty_revoked",
        "Pit duty undone", rotationId,
      );
    }
  },
});

export const getMyPreferences = query({
  args: { eventKey: v.string() },
  handler: async (ctx, { eventKey }) => {
    const userId = await eventViewerId(ctx, eventKey);
    if (!userId) return null;
    return await ctx.db
      .query("scoutPreferences")
      .withIndex("by_scout_event", (q) => q.eq("scoutId", userId).eq("eventKey", eventKey))
      .first();
  },
});

/** Save (create or update) the current user's preferences for an event */
export const upsertMyPreferences = mutation({
  args: {
    eventKey:          v.string(),
    preferredPartners: v.array(v.id("users")),
    wantsMoreMatches:  v.boolean(),
    wantsPitRotation:  v.boolean(),
    wantsPitScouting:  v.optional(v.boolean()),
  },
  handler: async (ctx, { eventKey, preferredPartners, wantsMoreMatches, wantsPitRotation, wantsPitScouting }) => {
    const userId = await eventViewerId(ctx, eventKey);
    if (!userId) throw new Error("Not authenticated");
    const existing = await ctx.db
      .query("scoutPreferences")
      .withIndex("by_scout_event", (q) => q.eq("scoutId", userId).eq("eventKey", eventKey))
      .first();
    const data = { preferredPartners, wantsMoreMatches, wantsPitRotation, wantsPitScouting, updatedAt: Date.now() };
    if (existing) {
      await ctx.db.patch(existing._id, data);
    } else {
      await ctx.db.insert("scoutPreferences", { scoutId: userId, eventKey, ...data });
    }
  },
});

/** All scout preferences for an event — admin-only (ManageScouts, Scheduling).
 *  Non-admins get [] rather than an error so cached/offline renders degrade. */
export const listAllPreferences = query({
  args: { eventKey: v.string() },
  handler: async (ctx, { eventKey }) => {
    if (!(await isCurrentUserAdminEligible(ctx))) return [];
    if (!(await canViewEvent(ctx, eventKey))) return [];
    return await ctx.db
      .query("scoutPreferences")
      .withIndex("by_event", (q) => q.eq("eventKey", eventKey))
      .collect();
  },
});

/**
 * Admin override: set (create or replace) another scout's preferences for an
 * event. Used in Manage Scouts so admins can correct/bias preferences when
 * too many scouts pick the same option or a job is short-staffed.
 */
export const adminSetPreferences = mutation({
  args: {
    scoutId:           v.id("users"),
    eventKey:          v.string(),
    preferredPartners: v.array(v.id("users")),
    wantsMoreMatches:  v.boolean(),
    wantsPitRotation:  v.boolean(),
    wantsPitScouting:  v.boolean(),
  },
  handler: async (ctx, { scoutId, eventKey, preferredPartners, wantsMoreMatches, wantsPitRotation, wantsPitScouting }) => {
    await requireAdmin(ctx);
    const existing = await ctx.db
      .query("scoutPreferences")
      .withIndex("by_scout_event", (q) => q.eq("scoutId", scoutId).eq("eventKey", eventKey))
      .first();
    const data = { preferredPartners, wantsMoreMatches, wantsPitRotation, wantsPitScouting, updatedAt: Date.now() };
    if (existing) {
      await ctx.db.patch(existing._id, data);
    } else {
      await ctx.db.insert("scoutPreferences", { scoutId, eventKey, ...data });
    }
  },
});

// ── Schedule Exclusions ───────────────────────────────────────────────────────

/** Get the permanently excluded scout IDs for an event */
export const getScheduleExclusions = query({
  args: { eventKey: v.string() },
  handler: async (ctx, { eventKey }) => {
    if (!(await canViewEvent(ctx, eventKey))) return null;
    const row = await ctx.db
      .query("scheduleExclusions")
      .withIndex("by_event", (q) => q.eq("eventKey", eventKey))
      .first();
    return row?.excludedScoutIds ?? [];
  },
});

/** Set the excluded scout IDs for an event (admin action — replaces the full list) */
export const setScheduleExclusions = mutation({
  args: {
    eventKey: v.string(),
    excludedScoutIds: v.array(v.id("users")),
    adminKey: v.optional(v.string()),
  },
  handler: async (ctx, { eventKey, excludedScoutIds, adminKey }) => {
    await requireAdmin(ctx, adminKey);
    const existing = await ctx.db
      .query("scheduleExclusions")
      .withIndex("by_event", (q) => q.eq("eventKey", eventKey))
      .first();
    if (existing) {
      await ctx.db.patch(existing._id, { excludedScoutIds, updatedAt: Date.now() });
    } else {
      await ctx.db.insert("scheduleExclusions", { eventKey, excludedScoutIds, updatedAt: Date.now() });
    }
  },
});
