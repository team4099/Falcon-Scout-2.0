/**
 * The event pack (convex/eventPack.ts): what one scout gets back for an event.
 * Own rows only, team numbers resolved from the stored schedule, the same access
 * rule as every other event read, and the end-of-event time.
 */
import { convexTest } from "convex-test";
import { describe, expect, test } from "vitest";
import { api } from "./_generated/api";
import schema from "./schema";
import { EVENT_TAIL_MS, eventEndsAt } from "./eventPack";

const modules = import.meta.glob("./**/*.ts");
const EVENT = "2026vaale";
const SCHEDULE = [
  { m: 1, t: 1_800_000_000, red: [254, 1678, 971], blue: [4099, 118, 1114] },
  { m: 2, t: 1_800_000_600, red: [4099, 254, 118], blue: [971, 1678, 1114] },
];

async function setup() {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const scoutId = await ctx.db.insert("users", { name: "Scout", email: "scout@team4099.com" });
    const otherId = await ctx.db.insert("users", { name: "Other", email: "other@team4099.com" });
    const freeId = await ctx.db.insert("users", { name: "Free", email: "free@team4099.com" });
    const guestId = await ctx.db.insert("users", { name: "Guest", email: "guest@example.org" });
    await ctx.db.insert("guestAccess", { email: "guest@example.org", status: "approved", requestedAt: 1 });
    await ctx.db.insert("eventMatchSchedules", { eventKey: EVENT, matches: SCHEDULE, updatedAt: 1 });
    await ctx.db.insert("matchAssignments", {
      eventKey: EVENT, matchNumber: 1, matchLabel: "Q1", position: "red2", scoutId,
    });
    await ctx.db.insert("matchAssignments", {
      eventKey: EVENT, matchNumber: 2, matchLabel: "Q2", position: "blue3", scoutId,
    });
    // Not in the schedule, so no team number can be resolved.
    await ctx.db.insert("matchAssignments", {
      eventKey: EVENT, matchNumber: 9, matchLabel: "Q9", position: "red1", scoutId,
    });
    await ctx.db.insert("matchAssignments", {
      eventKey: EVENT, matchNumber: 1, matchLabel: "Q1", position: "red1", scoutId: otherId,
    });
    const rotationId = await ctx.db.insert("pitRotations", {
      eventKey: EVENT, startMatch: 10, endMatch: 12, scoutIds: [scoutId], driveTeamScoutIds: [],
    });
    await ctx.db.insert("pitRotations", {
      eventKey: EVENT, startMatch: 20, endMatch: 22, scoutIds: [otherId], driveTeamScoutIds: [],
    });
    await ctx.db.insert("pitDutyCheckIns", { scoutId, eventKey: EVENT, rotationId, reportedAt: 777 });
    await ctx.db.insert("pitScoutingTeams", { eventKey: EVENT, teamNumber: 254, scoutIds: [scoutId] });
    await ctx.db.insert("pitScoutingTeams", { eventKey: EVENT, teamNumber: 118, scoutIds: [otherId] });
    return { scoutId, otherId, freeId, guestId, rotationId };
  });
  const scout = t.withIdentity({ subject: ids.scoutId, issuer: "test" });
  const other = t.withIdentity({ subject: ids.otherId, issuer: "test" });
  const free = t.withIdentity({ subject: ids.freeId, issuer: "test" });
  const guest = t.withIdentity({ subject: ids.guestId, issuer: "test" });
  return { t, ...ids, scout, other, free, guest };
}

describe("getEventPack", () => {
  test("assignments are the caller's own, with team numbers from the stored schedule", async () => {
    const { scout, scoutId } = await setup();
    const pack = await scout.query(api.eventPack.getEventPack, { eventKey: EVENT });
    expect(pack!.userId).toBe(scoutId);
    const rows = pack!.assignments.map((a) => [a.matchNumber, a.teamNumber]).sort((x, y) => x[0]! - y[0]!);
    // Q1 red2 = 1678, Q2 blue3 = 1114, Q9 has no schedule row, so null.
    expect(rows).toEqual([[1, 1678], [2, 1114], [9, null]]);
  });

  test("with no schedule synced, team numbers are null and endsAt is null", async () => {
    // Team accounts can read any event, so this is a plain event with nothing in it.
    const { scout } = await setup();
    const pack = await scout.query(api.eventPack.getEventPack, { eventKey: "2026nosched" });
    expect(pack).not.toBeNull();
    expect(pack!.assignments).toEqual([]);
    expect(pack!.schedule).toEqual([]);
    expect(pack!.endsAt).toBeNull();
  });

  test("with no schedule synced, a match's team number is null", async () => {
    const { t, scout, scoutId } = await setup();
    await t.run(async (ctx) => {
      await ctx.db.insert("matchAssignments", {
        eventKey: "2026nosched", matchNumber: 1, matchLabel: "Q1", position: "blue1", scoutId,
      });
    });
    const pack = await scout.query(api.eventPack.getEventPack, { eventKey: "2026nosched" });
    expect(pack!.assignments.map((a) => a.teamNumber)).toEqual([null]);
  });

  test("pit duty, pit scouting and check-ins are only the caller's", async () => {
    const { scout, rotationId } = await setup();
    const pack = await scout.query(api.eventPack.getEventPack, { eventKey: EVENT });
    expect(pack!.pitRotations.map((r) => r.startMatch)).toEqual([10]);
    expect(pack!.pitScoutingTeams.map((p) => p.teamNumber)).toEqual([254]);
    expect(pack!.pitCheckIns).toEqual([{ rotationId, reportedAt: 777 }]);
  });

  test("a scout with nothing assigned gets empty lists, not null", async () => {
    const { free } = await setup();
    const pack = await free.query(api.eventPack.getEventPack, { eventKey: EVENT });
    expect(pack).toMatchObject({
      assignments: [], pitRotations: [], pitScoutingTeams: [], pitCheckIns: [], roster: null,
    });
  });

  test("templates are the active forms, minus checklists and inactive ones", async () => {
    const { t, scout } = await setup();
    await t.run(async (ctx) => {
      await ctx.db.insert("formTemplates", { name: "Match", fields: [], isActive: true, formType: "default" });
      await ctx.db.insert("formTemplates", { name: "Old match", fields: [], isActive: false, formType: "default" });
      await ctx.db.insert("formTemplates", { name: "Legacy", fields: [], isActive: true, formType: "checklist" });
      await ctx.db.insert("formTemplates", { name: "Pit", fields: [], isActive: true, formType: "pit" });
    });
    const pack = await scout.query(api.eventPack.getEventPack, { eventKey: EVENT });
    expect(pack!.templates.map((f) => f.name).sort()).toEqual(["Match", "Pit"]);
  });

  test("roster is the synced team list, or null before any sync", async () => {
    const { t, scout } = await setup();
    await t.run(async (ctx) => {
      await ctx.db.insert("eventTeamRosters", { eventKey: EVENT, teamNumbers: [254, 4099], updatedAt: 1 });
    });
    const pack = await scout.query(api.eventPack.getEventPack, { eventKey: EVENT });
    expect(pack!.roster).toEqual([254, 4099]);
  });

  test("endsAt is the last scheduled qual plus the event tail", async () => {
    const { scout } = await setup();
    const pack = await scout.query(api.eventPack.getEventPack, { eventKey: EVENT });
    expect(pack!.endsAt).toBe(SCHEDULE[1]!.t * 1000 + EVENT_TAIL_MS);
    expect(pack!.schedule).toEqual(SCHEDULE);
  });

  test("a signed-out caller gets null", async () => {
    const { t } = await setup();
    expect(await t.query(api.eventPack.getEventPack, { eventKey: EVENT })).toBeNull();
  });

  test("a guest not on the event roster gets null, and one on it gets their pack", async () => {
    const { t, guest, guestId } = await setup();
    expect(await guest.query(api.eventPack.getEventPack, { eventKey: EVENT })).toBeNull();
    await t.run(async (ctx) => {
      const adminId = await ctx.db.insert("users", { name: "Admin", email: "czhao@team4099.com" });
      await ctx.db.insert("eventRoster", { eventKey: EVENT, userId: guestId, addedAt: 1, addedBy: adminId });
    });
    const pack = await guest.query(api.eventPack.getEventPack, { eventKey: EVENT });
    expect(pack).not.toBeNull();
    expect(pack!.assignments).toEqual([]);
  });
});

describe("eventEndsAt", () => {
  test("uses the latest scheduled time, not the last entry", () => {
    expect(eventEndsAt([
      { m: 1, t: 300, red: [], blue: [] },
      { m: 2, red: [], blue: [] },
      { m: 3, t: 200, red: [], blue: [] },
    ])).toBe(300 * 1000 + EVENT_TAIL_MS);
  });

  test("is null when no match has a time", () => {
    expect(eventEndsAt([])).toBeNull();
    expect(eventEndsAt([{ m: 1, red: [], blue: [] }])).toBeNull();
  });
});
