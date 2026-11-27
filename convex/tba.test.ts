/**
 * The TBA proxy (convex/tba.ts) is the only place the TBA key exists. These
 * cover: who may call it, that it can't be aimed at arbitrary TBA paths, that
 * the key is sent upstream but never returned, and that the legacy per-user
 * key stored in userSettings is no longer readable by clients.
 */
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
const SECRET = "test-tba-secret-key";

async function setup() {
  const t = convexTest(schema, modules);
  const [scoutId, guestId] = await t.run(async (ctx) => [
    await ctx.db.insert("users", { name: "Scout", email: "scout@team4099.com" }),
    await ctx.db.insert("users", { name: "Guest", email: "guest@example.org" }),
  ]);
  return {
    t,
    scoutId,
    scout: t.withIdentity({ subject: scoutId, issuer: "test", email: "scout@team4099.com" }),
    guest: t.withIdentity({ subject: guestId, issuer: "test", email: "guest@example.org" }),
  };
}

describe("tba.fetchTba", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    process.env.TBA_API_KEY = SECRET;
    fetchMock.mockReset();
    fetchMock.mockImplementation(
      async () => new Response(JSON.stringify([{ team_number: 4099 }]), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    delete process.env.TBA_API_KEY;
    vi.unstubAllGlobals();
  });

  test("approved scout gets data; key goes upstream in a header, never in the result", async () => {
    const { scout } = await setup();
    const res = await scout.action(api.tba.fetchTba, { path: "/event/2026vaale1/teams" });
    expect(res).toEqual({ status: 200, data: [{ team_number: 4099 }] });
    expect(JSON.stringify(res)).not.toContain(SECRET);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://www.thebluealliance.com/api/v3/event/2026vaale1/teams");
    expect(init.headers["X-TBA-Auth-Key"]).toBe(SECRET);
  });

  test("signed-out and unapproved-guest callers get 401 and never reach TBA", async () => {
    const { t, guest } = await setup();
    expect(await t.action(api.tba.fetchTba, { path: "/team/frc4099" })).toEqual({ status: 401, data: null });
    expect(await guest.action(api.tba.fetchTba, { path: "/team/frc4099" })).toEqual({ status: 401, data: null });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test.each([
    "/status",
    "/team/frc4099/../../account",
    "/event/2026vaale1/teams/simple/../../..",
    "/team/frc4099?x=1",
    "//evil.example/team/frc4099",
    "https://evil.example/team/frc4099",
    "/event/2026vaale1/awards",
  ])("path %s is rejected with 400 and not forwarded", async (path) => {
    const { scout } = await setup();
    expect(await scout.action(api.tba.fetchTba, { path })).toEqual({ status: 400, data: null });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("every path src/lib/api.ts uses is allowed", async () => {
    const { scout } = await setup();
    for (const path of [
      "/event/2026vaale1/teams",
      "/event/2026vaale1/rankings",
      "/event/2026vaale1/matches",
      "/event/2026vaale1/insights",
      "/event/2026vaale1/alliances",
      "/team/frc4099",
      "/team/frc4099/media/2026",
    ]) {
      expect((await scout.action(api.tba.fetchTba, { path })).status).toBe(200);
    }
  });

  test("503 when the deployment has no key; upstream failures pass their status through", async () => {
    const { scout } = await setup();
    delete process.env.TBA_API_KEY;
    expect(await scout.action(api.tba.fetchTba, { path: "/team/frc4099" })).toEqual({ status: 503, data: null });

    process.env.TBA_API_KEY = SECRET;
    fetchMock.mockImplementationOnce(async () => new Response("nope", { status: 401 }));
    // TBA rejecting our key must not look like the caller being signed out (401).
    expect((await scout.action(api.tba.fetchTba, { path: "/team/frc4099" })).status).toBe(503);
    fetchMock.mockImplementationOnce(async () => new Response("gone", { status: 404 }));
    expect((await scout.action(api.tba.fetchTba, { path: "/team/frc4099" })).status).toBe(404);
    fetchMock.mockImplementationOnce(async () => { throw new Error("network"); });
    expect((await scout.action(api.tba.fetchTba, { path: "/team/frc4099" })).status).toBe(502);
  });

  test("a matches response is stored as the event's compact schedule; other paths are not", async () => {
    const { t, scout } = await setup();
    const EVENT = "2026vaale1";
    const teams = (keys: string[]) => ({ team_keys: keys });
    const matches = [
      { key: `${EVENT}_sf1m1`, comp_level: "sf", match_number: 1, alliances: { red: teams(["frc1", "frc2", "frc3"]), blue: teams(["frc4", "frc5", "frc6"]) } },
      { key: `${EVENT}_qm2`, comp_level: "qm", match_number: 2, time: 1_800_000_600, predicted_time: 1_800_000_900, alliances: { red: teams(["frc4099", "frc254", "frc118"]), blue: teams(["frc971", "frc1678", "frc1114"]) } },
      { key: `${EVENT}_qm1`, comp_level: "qm", match_number: 1, time: 1_800_000_000, alliances: { red: teams(["frc254", "frc1678", "frc971"]), blue: teams(["frc4099", "frc118", "frc1114"]) } },
    ];
    fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify(matches), { status: 200 }));

    // The caller still gets TBA's response exactly as before.
    expect(await scout.action(api.tba.fetchTba, { path: `/event/${EVENT}/matches` })).toEqual({ status: 200, data: matches });

    const rows = await t.run((ctx) => ctx.db.query("eventMatchSchedules").collect());
    expect(rows).toHaveLength(1);
    expect(rows[0].eventKey).toBe(EVENT);
    expect(rows[0].matches).toEqual([
      { m: 1, t: 1_800_000_000, red: [254, 1678, 971], blue: [4099, 118, 1114] },
      { m: 2, t: 1_800_000_600, red: [4099, 254, 118], blue: [971, 1678, 1114] },
    ]);

    // Other endpoints leave the schedule alone.
    await scout.action(api.tba.fetchTba, { path: `/event/${EVENT}/teams` });
    expect(await t.run((ctx) => ctx.db.query("eventMatchSchedules").collect())).toHaveLength(1);
  });
});

describe("legacy per-user TBA key", () => {
  test("getUserSettings never returns a stored tbaApiKey", async () => {
    const { t, scout, scoutId } = await setup();
    await t.run((ctx) => ctx.db.insert("userSettings", { userId: scoutId, tbaApiKey: SECRET }));
    const settings = await scout.query(api.users.getUserSettings, {});
    expect(settings).not.toBeNull();
    expect(JSON.stringify(settings)).not.toContain(SECRET);
    expect(settings).not.toHaveProperty("tbaApiKey");
  });

  test("setTbaApiKey is a no-op that stores nothing", async () => {
    const { t, scout } = await setup();
    await scout.mutation(api.users.setTbaApiKey, { key: SECRET });
    expect(await t.run((ctx) => ctx.db.query("userSettings").collect())).toEqual([]);
  });

  test("scrubStoredTbaKeys erases stored keys and reports the count", async () => {
    const { t, scoutId } = await setup();
    await t.run((ctx) => ctx.db.insert("userSettings", { userId: scoutId, tbaApiKey: SECRET }));
    expect(await t.mutation(internal.users.scrubStoredTbaKeys, {})).toBe(1);
    const rows = await t.run((ctx) => ctx.db.query("userSettings").collect());
    expect(rows.every((r) => r.tbaApiKey === undefined)).toBe(true);
  });
});

describe("admin-entered TBA key", () => {
  const KEY = "a".repeat(64);
  beforeEach(() => {
    delete process.env.TBA_API_KEY;
    vi.stubGlobal("fetch", vi.fn(async () => new Response("[]", { status: 200 })));
  });
  afterEach(() => vi.unstubAllGlobals());

  test("non-admins cannot set or clear it", async () => {
    const { scout } = await setup();
    await expect(scout.mutation(api.tba.setKey, { key: KEY })).rejects.toThrow(/Admin/);
    await expect(scout.mutation(api.tba.clearKey, {})).rejects.toThrow(/Admin/);
  });

  test("admin-set key is used upstream, never returned, and rejects junk", async () => {
    const t = convexTest(schema, modules);
    const id = await t.run((ctx) => ctx.db.insert("users", { name: "A", email: "devadmin@team4099.com" }));
    const asAdmin = t.withIdentity({ subject: id, issuer: "test", email: "devadmin@team4099.com" });
    const prev = process.env.ALLOW_DEV_LOGIN;
    process.env.ALLOW_DEV_LOGIN = "true";
    try {
      await expect(asAdmin.mutation(api.tba.setKey, { key: "short" })).rejects.toThrow(/TBA API key/);
      expect(await asAdmin.query(api.tba.hasKey, {})).toBe(false);
      await asAdmin.mutation(api.tba.setKey, { key: ` ${KEY} ` });
      expect(await asAdmin.query(api.tba.hasKey, {})).toBe(true);
      expect(JSON.stringify(await asAdmin.query(api.tba.hasKey, {}))).not.toContain(KEY);

      const res = await asAdmin.action(api.tba.fetchTba, { path: "/team/frc4099" });
      expect(res.status).toBe(200);
      const init = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0][1];
      expect(init.headers["X-TBA-Auth-Key"]).toBe(KEY);

      await asAdmin.mutation(api.tba.clearKey, {});
      expect(await asAdmin.query(api.tba.hasKey, {})).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.ALLOW_DEV_LOGIN; else process.env.ALLOW_DEV_LOGIN = prev;
    }
  });

  test("hasKey answers null for non-admins", async () => {
    const { scout } = await setup();
    expect(await scout.query(api.tba.hasKey, {})).toBeNull();
  });
});
