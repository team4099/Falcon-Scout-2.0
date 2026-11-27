// Hook that watches both offline queues and syncs to Convex when online.
// Also tracks lastSyncedAt so the UI can show how fresh the data is.

import { useEffect, useState, useCallback } from "react";
import { useMutation } from "convex/react";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import {
  getOfflineQueue,
  dequeueOfflineSubmission,
  updateOfflineSubmissionData,
  getKanbanQueue,
  dequeueKanbanOp,
  getPitDutyQueue,
  dequeuePitDutyOp,
  getDeleteQueue,
  dequeueSubmissionDelete,
  getTotalPendingOps,
} from "@/lib/offlineQueue";
import { getLastSync } from "@/lib/convexCache";
import { uploadInlinePhotos } from "@/lib/photos";

const LAST_SYNCED_LS = "falconscout_last_synced";

function readLastSynced(): number | null {
  const raw = localStorage.getItem(LAST_SYNCED_LS);
  const explicit = raw ? Number(raw) : null;
  // Also consider the last time any external API (TBA/Statbotics) returned fresh data
  const apiRaw = localStorage.getItem("falconscout_last_api_sync");
  const api = apiRaw ? Number(apiRaw) : null;
  const candidates = [explicit, api, getLastSync()].filter((v): v is number => v !== null);
  return candidates.length ? Math.max(...candidates) : null;
}

function writeLastSynced(ts: number): void {
  localStorage.setItem(LAST_SYNCED_LS, String(ts));
}

// One drain at a time across every mounted instance (App and ScoutMatchPage
// both use this hook). Per-instance locks let two drains upload the same
// queued photo twice, orphaning one file.
let draining = false;

export function useOfflineSync() {
  const [totalPending, setTotalPending]   = useState<number>(getTotalPendingOps);
  const [lastSyncedAt, setLastSyncedAt]   = useState<number | null>(readLastSynced);
  const [isOnline, setIsOnline]           = useState<boolean>(navigator.onLine);

  const submitForm      = useMutation(api.forms.submitForm);
  const generateUploadUrl = useMutation(api.forms.generatePhotoUploadUrl);
  const deleteMySubmission = useMutation(api.forms.deleteMySubmission);
  const moveCard    = useMutation(api.kanban.moveCard);
  const updateCard  = useMutation(api.kanban.updateCard);
  const removeCard  = useMutation(api.kanban.removeCard);
  const reportPitDuty   = useMutation(api.schedules.reportPitDuty);
  const unreportPitDuty = useMutation(api.schedules.unreportPitDuty);

  const refreshCounts = useCallback(() => {
    setTotalPending(getTotalPendingOps());
  }, []);

  const syncPending = useCallback(async () => {
    if (!navigator.onLine || draining) return;
    draining = true;
    let anySynced = false;

    // ── Drain form submissions ───────────────────────────────────────────
    for (const sub of getOfflineQueue()) {
      try {
        // Photos upload before the submission that references them. The queue
        // entry is rewritten first, so a retry after a failed submit reuses the
        // uploaded photos instead of uploading them again and orphaning the first set.
        let data: string;
        try {
          data = await uploadInlinePhotos(sub.data, generateUploadUrl);
        } catch {
          continue; // keep it queued, but don't let one photo hold up the rest
        }
        if (data !== sub.data) await updateOfflineSubmissionData(sub.id, data);
        await submitForm({
          templateId: sub.templateId as Id<"formTemplates">,
          eventKey:    sub.eventKey,
          matchNumber: sub.matchNumber,
          compLevel:   sub.compLevel,
          teamNumber:  sub.teamNumber,
          data,
          // sub.offlineId, NOT sub.id. They differ exactly when it matters: an
          // online submit that failed mid-flight is re-queued carrying the
          // offlineId the server may already have stored, under a fresh
          // internal id. Sending the internal id there missed the match and
          // inserted a duplicate row — and paid the scout twice.
          offlineId:   sub.offlineId,
        });
        dequeueOfflineSubmission(sub.id);
        anySynced = true;
      } catch (err: unknown) {
        // Permanent rejection (e.g. team not at event) — dequeue so we don't
        // keep retrying a submission that will never succeed.
        const msg = err instanceof Error ? err.message : "";
        if (msg.includes("not registered at this event")) {
          dequeueOfflineSubmission(sub.id);
          anySynced = true;
          continue;
        }
        break; // stop on first transient failure; retry next cycle
      }
    }

    // ── Drain own-form deletions (after submissions, so a form that only
    //    just went up is still removed) ─────────────────────────────────────
    for (const offlineId of getDeleteQueue()) {
      try {
        await deleteMySubmission({ offlineId });
        dequeueSubmissionDelete(offlineId);
        anySynced = true;
      } catch {
        break; // transient — retry next cycle
      }
    }

    // ── Drain Kanban ops ─────────────────────────────────────────────────
    for (const op of getKanbanQueue()) {
      try {
        if (op.type === "moveCard") {
          await moveCard({
            cardId:   op.cardId as Id<"kanbanCards">,
            columnId: op.columnId,
            position: op.position,
          });
        } else if (op.type === "updateCard") {
          await updateCard({
            cardId: op.cardId as Id<"kanbanCards">,
            notes:  op.notes,
          });
        } else if (op.type === "removeCard") {
          await removeCard({ cardId: op.cardId as Id<"kanbanCards"> });
        }
        dequeueKanbanOp(op.id);
        anySynced = true;
      } catch (err) {
        // A rejection that retrying can't fix (card deleted, or the shared
        // picklist is admin-only) would otherwise wedge the queue forever.
        if (err instanceof Error && /Admin access required|someone else's board|not found/i.test(err.message)) {
          dequeueKanbanOp(op.id);
          continue;
        }
        break;
      }
    }

    // ── Drain pit duty check-ins ─────────────────────────────────────────
    for (const op of getPitDutyQueue()) {
      try {
        if (op.reported) {
          await reportPitDuty({
            eventKey: op.eventKey,
            rotationId: op.rotationId as Id<"pitRotations">,
          });
        } else {
          await unreportPitDuty({ rotationId: op.rotationId as Id<"pitRotations"> });
        }
        dequeuePitDutyOp(op.id);
        anySynced = true;
      } catch (err: unknown) {
        // Permanent rejection — the rotation was deleted or the scout was taken
        // off it while they were offline. Drop it; retrying can never succeed.
        const msg = err instanceof Error ? err.message : "";
        if (msg.includes("not found") || msg.includes("not assigned")) {
          dequeuePitDutyOp(op.id);
          anySynced = true;
          continue;
        }
        break; // transient — retry next cycle
      }
    }

    if (anySynced) {
      const now = Date.now();
      writeLastSynced(now);
      setLastSyncedAt(now);
    }
    refreshCounts();
    draining = false;
  }, [submitForm, generateUploadUrl, deleteMySubmission, moveCard, updateCard, removeCard, reportPitDuty, unreportPitDuty, refreshCounts]);

  // Called by convexCache when live data arrives
  const markSynced = useCallback(() => {
    const now = Date.now();
    writeLastSynced(now);
    setLastSyncedAt(now);
  }, []);

  useEffect(() => {
    refreshCounts();
    syncPending();

    const handleOnline = () => {
      setIsOnline(true);
      syncPending();
    };
    const handleOffline = () => setIsOnline(false);

    window.addEventListener("online",  handleOnline);
    window.addEventListener("offline", handleOffline);

    // Refresh display every 5 s so "just now" resolves quickly
    const ticker = setInterval(() => {
      setLastSyncedAt(readLastSynced());
      refreshCounts();
      if (navigator.onLine) syncPending();
    }, 5_000);

    return () => {
      window.removeEventListener("online",  handleOnline);
      window.removeEventListener("offline", handleOffline);
      clearInterval(ticker);
    };
  }, [syncPending, refreshCounts]);

  // Expose queueLength alias for backwards compat with App.tsx
  const queueLength = totalPending;

  return { queueLength, totalPending, lastSyncedAt, isOnline, markSynced, refreshCounts, syncPending };
}
