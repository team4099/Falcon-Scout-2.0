/**
 * The compact qual schedule (convex/matchSchedule.ts): how TBA's response is
 * reduced, that a repeat fetch writes nothing, that an empty response never
 * wipes a stored schedule, and that clients have no way to write one.
 */
import { convexTest } from "convex-test";
import { afterEach, describe, expect, test, vi } from "vitest";
import { internal } from "./_generated/api";
import schema from "./schema";
import {
  compactSchedule,
  loadMatchSchedule,
  teamForPosition,
  upsertFromTba,
  type CompactMatch,
} from "./matchSchedule";

const modules = import.meta.glob("./**/*.ts");
const EVENT = "2026vaale";

// A TBA match with the fields the parser reads. predicted_time is set so the
// tests can prove it never reaches the stored copy.
function tbaMatch(overrides: Record<string, unknown> = {}) {
  return {
    key: `${EVENT}_qm1`,
    comp_level: "qm",
    match_number: 1,
    time: 1_800_000_000,
    predicted_time: 1_800_000_999,
    alliances: {
      red: { team_keys: ["frc254", "frc1678", "frc971"] },
      blue: { team_keys: ["frc4099", "frc118", "frc1114"] },
    },
    ...overrides,
  };
}

const SCHEDULE: CompactMatch[] = [
  { m: 1, t: 1_800_000_000, red: [254, 1678, 971], blue: [4099, 118, 1114] },
  { m: 2, red: [4099, 254, 118], blue: [971, 1678, 1114] },
];

afterEach(() => vi.restoreAllMocks());

describe("compactSchedule", () => {
  test("keeps qual matches only, parses teams, sorts by match number, keeps scheduled time", () => {
    const out = compactSchedule([
      tbaMatch({ match_number: 3, time: 1_800_001_200 }),
      tbaMatch({ match_number: 2, comp_level: "sf" }),
      tbaMatch({ match_number: 2, time: null }),
      tbaMatch({ match_number: 1 }),
    ]);
    expect(out).toStrictEqual([
      { m: 1, t: 1_800_000_000, red: [254, 1678, 971], blue: [4099, 118, 1114] },
      { m: 2, red: [254, 1678, 971], blue: [4099, 118, 1114] },
      { m: 3, t: 1_800_001_200, red: [254, 1678, 971], blue: [4099, 118, 1114] },
    ]);
    expect(JSON.stringify(out)).not.toContain("1800000999");
  });

  test("drops malformed entries and keeps the valid ones", () => {
    const junk = [
      null,
      "qm",
      tbaMatch({ match_number: "4" }),
      tbaMatch({ match_number: 0 }),
      tbaMatch({ match_number: 2.5 }),
      tbaMatch({ match_number: 5, alliances: undefined }),
      tbaMatch({ match_number: 6, alliances: { red: { team_keys: ["frc254", "frc1678"] }, blue: { team_keys: ["frc4099", "frc118", "frc1114"] } } }),
      tbaMatch({ match_number: 7, alliances: { red: { team_keys: ["frc254", "frc1678", "surrogate"] }, blue: { team_keys: ["frc4099", "frc118", "frc1114"] } } }),
      tbaMatch({ match_number: 8, alliances: { red: { team_keys: ["frc254", "frc1678", "frc971"] }, blue: "oops" } }),
    ];
    const out = compactSchedule([...junk, tbaMatch({ match_number: 10 })]);
    expect(out.map((x) => x.m)).toEqual([10]);
  });

  test("a non-numeric or missing time is left off rather than stored as junk", () => {
    const [a] = compactSchedule([tbaMatch({ time: "later" })]);
    expect(a).not.toHaveProperty("t");
  });

  test("non-array input gives an empty list", () => {
    expect(compactSchedule(undefined)).toEqual([]);
    expect(compactSchedule({ matches: [] })).toEqual([]);
    expect(compactSchedule("frc254")).toEqual([]);
  });
});

describe("teamForPosition", () => {
  test("maps each alliance slot to its team", () => {
    const match = SCHEDULE[0];
    expect(teamForPosition(match, "red1")).toBe(254);
    expect(teamForPosition(match, "red2")).toBe(1678);
    expect(teamForPosition(match, "red3")).toBe(971);
    expect(teamForPosition(match, "blue1")).toBe(4099);
    expect(teamForPosition(match, "blue2")).toBe(118);
    expect(teamForPosition(match, "blue3")).toBe(1114);
  });

  test("a slot the match does not fill gives null", () => {
    expect(teamForPosition({ m: 9, red: [254], blue: [] }, "red2")).toBeNull();
    expect(teamForPosition({ m: 9, red: [254], blue: [] }, "blue1")).toBeNull();
  });
});

describe("upsertFromTba", () => {
  test("inserts a schedule, then a repeat with the same matches writes nothing", async () => {
    const t = convexTest(schema, modules);
    await t.mutation(internal.matchSchedule.upsertFromTba, { eventKey: EVENT, matches: SCHEDULE });
    const [first] = await t.run((ctx) => ctx.db.query("eventMatchSchedules").collect());
    expect(first).toMatchObject({ eventKey: EVENT, matches: SCHEDULE });

    // A later clock would show up in updatedAt if the repeat wrote anything.
    vi.spyOn(Date, "now").mockReturnValue(first.updatedAt + 60_000);
    await t.mutation(internal.matchSchedule.upsertFromTba, { eventKey: EVENT, matches: SCHEDULE });

    const rows = await t.run((ctx) => ctx.db.query("eventMatchSchedules").collect());
    expect(rows).toHaveLength(1);
    expect(rows[0]._id).toBe(first._id);
    expect(rows[0].updatedAt).toBe(first.updatedAt);
  });

  test("a changed schedule is patched in place with a new updatedAt", async () => {
    const t = convexTest(schema, modules);
    await t.mutation(internal.matchSchedule.upsertFromTba, { eventKey: EVENT, matches: SCHEDULE });
    const [first] = await t.run((ctx) => ctx.db.query("eventMatchSchedules").collect());

    // A team swap, as TBA publishes after a substitution.
    const changed: CompactMatch[] = [SCHEDULE[0], { ...SCHEDULE[1], red: [254, 1678, 971] }];
    vi.spyOn(Date, "now").mockReturnValue(first.updatedAt + 60_000);
    await t.mutation(internal.matchSchedule.upsertFromTba, { eventKey: EVENT, matches: changed });

    const rows = await t.run((ctx) => ctx.db.query("eventMatchSchedules").collect());
    expect(rows).toHaveLength(1);
    expect(rows[0]._id).toBe(first._id);
    expect(rows[0].matches).toEqual(changed);
    expect(rows[0].updatedAt).toBe(first.updatedAt + 60_000);
  });

  test("an empty response never wipes a stored schedule, and inserts nothing when none is stored", async () => {
    const t = convexTest(schema, modules);
    await t.mutation(internal.matchSchedule.upsertFromTba, { eventKey: EVENT, matches: [] });
    expect(await t.run((ctx) => ctx.db.query("eventMatchSchedules").collect())).toEqual([]);

    await t.mutation(internal.matchSchedule.upsertFromTba, { eventKey: EVENT, matches: SCHEDULE });
    await t.mutation(internal.matchSchedule.upsertFromTba, { eventKey: EVENT, matches: [] });
    expect(await t.run((ctx) => loadMatchSchedule(ctx, EVENT))).toEqual(SCHEDULE);
  });

  test("each event keeps its own schedule", async () => {
    const t = convexTest(schema, modules);
    await t.mutation(internal.matchSchedule.upsertFromTba, { eventKey: EVENT, matches: SCHEDULE });
    await t.mutation(internal.matchSchedule.upsertFromTba, { eventKey: "2026chcmp", matches: [SCHEDULE[1]] });
    expect(await t.run((ctx) => loadMatchSchedule(ctx, EVENT))).toEqual(SCHEDULE);
    expect(await t.run((ctx) => loadMatchSchedule(ctx, "2026chcmp"))).toEqual([SCHEDULE[1]]);
  });

  // convex-test calls functions directly and doesn't enforce visibility, so
  // check the marker Convex's own registration sets on internal functions.
  test("is registered as internal, so no client can call it", () => {
    expect(upsertFromTba.isInternal).toBe(true);
  });
});

describe("loadMatchSchedule", () => {
  test("returns [] for an event with no schedule, and the stored matches once one is synced", async () => {
    const t = convexTest(schema, modules);
    expect(await t.run((ctx) => loadMatchSchedule(ctx, EVENT))).toEqual([]);
    await t.mutation(internal.matchSchedule.upsertFromTba, { eventKey: EVENT, matches: SCHEDULE });
    expect(await t.run((ctx) => loadMatchSchedule(ctx, EVENT))).toEqual(SCHEDULE);
  });
});
