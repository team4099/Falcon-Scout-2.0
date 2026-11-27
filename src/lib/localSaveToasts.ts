/**
 * Tells the scout when local storage fails or runs degraded. localStore.ts
 * stays free of UI; this module is the one place that turns its events into
 * toasts.
 */

import { toast } from "sonner";
import { subscribeLocalSaveFailures, type LocalBackend, type LocalKey } from "./localStore";

export const LOCAL_SAVE_FAILED_TOAST_ID = "local-save-failed";
export const LOCAL_QR_BACKUP_FAILED_TOAST_ID = "local-qr-backup-failed";
export const LOCAL_SCAN_FAILED_TOAST_ID = "local-scan-failed";
export const LOCAL_SCANNED_FAILED_TOAST_ID = "local-scanned-failed";
export const LOCAL_STORE_DEGRADED_TOAST_ID = "local-store-degraded";

export interface LocalSaveNotice {
  id: string;
  level: "error" | "warning";
  title: string;
  description: string;
  /** Milliseconds, or Infinity for a toast that stays until it is dismissed. */
  duration: number;
  closeButton?: boolean;
}

/**
 * The toast for a failed save of `key`. Each kind of loss has its own id, so a
 * later, different failure never overwrites the one before it.
 *
 * - My QR Codes copy: the submission is untouched if it reached the server or
 *   is queued, so this one is milder.
 * - Partial scan: a partly scanned multi-code QR is never sent, so the copy
 *   must not promise that it will send.
 * - Scanned teammate data: it is listed under "Scanned from teammates" on My
 *   QR Codes, not in the My QR Codes copies, and it uploads when online.
 * - Everything else (the queues): the full warning.
 */
export function localSaveNotice(key: LocalKey): LocalSaveNotice {
  if (key === "falconscout_my_submissions") {
    return {
      id: LOCAL_QR_BACKUP_FAILED_TOAST_ID,
      level: "warning",
      title: "Couldn't save the QR backup on this phone",
      description:
        "The submission is not affected if it reached the server or is queued to send. Only its My QR Codes copy is missing.",
      duration: 12_000,
    };
  }
  if (key === "falconscout_chunk_buffers") {
    return {
      id: LOCAL_SCAN_FAILED_TOAST_ID,
      level: "error",
      title: "Couldn't save a partial scan on this phone",
      description:
        "Keep the app open and keep scanning. A scan the app closes before it finishes may need scanning again.",
      duration: Infinity,
      closeButton: true,
    };
  }
  if (key === "falconscout_scanned_submissions") {
    return {
      id: LOCAL_SCANNED_FAILED_TOAST_ID,
      level: "error",
      title: "Couldn't save scanned data on this phone",
      description:
        "Storage is full or blocked. Keep the app open. Scanned data stays listed under Scanned from teammates on My QR Codes, and it uploads when you're online.",
      duration: Infinity,
      closeButton: true,
    };
  }
  return {
    id: LOCAL_SAVE_FAILED_TOAST_ID,
    level: "error",
    title: "Couldn't save on this phone",
    description:
      "Storage is full or blocked. Keep the app open — your data is still held in memory and will send when you're online, or show it from My QR Codes.",
    duration: Infinity,
    closeButton: true,
  };
}

/** What watchLocalStore needs from outside. Injected so the logic can be tested without sonner or IndexedDB. */
export interface LocalToastDeps {
  subscribe: typeof subscribeLocalSaveFailures;
  toast: Pick<typeof toast, "error" | "warning">;
}

const defaultDeps: LocalToastDeps = { subscribe: subscribeLocalSaveFailures, toast };

/**
 * Shows a one-time warning when IndexedDB is unavailable, and subscribes to
 * save failures. Each failure shows the toast for its key (see
 * localSaveNotice). Repeat failures of one kind reuse one toast id, so sonner
 * shows one toast however many of them fail. Returns the unsubscribe function.
 *
 * Call it after the Toaster has mounted: sonner delivers a toast only to
 * Toaster instances that already exist, so an earlier call is lost.
 */
export function watchLocalStore(backend: LocalBackend, deps: LocalToastDeps = defaultDeps): () => void {
  if (backend === "localStorage") {
    deps.toast.warning("Offline storage is limited on this browser", {
      id: LOCAL_STORE_DEGRADED_TOAST_ID,
      description:
        "Private mode or blocked storage can lose unsynced work when the tab closes. Keep this tab open and sync as soon as you can.",
      duration: 12_000,
    });
  }
  return deps.subscribe((key) => {
    const notice = localSaveNotice(key);
    const options = {
      id: notice.id,
      description: notice.description,
      duration: notice.duration,
      closeButton: notice.closeButton,
    };
    if (notice.level === "warning") deps.toast.warning(notice.title, options);
    else deps.toast.error(notice.title, options);
  });
}
