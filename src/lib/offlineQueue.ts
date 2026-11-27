// Offline queues for Convex mutations. Each queue is a JSON array kept in
// IndexedDB through localStore.ts. The reads below are synchronous.

import { readLocal, removeLocal, updateLocal } from "./localStore";

// ── Form submission queue ──────────────────────────────────────────────────────

export interface OfflineSubmission {
  id: string;        // internal queue ID
  offlineId: string; // idempotency key sent to server (same as id by default)
  timestamp: number;
  templateId: string;
  eventKey: string;
  matchNumber: number;
  compLevel?: "qm" | "elim";
  teamNumber: number;
  data: string;
}

const QUEUE_KEY = "falconscout_offline_queue";

export function getOfflineQueue(): OfflineSubmission[] {
  return readLocal<OfflineSubmission[]>(QUEUE_KEY, []);
}

/** Enqueue a form submission for later sync.
 *  Pass `offlineId` to reuse a UUID that was already sent to the server
 *  (e.g. when a live submit fails mid-flight). `saved` resolves false if the
 *  device could not persist the queue. */
export function enqueueOfflineSubmission(
  // offlineId must be omitted from the base type as well: intersecting a
  // required property with an optional one leaves it required.
  submission: Omit<OfflineSubmission, "id" | "timestamp" | "offlineId"> & { offlineId?: string }
): { offlineId: string; saved: Promise<boolean> } {
  const id = crypto.randomUUID();
  const entry: OfflineSubmission = {
    ...submission,
    id,
    offlineId: submission.offlineId ?? id, // reuse caller's key or generate one
    timestamp: Date.now(),
  };
  const saved = updateLocal<OfflineSubmission[]>(QUEUE_KEY, [], (queue) => [...queue, entry]);
  return { offlineId: entry.offlineId, saved };
}

export function dequeueOfflineSubmission(id: string): void {
  void updateLocal<OfflineSubmission[]>(QUEUE_KEY, [], (queue) => queue.filter((s) => s.id !== id));
}

/** Replace one queued submission's `data` (used once its photos are uploaded). Resolves false if the device could not save it. */
export function updateOfflineSubmissionData(id: string, data: string): Promise<boolean> {
  return updateLocal<OfflineSubmission[]>(QUEUE_KEY, [], (queue) =>
    queue.map((s) => (s.id === id ? { ...s, data } : s)));
}

export function clearOfflineQueue(): void {
  void removeLocal(QUEUE_KEY);
}

// ── Kanban mutation queue ──────────────────────────────────────────────────────

export type KanbanOp =
  | { id: string; ts: number; type: "moveCard";   cardId: string; columnId: string; position: number }
  | { id: string; ts: number; type: "updateCard"; cardId: string; notes: string }
  | { id: string; ts: number; type: "removeCard"; cardId: string };

type KanbanOpInput =
  | { type: "moveCard";   cardId: string; columnId: string; position: number }
  | { type: "updateCard"; cardId: string; notes: string }
  | { type: "removeCard"; cardId: string };

const KANBAN_QUEUE_KEY = "falconscout_kanban_queue";

export function getKanbanQueue(): KanbanOp[] {
  return readLocal<KanbanOp[]>(KANBAN_QUEUE_KEY, []);
}

export function enqueueKanbanOp(op: KanbanOpInput): string {
  const entry = { ...op, id: crypto.randomUUID(), ts: Date.now() } as KanbanOp;
  void updateLocal<KanbanOp[]>(KANBAN_QUEUE_KEY, [], (queue) => [...queue, entry]);
  return entry.id;
}

export function dequeueKanbanOp(id: string): void {
  void updateLocal<KanbanOp[]>(KANBAN_QUEUE_KEY, [], (queue) => queue.filter((op) => op.id !== id));
}

export function clearKanbanQueue(): void {
  void removeLocal(KANBAN_QUEUE_KEY);
}

// ── Pit duty check-in queue ───────────────────────────────────────────────────
//
// Unlike the other queues this one holds *desired state*, not an op log: at
// most one entry per rotation, latest tap wins. A scout who reports and then
// immediately un-reports while offline should send one final state when the
// uplink returns, not two contradictory writes.

export interface PitDutyOp {
  id: string;
  ts: number;
  eventKey: string;
  rotationId: string;
  /** true = report for duty, false = undo a check-in. */
  reported: boolean;
}

const PIT_DUTY_QUEUE_KEY = "falconscout_pit_duty_queue";

export function getPitDutyQueue(): PitDutyOp[] {
  return readLocal<PitDutyOp[]>(PIT_DUTY_QUEUE_KEY, []);
}

/** Queue a check-in state for a rotation, replacing any pending entry for it. */
export function enqueuePitDutyOp(op: { eventKey: string; rotationId: string; reported: boolean }): string {
  const entry: PitDutyOp = { ...op, id: crypto.randomUUID(), ts: Date.now() };
  void updateLocal<PitDutyOp[]>(PIT_DUTY_QUEUE_KEY, [], (queue) => [
    ...queue.filter((q) => q.rotationId !== op.rotationId),
    entry,
  ]);
  return entry.id;
}

export function dequeuePitDutyOp(id: string): void {
  void updateLocal<PitDutyOp[]>(PIT_DUTY_QUEUE_KEY, [], (queue) => queue.filter((op) => op.id !== id));
}

export function clearPitDutyQueue(): void {
  void removeLocal(PIT_DUTY_QUEUE_KEY);
}

// ── Own-submission delete queue ───────────────────────────────────────────────
//
// offlineIds of forms the scout deleted from My QR Codes that the server has
// not confirmed yet. Deleting also drops the form from the submission queue,
// so one that never synced simply never goes up.

const DELETE_QUEUE_KEY = "falconscout_delete_queue";

export function getDeleteQueue(): string[] {
  return readLocal<string[]>(DELETE_QUEUE_KEY, []);
}

export function enqueueSubmissionDelete(offlineId: string): void {
  void updateLocal<OfflineSubmission[]>(QUEUE_KEY, [], (queue) => queue.filter((s) => s.offlineId !== offlineId));
  void updateLocal<string[]>(DELETE_QUEUE_KEY, [], (queue) => (queue.includes(offlineId) ? queue : [...queue, offlineId]));
}

export function dequeueSubmissionDelete(offlineId: string): void {
  void updateLocal<string[]>(DELETE_QUEUE_KEY, [], (queue) => queue.filter((id) => id !== offlineId));
}

export function getTotalPendingOps(): number {
  return getOfflineQueue().length
    + getKanbanQueue().length + getPitDutyQueue().length + getDeleteQueue().length;
}
