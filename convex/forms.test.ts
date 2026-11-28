/**
 * Submission + backfill behaviour.
 *
 * The compLevel backfill is the one fix that touches historical data, so its
 * recovery rules are pinned down here: rows written by the online path carry
 * _matchPrefix and can be recovered; rows that synced through the old offline
 * queue never stored it and must be left unset rather than guessed.
 */
import { convexTest } from "convex-test";
import { describe, expect, test } from "vitest";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { SUBMISSIONS_PAGE } from "./forms";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
// Admin access is tied to the caller's Google identity email (see
// convex/adminAuth.ts), so this identity is only "admin" once it carries an
// allowlisted email.
const admin = { subject: "admin|1", issuer: "test", email: "czhao@team4099.com" };

async function seed(t: ReturnType<typeof convexTest>) {
  return t.run(async (ctx) => {
    const templateId = await ctx.db.insert("formTemplates", {
      name: "Match", fields: [], isActive: true,
    });
    const row = (
      matchNumber: number,
      data: Record<string, unknown>,
      compLevel?: "qm" | "elim",
    ) =>
      ctx.db.insert("formSubmissions", {
        templateId, eventKey: "2025chcmp", matchNumber, teamNumber: 4099,
        data: JSON.stringify(data), syncedAt: Date.now(),
        ...(compLevel ? { compLevel } : {}),
      });

    return {
      templateId,
      // written by the online path before the column existed — recoverable
      legacyQual: await row(5, { _matchPrefix: "qm", _matchNumber: 5, x: 1 }),
      legacyElim: await row(5, { _matchPrefix: "elim", _matchNumber: 5, x: 2 }),
      // synced through the old offline queue — no prefix was ever stored
      orphan: await row(9, { x: 3 }),
      // already migrated
      modern: await row(12, { _matchPrefix: "qm", x: 4 }, "qm"),
    };
  });
}

describe("backfillCompLevel", () => {
  test("requires admin", async () => {
    const t = convexTest(schema, modules);
    const nonAdmin = { subject: "scout|1", issuer: "test", email: "scout@team4099.com" };
    await expect(
      t.withIdentity(nonAdmin).mutation(api.forms.backfillCompLevel, {}),
    ).rejects.toThrow(/Admin access required/i);
  });

  test("recovers what it can and leaves orphans unset", async () => {
    const t = convexTest(schema, modules);
    const ids = await seed(t);

    const result = await t
      .withIdentity(admin)
      .mutation(api.forms.backfillCompLevel, {});

    expect(result).toEqual({
      total: 4,
      updated: 2,        // the two legacy rows
      alreadySet: 1,     // the modern row
      unrecoverable: 1,  // the orphan
    });

    const got = await t.run(async (ctx) => ({
      legacyQual: (await ctx.db.get(ids.legacyQual))?.compLevel,
      legacyElim: (await ctx.db.get(ids.legacyElim))?.compLevel,
      orphan: (await ctx.db.get(ids.orphan))?.compLevel,
      modern: (await ctx.db.get(ids.modern))?.compLevel,
    }));

    expect(got.legacyQual).toBe("qm");
    expect(got.legacyElim).toBe("elim");
    // Critically: NOT defaulted to "qm". A wrong comp level silently corrupts
    // averages; an unknown one is honest.
    expect(got.orphan).toBeUndefined();
    expect(got.modern).toBe("qm");
  });

  test("is safe to run twice", async () => {
    const t = convexTest(schema, modules);
    await seed(t);
    const as = t.withIdentity(admin);
    await as.mutation(api.forms.backfillCompLevel, {});
    const second = await as.mutation(api.forms.backfillCompLevel, {});
    expect(second).toEqual({ total: 4, updated: 0, alreadySet: 3, unrecoverable: 1 });
  });

  test("survives a row whose data is not valid JSON", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      const templateId = await ctx.db.insert("formTemplates", {
        name: "T", fields: [], isActive: true,
      });
      await ctx.db.insert("formSubmissions", {
        templateId, eventKey: "e", matchNumber: 1, teamNumber: 1,
        data: "{not json", syncedAt: Date.now(),
      });
    });
    const r = await t
      .withIdentity(admin)
      .mutation(api.forms.backfillCompLevel, {});
    expect(r.unrecoverable).toBe(1);
  });
});

describe("submitForm", () => {
  test("persists compLevel so qual N and elim N stay distinct", async () => {
    const t = convexTest(schema, modules);
    const userId = await t.run(async (ctx) => ctx.db.insert("users", { name: "S", email: "s@team4099.com" }));
    const as = t.withIdentity({ subject: userId, issuer: "test" });
    const templateId = await t.run(async (ctx) =>
      ctx.db.insert("formTemplates", { name: "T", fields: [], isActive: true }),
    );

    await as.mutation(api.forms.submitForm, {
      templateId, eventKey: "2025chcmp", matchNumber: 5,
      compLevel: "qm", teamNumber: 4099, data: "{}",
    });
    await as.mutation(api.forms.submitForm, {
      templateId, eventKey: "2025chcmp", matchNumber: 5,
      compLevel: "elim", teamNumber: 4099, data: "{}",
    });

    const rows = await t.run(async (ctx) =>
      ctx.db.query("formSubmissions").collect(),
    );
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.compLevel).sort()).toEqual(["elim", "qm"]);
  });

  test("offlineId makes a replayed submission idempotent", async () => {
    const t = convexTest(schema, modules);
    const userId = await t.run(async (ctx) => ctx.db.insert("users", { name: "S", email: "s@team4099.com" }));
    const as = t.withIdentity({ subject: userId, issuer: "test" });
    const templateId = await t.run(async (ctx) =>
      ctx.db.insert("formTemplates", { name: "T", fields: [], isActive: true }),
    );

    const args = {
      templateId, eventKey: "2025chcmp", matchNumber: 3,
      compLevel: "qm" as const, teamNumber: 4099, data: "{}",
      offlineId: "fixed-uuid",
    };
    const a = await as.mutation(api.forms.submitForm, args);
    const b = await as.mutation(api.forms.submitForm, args);

    expect(a).toBe(b);
    expect(await t.run(async (ctx) =>
      (await ctx.db.query("formSubmissions").collect()).length,
    )).toBe(1);
  });

  test("rejects a team that is not on the event roster", async () => {
    const t = convexTest(schema, modules);
    const userId = await t.run(async (ctx) => ctx.db.insert("users", { name: "S", email: "s@team4099.com" }));
    const as = t.withIdentity({ subject: userId, issuer: "test" });
    const templateId = await t.run(async (ctx) => {
      await ctx.db.insert("eventTeamRosters", {
        eventKey: "2025chcmp", teamNumbers: [4099, 254], updatedAt: Date.now(),
      });
      return ctx.db.insert("formTemplates", { name: "T", fields: [], isActive: true });
    });

    await expect(
      as.mutation(api.forms.submitForm, {
        templateId, eventKey: "2025chcmp", matchNumber: 1,
        teamNumber: 9999, data: "{}",
      }),
    ).rejects.toThrow(/not registered at this event/i);
  });

  test("an empty roster row means unknown, not empty — submission goes through", async () => {
    const t = convexTest(schema, modules);
    const userId = await t.run(async (ctx) => ctx.db.insert("users", { name: "S", email: "s@team4099.com" }));
    const as = t.withIdentity({ subject: userId, issuer: "test" });
    const templateId = await t.run(async (ctx) => {
      await ctx.db.insert("eventTeamRosters", {
        eventKey: "2025chcmp", teamNumbers: [], updatedAt: Date.now(),
      });
      return ctx.db.insert("formTemplates", { name: "T", fields: [], isActive: true });
    });

    await as.mutation(api.forms.submitForm, {
      templateId, eventKey: "2025chcmp", matchNumber: 1,
      teamNumber: 9999, data: "{}",
    });

    expect(await t.run(async (ctx) =>
      (await ctx.db.query("formSubmissions").collect()).length,
    )).toBe(1);
  });
});

describe("updateTemplate description", () => {
  async function setup() {
    const t = convexTest(schema, modules);
    const id = await t.run((ctx) =>
      ctx.db.insert("formTemplates", {
        name: "Pit", description: "old notes", fields: [], isActive: false,
      }),
    );
    return { t, id, as: t.withIdentity(admin) };
  }
  const desc = async ({ t, id }: Awaited<ReturnType<typeof setup>>) =>
    (await t.run((ctx) => ctx.db.get(id)))?.description;

  test("an emptied description is removed, not silently kept", async () => {
    const s = await setup();
    await s.as.mutation(api.forms.updateTemplate, { id: s.id, description: "  " });
    expect(await desc(s)).toBeUndefined();
  });

  test("edits are trimmed; omitting it leaves it alone", async () => {
    const s = await setup();
    await s.as.mutation(api.forms.updateTemplate, { id: s.id, name: "Pit 2" });
    expect(await desc(s)).toBe("old notes");
    await s.as.mutation(api.forms.updateTemplate, { id: s.id, description: " new " });
    expect(await desc(s)).toBe("new");
  });
});

describe("several forms per type, one active", () => {
  async function setup() {
    const t = convexTest(schema, modules);
    const as = t.withIdentity(admin);
    const create = (name: string, formType: "default" | "pit", isActive = false) =>
      as.mutation(api.forms.createTemplate, { name, formType, fields: [], isActive });
    /** Names of the active forms, sorted. */
    const active = async () =>
      (await as.query(api.forms.listActiveTemplates, {})).map((f) => f.name).sort();
    return { t, as, create, active };
  }

  test("activating a form deactivates the old one of its type, and only that", async () => {
    const { t, as, create, active } = await setup();
    const match25 = await create("Match 2025", "default", true);
    await create("Pit 2025", "pit", true);
    const match26 = await create("Match 2026", "default");

    const result = await as.mutation(api.forms.activateTemplate, { id: match26 });

    expect(result.deactivated).toEqual(["Match 2025"]);
    expect(await active()).toEqual(["Match 2026", "Pit 2025"]);
    // Deactivated, not deleted.
    expect(await t.run((ctx) => ctx.db.get(match25))).toMatchObject({ name: "Match 2025", isActive: false });
  });

  test("a form created active replaces the active one", async () => {
    const { create, active } = await setup();
    await create("Match 2025", "default", true);
    await create("Match 2026", "default", true);
    expect(await active()).toEqual(["Match 2026"]);
  });

  test("an active form moved to a type that already has one goes inactive", async () => {
    const { as, create, active } = await setup();
    await create("Match", "default", true);
    const pit = await create("Pit", "pit", true);

    expect(await as.mutation(api.forms.updateTemplate, { id: pit, formType: "default" })).toEqual({ isActive: false });
    expect(await active()).toEqual(["Match"]);
  });

  test("an active form moved to a free type stays active", async () => {
    const { as, create, active } = await setup();
    const match = await create("Match", "default", true);
    await as.mutation(api.forms.updateTemplate, { id: match, formType: "pit" });
    expect(await active()).toEqual(["Match"]);
  });

  test("the active forms carry over when a new event is set", async () => {
    const { as, create, active } = await setup();
    await as.mutation(api.events.setCurrentEvent, { eventKey: "2025chcmp", eventName: "Champs" });
    await create("Match 2025", "default", true);
    await create("Match draft", "default");
    await create("Pit 2025", "pit", true);

    await as.mutation(api.events.setCurrentEvent, { eventKey: "2026vaale", eventName: "Alexandria" });

    expect(await active()).toEqual(["Match 2025", "Pit 2025"]);
    const atNewEvent = await as.query(api.forms.listEventTemplates, { eventKey: "2026vaale" });
    expect(atNewEvent.filter((f) => f.isActive).map((f) => f.name).sort()).toEqual(["Match 2025", "Pit 2025"]);
  });

  test("reorderTemplates saves the sidebar order and is admin-only", async () => {
    const { t, as, create } = await setup();
    const a = await create("A", "default");
    const b = await create("B", "pit");
    const c = await create("C", "default");

    await as.mutation(api.forms.reorderTemplates, { ids: [c, a, b] });

    const order = (await as.query(api.forms.listTemplates, {}))
      .sort((x, y) => x.sortOrder! - y.sortOrder!)
      .map((f) => f.name);
    expect(order).toEqual(["C", "A", "B"]);
    await expect(
      t.withIdentity({ subject: "scout|1", issuer: "test", email: "scout@team4099.com" })
        .mutation(api.forms.reorderTemplates, { ids: [a, b, c] }),
    ).rejects.toThrow(/Admin access required/i);
  });
});

describe("syncEventTeamRoster", () => {
  const ROSTER_EVENT = "2026vaale";

  // Every scout's device syncs the roster in the background, and the event
  // pack re-runs on any write here, so an unchanged list must not be written.
  async function rosterSetup() {
    const t = convexTest(schema, modules);
    const scoutId = await t.run((ctx) =>
      ctx.db.insert("users", { name: "Scout", email: "scout@team4099.com" }),
    );
    const scout = t.withIdentity({ subject: scoutId, issuer: "test" });
    const row = () =>
      t.run((ctx) =>
        ctx.db.query("eventTeamRosters")
          .withIndex("by_event", (q) => q.eq("eventKey", ROSTER_EVENT))
          .first(),
      );
    const sync = (teamNumbers: number[]) =>
      scout.mutation(api.forms.syncEventTeamRoster, { eventKey: ROSTER_EVENT, teamNumbers });
    return { t, row, sync };
  }

  test("the first sync stores the teams sorted", async () => {
    const { row, sync } = await rosterSetup();
    await sync([4099, 254, 118]);
    expect((await row())!.teamNumbers).toEqual([118, 254, 4099]);
  });

  test("the same teams in another order leave the row untouched", async () => {
    const { row, sync } = await rosterSetup();
    await sync([4099, 254, 118]);
    const first = await row();
    await sync([118, 4099, 254]);
    const again = await row();
    expect(again!._id).toBe(first!._id);
    expect(again!.updatedAt).toBe(first!.updatedAt);
  });

  test("a legacy unsorted row with the same teams is not rewritten", async () => {
    const { t, row, sync } = await rosterSetup();
    await t.run((ctx) =>
      ctx.db.insert("eventTeamRosters", {
        eventKey: ROSTER_EVENT, teamNumbers: [4099, 254], updatedAt: 1,
      }),
    );
    await sync([254, 4099]);
    expect((await row())!.updatedAt).toBe(1);
  });

  test("a changed list updates the row", async () => {
    const { t, row, sync } = await rosterSetup();
    await t.run((ctx) =>
      ctx.db.insert("eventTeamRosters", {
        eventKey: ROSTER_EVENT, teamNumbers: [118, 254, 4099], updatedAt: 1,
      }),
    );
    await sync([4099, 254, 118, 971]);
    const after = await row();
    expect(after!.updatedAt).toBeGreaterThan(1);
    expect(after!.teamNumbers).toEqual([118, 254, 971, 4099]);
  });
});

describe("photo storage", () => {
  const EVENT = "2026vaale";

  async function setup() {
    const t = convexTest(schema, modules);
    const scoutId = await t.run((ctx) => ctx.db.insert("users", { name: "S", email: "s@team4099.com" }));
    const templateId = await t.run((ctx) =>
      ctx.db.insert("formTemplates", { name: "T", fields: [], isActive: true }),
    );
    const scout = t.withIdentity({ subject: scoutId, issuer: "test" });

    // convex-test's storage.store keeps no content type. Convex records the
    // upload's Content-Type on the file, so the fake's file row gets it here.
    const store = (bytes: number, type = "image/jpeg") =>
      t.run(async (ctx) => {
        const id = await ctx.storage.store(new Blob([new Uint8Array(bytes)], { type }));
        const db = ctx.db as unknown as {
          patch(table: "_storage", id: Id<"_storage">, value: { contentType: string }): Promise<void>;
        };
        await db.patch("_storage", id, { contentType: type });
        return id;
      });
    const submit = (data: string, offlineId?: string) =>
      scout.mutation(api.forms.submitForm, {
        templateId, eventKey: EVENT, matchNumber: 1, teamNumber: 4099, data,
        ...(offlineId ? { offlineId } : {}),
      });
    const onlyRow = () => t.run(async (ctx) => (await ctx.db.query("formSubmissions").collect())[0] ?? null);
    const fileExists = (id: Id<"_storage">) =>
      t.run(async (ctx) => (await ctx.storage.get(id)) !== null);
    return { t, scout, store, submit, onlyRow, fileExists };
  }

  test("generatePhotoUploadUrl needs a signed-in scout", async () => {
    const { t, scout } = await setup();
    await expect(t.mutation(api.forms.generatePhotoUploadUrl, {})).rejects.toThrow(/signed in/i);
    expect(await scout.mutation(api.forms.generatePhotoUploadUrl, {})).toMatch(/^https:\/\//);
  });

  test("a photo ref to an uploaded image is kept", async () => {
    const { store, submit, onlyRow } = await setup();
    const photo = await store(3);
    const data = JSON.stringify({ photo: `fsphoto:${photo}`, notes: "ok" });
    await submit(data);
    expect((await onlyRow())!.data).toBe(data);
  });

  test("a photo that is not an image, or is too large, is blanked and its file deleted", async () => {
    const { store, submit, onlyRow, fileExists } = await setup();
    const notImage = await store(3, "text/plain");
    const tooBig = await store(1_000_001);
    await submit(JSON.stringify({ a: `fsphoto:${notImage}`, b: `fsphoto:${tooBig}`, notes: "kept" }));
    expect(JSON.parse((await onlyRow())!.data)).toEqual({ a: "", b: "", notes: "kept" });
    expect(await fileExists(notImage)).toBe(false);
    expect(await fileExists(tooBig)).toBe(false);
  });

  test("a photo whose file is already gone is blanked and the report still saves", async () => {
    const { t, store, submit, onlyRow } = await setup();
    const gone = await store(3);
    await t.run((ctx) => ctx.storage.delete(gone));
    await submit(JSON.stringify({ photo: `fsphoto:${gone}` }));
    expect(JSON.parse((await onlyRow())!.data)).toEqual({ photo: "" });
  });

  test("deleting your own submission deletes its photo", async () => {
    const { scout, store, submit, fileExists } = await setup();
    const photo = await store(3);
    await submit(JSON.stringify({ photo: `fsphoto:${photo}` }), "offline-1");
    expect(await scout.mutation(api.forms.deleteMySubmission, { offlineId: "offline-1" })).toBe(true);
    expect(await fileExists(photo)).toBe(false);
  });

  test("an admin deleting a submission deletes its photo", async () => {
    const { t, store, submit, onlyRow, fileExists } = await setup();
    const photo = await store(3);
    await submit(JSON.stringify({ photo: `fsphoto:${photo}` }));
    await t.withIdentity(admin).mutation(api.forms.deleteSubmission, { id: (await onlyRow())!._id });
    expect(await fileExists(photo)).toBe(false);
  });

  test("bulk-deleting submissions deletes their photos", async () => {
    const { t, store, submit, fileExists } = await setup();
    const a = await store(3);
    const b = await store(3);
    await submit(JSON.stringify({ photo: `fsphoto:${a}` }));
    await submit(JSON.stringify({ photo: `fsphoto:${b}` }));
    expect(await t.withIdentity(admin).mutation(api.forms.deleteSubmissions, { eventKey: EVENT })).toBe(2);
    expect(await fileExists(a)).toBe(false);
    expect(await fileExists(b)).toBe(false);
  });

  test("an inline data: photo is stored exactly as sent", async () => {
    const { submit, onlyRow } = await setup();
    const data = JSON.stringify({ photo: "data:image/jpeg;base64,/9j/4AAQSkZJRg==" });
    await submit(data);
    expect((await onlyRow())!.data).toBe(data);
  });

  test("a text answer that looks like a photo ref is left alone", async () => {
    const { submit, onlyRow } = await setup();
    const data = JSON.stringify({ note: "fsphoto:not-an-id", empty: "fsphoto:" });
    await submit(data);
    expect((await onlyRow())!.data).toBe(data);
  });

  test("data that is not JSON is stored as sent", async () => {
    const { submit, onlyRow } = await setup();
    await submit("not json");
    expect((await onlyRow())!.data).toBe("not json");
  });

  test("only jpeg, png and webp photos are kept; svg is blanked", async () => {
    const { store, submit, onlyRow, fileExists } = await setup();
    const svg = await store(3, "image/svg+xml");
    const png = await store(3, "image/png");
    const webp = await store(3, "image/webp");
    await submit(JSON.stringify({ svg: `fsphoto:${svg}`, png: `fsphoto:${png}`, webp: `fsphoto:${webp}` }));
    expect(JSON.parse((await onlyRow())!.data)).toEqual({
      svg: "", png: `fsphoto:${png}`, webp: `fsphoto:${webp}`,
    });
    expect(await fileExists(svg)).toBe(false);
  });

  test("a replayed submission with the same offlineId leaves storage alone", async () => {
    const { store, submit, onlyRow, fileExists } = await setup();
    const good = await store(3);
    const bad = await store(3, "text/plain");
    const first = await submit(JSON.stringify({ photo: `fsphoto:${good}` }), "replay-1");
    const replay = await submit(JSON.stringify({ photo: `fsphoto:${bad}` }), "replay-1");
    expect(replay).toBe(first);
    expect(await fileExists(bad)).toBe(true);
    expect(JSON.parse((await onlyRow())!.data)).toEqual({ photo: `fsphoto:${good}` });
  });

  test("a row whose photo file is already gone still deletes", async () => {
    const { t, scout, store, submit, onlyRow } = await setup();
    const mine = await store(3);
    await submit(JSON.stringify({ photo: `fsphoto:${mine}` }), "offline-2");
    await t.run((ctx) => ctx.storage.delete(mine));
    expect(await scout.mutation(api.forms.deleteMySubmission, { offlineId: "offline-2" })).toBe(true);
    expect(await onlyRow()).toBeNull();

    const theirs = await store(3);
    await submit(JSON.stringify({ photo: `fsphoto:${theirs}` }));
    await t.run((ctx) => ctx.storage.delete(theirs));
    await t.withIdentity(admin).mutation(api.forms.deleteSubmission, { id: (await onlyRow())!._id });
    expect(await onlyRow()).toBeNull();
  });

  test("photoUrl gives a signed-in scout a URL, and null for a missing file or a signed-out caller", async () => {
    const { t, scout, store } = await setup();
    const photo = await store(3);
    const gone = await store(3);
    await t.run((ctx) => ctx.storage.delete(gone));
    expect(await scout.query(api.forms.photoUrl, { storageId: photo })).toMatch(/^https:\/\//);
    expect(await scout.query(api.forms.photoUrl, { storageId: gone })).toBeNull();
    expect(await t.query(api.forms.photoUrl, { storageId: photo })).toBeNull();
    // A malformed ref answers null instead of throwing during render.
    expect(await scout.query(api.forms.photoUrl, { storageId: "not-an-id" })).toBeNull();
  });
});

describe("submissionsSince", () => {
  const EVENT = "2026vaale";
  const OTHER = "2025chcmp";

  async function scoutAndTemplate(t: ReturnType<typeof convexTest>) {
    return t.run(async (ctx) => ({
      scoutId: await ctx.db.insert("users", { name: "Scout", email: "scout@team4099.com" }),
      templateId: await ctx.db.insert("formTemplates", { name: "Match", fields: [], isActive: true }),
    }));
  }

  test("returns only this event's rows newer than since, oldest first, with full rows", async () => {
    const t = convexTest(schema, modules);
    const { scoutId, templateId } = await scoutAndTemplate(t);
    await t.run(async (ctx) => {
      const rows = [
        { syncedAt: 30, eventKey: EVENT },
        { syncedAt: 10, eventKey: EVENT },
        { syncedAt: 20, eventKey: EVENT },
        { syncedAt: 40, eventKey: EVENT },
        { syncedAt: 25, eventKey: OTHER },
      ];
      for (const { syncedAt, eventKey } of rows) {
        await ctx.db.insert("formSubmissions", {
          templateId, eventKey, matchNumber: syncedAt, teamNumber: 4099,
          data: JSON.stringify({ n: syncedAt }), syncedAt,
        });
      }
    });
    const scout = t.withIdentity({ subject: scoutId, issuer: "test" });
    const since = async (cursor: number) =>
      (await scout.query(api.forms.submissionsSince, { eventKey: EVENT, since: cursor }))!;

    const page = await since(15);
    expect(page.rows.map((r) => r.syncedAt)).toEqual([20, 30, 40]);
    expect(page.rows[0].data).toBe('{"n":20}');
    expect(page.more).toBe(false);
    expect(page.deletedIds).toEqual([]);
    expect((await since(40)).rows).toEqual([]);
  });

  test(`pages ${SUBMISSIONS_PAGE} rows at a time, and more is false on the last page`, async () => {
    const t = convexTest(schema, modules);
    const { scoutId, templateId } = await scoutAndTemplate(t);
    await t.run(async (ctx) => {
      for (let i = 1; i <= SUBMISSIONS_PAGE + 1; i++) {
        await ctx.db.insert("formSubmissions", {
          templateId, eventKey: EVENT, matchNumber: i, teamNumber: 4099,
          data: "{}", syncedAt: i,
        });
      }
    });
    const scout = t.withIdentity({ subject: scoutId, issuer: "test" });

    const first = (await scout.query(api.forms.submissionsSince, { eventKey: EVENT, since: 0 }))!;
    expect(first.rows).toHaveLength(SUBMISSIONS_PAGE);
    expect(first.more).toBe(true);

    const cursor = first.rows[first.rows.length - 1].syncedAt;
    const second = (await scout.query(api.forms.submissionsSince, { eventKey: EVENT, since: cursor }))!;
    expect(second.rows.map((r) => r.syncedAt)).toEqual([SUBMISSIONS_PAGE + 1]);
    expect(second.more).toBe(false);
  });

  // Each delete path must report its ids to a client whose cursor is behind the
  // delete, and stop reporting them to one that has caught up past it.
  async function eventSetup() {
    const t = convexTest(schema, modules);
    const { scoutId, templateId } = await scoutAndTemplate(t);
    const insertRow = (matchNumber: number, extra: { scoutId?: Id<"users">; offlineId?: string } = {}) =>
      t.run((ctx) => ctx.db.insert("formSubmissions", {
        templateId, eventKey: EVENT, matchNumber, teamNumber: 4099,
        data: "{}", syncedAt: matchNumber, ...extra,
      }));
    return {
      t,
      scoutId,
      insertRow,
      scout: t.withIdentity({ subject: scoutId, issuer: "test" }),
      admin: t.withIdentity(admin),
    };
  }

  test("deleteSubmission (admin) is reported as deleted", async () => {
    const { admin, scout, insertRow } = await eventSetup();
    const id = await insertRow(1);
    await admin.mutation(api.forms.deleteSubmission, { id });

    const behind = (await scout.query(api.forms.submissionsSince, { eventKey: EVENT, since: 0 }))!;
    expect(behind.deletedIds).toEqual([id]);
    expect(behind.rows).toEqual([]);
    const caughtUp = Date.now();
    expect((await scout.query(api.forms.submissionsSince, { eventKey: EVENT, since: caughtUp }))!.deletedIds)
      .toEqual([]);
  });

  test("deleteMySubmission (a scout's own form) is reported as deleted", async () => {
    const { scout, scoutId, insertRow } = await eventSetup();
    const id = await insertRow(1, { scoutId, offlineId: "mine" });
    expect(await scout.mutation(api.forms.deleteMySubmission, { offlineId: "mine" })).toBe(true);

    expect((await scout.query(api.forms.submissionsSince, { eventKey: EVENT, since: 0 }))!.deletedIds)
      .toEqual([id]);
    expect((await scout.query(api.forms.submissionsSince, { eventKey: EVENT, since: Date.now() }))!.deletedIds)
      .toEqual([]);
  });

  test("deleteSubmissions reports every row it removes, per scout or event-wide", async () => {
    const { admin, scout, scoutId, insertRow } = await eventSetup();
    const mine1 = await insertRow(1, { scoutId });
    const mine2 = await insertRow(2, { scoutId });
    const unassigned = await insertRow(3);

    expect(await admin.mutation(api.forms.deleteSubmissions, { eventKey: EVENT, scoutId })).toBe(2);
    const afterScout = (await scout.query(api.forms.submissionsSince, { eventKey: EVENT, since: 0 }))!;
    expect([...afterScout.deletedIds].sort()).toEqual([mine1, mine2].sort());

    expect(await admin.mutation(api.forms.deleteSubmissions, { eventKey: EVENT })).toBe(1);
    const afterAll = (await scout.query(api.forms.submissionsSince, { eventKey: EVENT, since: 0 }))!;
    expect([...afterAll.deletedIds].sort()).toEqual([mine1, mine2, unassigned].sort());
  });

  test("purgeLegacyChecklists logs the submissions it deletes", async () => {
    const t = convexTest(schema, modules);
    const id = await t.run(async (ctx) => {
      const templateId = await ctx.db.insert("formTemplates", {
        name: "Old checklist", formType: "checklist", fields: [], isActive: true,
      });
      return ctx.db.insert("formSubmissions", {
        templateId, eventKey: EVENT, matchNumber: 1, teamNumber: 4099, data: "{}", syncedAt: 1,
      });
    });

    await t.mutation(internal.forms.purgeLegacyChecklists, {});

    const logged = await t.run((ctx) => ctx.db.query("submissionDeletions").collect());
    expect(logged.map((d) => ({ eventKey: d.eventKey, submissionId: d.submissionId }))).toEqual([
      { eventKey: EVENT, submissionId: id },
    ]);
  });

  test("a guest not on the event roster gets null until they are added", async () => {
    const t = convexTest(schema, modules);
    const guestId = await t.run(async (ctx) => {
      await ctx.db.insert("guestAccess", { email: "guest@example.org", status: "approved", requestedAt: 1 });
      return ctx.db.insert("users", { name: "Guest", email: "guest@example.org" });
    });
    const guest = t.withIdentity({ subject: guestId, issuer: "test" });

    expect(await guest.query(api.forms.submissionsSince, { eventKey: EVENT, since: 0 })).toBeNull();

    await t.run((ctx) => ctx.db.insert("eventRoster", {
      eventKey: EVENT, userId: guestId, addedAt: 1, addedBy: guestId,
    }));
    expect(await guest.query(api.forms.submissionsSince, { eventKey: EVENT, since: 0 }))
      .toEqual({ rows: [], more: false, deletedIds: [] });
  });
});
