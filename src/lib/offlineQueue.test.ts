/**
 * Offline queue routing and idempotency.
 *
 * Two audit findings live here:
 *  - useOfflineSync sent the queue's internal `id` as the server's idempotency
 *    key instead of `offlineId`. They diverge exactly when it matters — an
 *    online submit that failed mid-flight is re-queued under the offlineId the
 *    server may already hold — so the server saw a fresh key, inserted a
 *    duplicate row, and paid the scout twice.
 */
import { describe, expect, test, beforeEach } from "vitest";
import {
  enqueueOfflineSubmission,
  getOfflineQueue,
  getTotalPendingOps,
  updateOfflineSubmissionData,
} from "./offlineQueue";
import { __resetLocalStoreForTests } from "./localStore";

beforeEach(() => {
  localStorage.clear();
  __resetLocalStoreForTests();
});

describe("form submission queue", () => {
  test("preserves a caller-supplied offlineId as the server key", async () => {
    // The UUID an online submit already sent before it failed mid-flight.
    const sent = "11111111-2222-3333-4444-555555555555";
    const { offlineId, saved } = enqueueOfflineSubmission({
      templateId: "t", eventKey: "e", matchNumber: 1, teamNumber: 4099,
      data: "{}", offlineId: sent,
    });
    expect(offlineId).toBe(sent);
    await expect(saved).resolves.toBe(true);

    const [entry] = getOfflineQueue();
    // This is the field the sync loop must send.
    expect(entry.offlineId).toBe(sent);
    // The internal id is deliberately different — sending it was the bug.
    expect(entry.id).not.toBe(sent);
  });

  test("generates its own key when the caller has none", () => {
    const { offlineId } = enqueueOfflineSubmission({
      templateId: "t", eventKey: "e", matchNumber: 1, teamNumber: 4099, data: "{}",
    });
    const [entry] = getOfflineQueue();
    expect(offlineId).toBe(entry.id);
    expect(entry.offlineId).toBe(entry.id);
  });
});

describe("pending count", () => {
  test("counts queued form submissions", () => {
    enqueueOfflineSubmission({
      templateId: "t", eventKey: "e", matchNumber: 1, teamNumber: 4099, data: "{}",
    });
    expect(getTotalPendingOps()).toBe(1);
  });
});

describe("updateOfflineSubmissionData", () => {
  // Photos are uploaded before a queued submission is sent; the rewritten data
  // is kept so a retry reuses the uploaded photos.
  test("rewrites only the entry it is given", async () => {
    const inline = '{"robotPhoto":"data:image/jpeg;base64,AAAA"}';
    enqueueOfflineSubmission({
      templateId: "t", eventKey: "e", matchNumber: 1, teamNumber: 4099, data: inline,
    });
    enqueueOfflineSubmission({
      templateId: "t", eventKey: "e", matchNumber: 2, teamNumber: 4099, data: "{}",
    });
    const [first, second] = getOfflineQueue();

    await expect(updateOfflineSubmissionData(first.id, '{"robotPhoto":"fsphoto:abc"}')).resolves.toBe(true);

    const [updated, untouched] = getOfflineQueue();
    expect(updated.data).toBe('{"robotPhoto":"fsphoto:abc"}');
    expect(updated.offlineId).toBe(first.offlineId);
    expect(updated.matchNumber).toBe(1);
    expect(untouched).toEqual(second);
  });
});
