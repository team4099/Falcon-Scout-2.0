/**
 * What the scout is told after a submit that did not reach the server. Pure:
 * no toasts and no storage, so every branch can be tested directly.
 *
 * The rule: a save counts as done only when it resolved true within
 * SAVE_CONFIRM_MS. A save still pending after that counts as not confirmed.
 * Its commit may still land later, but nothing is claimed for it.
 */

export const SAVE_CONFIRM_MS = 3000;

/** Resolves the save's result, or false if it has not settled within `ms`. A late result is ignored. */
export function settleWithin(save: Promise<boolean>, ms: number = SAVE_CONFIRM_MS): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      resolve(ok);
    };
    save.then(finish, () => finish(false));
  });
}

export interface SaveOutcome {
  /** The My QR Codes copy was confirmed. */
  copied: boolean;
  /** The offline queue entry was confirmed. Only this one makes the submission sync. */
  queued: boolean;
}

/** Confirms both local saves together, each bounded by `ms`. */
export async function confirmSaves(
  copy: Promise<boolean>,
  queue: Promise<boolean>,
  ms: number = SAVE_CONFIRM_MS,
): Promise<SaveOutcome> {
  const [copied, queued] = await Promise.all([settleWithin(copy, ms), settleWithin(queue, ms)]);
  return { copied, queued };
}

export type NoticeLevel = "success" | "warning" | "error";

export interface SubmitNotice {
  level: NoticeLevel;
  message: string;
}

/** Which path ended without a server write: the device was offline, or the online submit threw. */
export type UnsentPath = "offline" | "submit-failed";

/**
 * The message for a submit that was not sent to the server. The queue save
 * decides the wording: a queued submission syncs even if the QR copy failed,
 * so the scout is told it will sync. Without a confirmed queue entry, the
 * scout is told to check My QR Codes before resubmitting, so nothing is
 * entered twice.
 */
export function unsentSubmitNotice(path: UnsentPath, { copied, queued }: SaveOutcome): SubmitNotice {
  if (!queued) {
    return {
      level: "error",
      message: path === "offline"
        ? "Not confirmed as saved on this phone. It may still finish saving. Check My QR Codes before resubmitting, and keep this app open."
        : "Submission failed — not confirmed as saved on this phone. It may still finish saving. Check My QR Codes before resubmitting, and keep this app open.",
    };
  }
  if (path === "offline") {
    return copied
      ? { level: "success", message: "Saved offline — will sync when connection returns." }
      : {
          level: "warning",
          message: "Saved offline — will sync when connection returns. (QR backup copy couldn't be saved.)",
        };
  }
  return copied
    ? { level: "error", message: "Submission failed — saved offline instead." }
    : {
        level: "error",
        message: "Submission failed — saved offline; will sync when connection returns. (QR backup copy couldn't be saved.)",
      };
}
