// The event pack for the working event (see src/lib/eventPack.ts).
//
// useEventPackSync runs once in the signed-in shell: it keeps the working
// event's pack fresh whenever the server answers, and handles startup and
// event/viewer eviction. useEventPack is what screens read; it works with no
// network and never returns a pack made for someone else.

import { useEffect, useMemo, useSyncExternalStore } from "react";
import { useQuery } from "convex/react";
import { api } from "../../convex/_generated/api";
import { useAdminEvent } from "@/hooks/useCurrentEvent";
import {
  getEventPackSlot,
  getRememberedEventKey,
  markNoPack,
  rememberEventKey,
  removeLegacyScheduleCache,
  savePack,
  subscribeEventPack,
  syncStoredPacks,
  visiblePack,
  type EventPack,
} from "@/lib/eventPack";

// The key App.tsx stores the signed-in viewer under, for offline sign-in.
const VIEWER_CACHE_KEY = "falconscout_viewer_cache";

function cachedViewerId(): string | null {
  try {
    const viewer = JSON.parse(localStorage.getItem(VIEWER_CACHE_KEY) ?? "null") as { _id?: unknown } | null;
    return typeof viewer?._id === "string" ? viewer._id : null;
  } catch { return null; }
}

/**
 * The signed-in scout's id: live from Convex, else the one cached for offline sign-in.
 * The cache is read only when the live id is missing, and at most once per change.
 */
function useViewerId(): string | null {
  const liveId = useQuery(api.users.viewer)?._id ?? null;
  const cachedId = useMemo(() => (liveId === null ? cachedViewerId() : null), [liveId]);
  return liveId ?? cachedId;
}

/**
 * The event this device works in. When the live admin event is missing (offline,
 * cache cleared), the last one seen is used instead.
 */
function useWorkingEvent(): { adminKey: string | null; eventKey: string | null } {
  const adminKey = useAdminEvent()?.eventKey ?? null;
  const remembered = useSyncExternalStore(subscribeEventPack, getRememberedEventKey);
  return { adminKey, eventKey: adminKey ?? remembered };
}

/** Keeps the working event's pack current and on disk. Mount once, in the app shell. */
export function useEventPackSync(): void {
  const { adminKey, eventKey } = useWorkingEvent();
  const viewerId = useViewerId();
  const live = useQuery(api.eventPack.getEventPack, eventKey ? { eventKey } : "skip");

  useEffect(() => { removeLegacyScheduleCache(); }, []);

  useEffect(() => { if (adminKey) rememberEventKey(adminKey); }, [adminKey]);

  useEffect(() => { void syncStoredPacks(eventKey, viewerId); }, [eventKey, viewerId]);

  useEffect(() => {
    if (!eventKey || live === undefined) return;
    if (live === null) markNoPack(eventKey, viewerId);
    else savePack(eventKey, live);
  }, [eventKey, live, viewerId]);
}

/**
 * The working event's pack, for this viewer only. undefined while nothing is
 * known yet, null when the server holds none for this scout.
 */
export function useEventPack(): EventPack | null | undefined {
  const { eventKey } = useWorkingEvent();
  const viewerId = useViewerId();
  const slot = useSyncExternalStore(subscribeEventPack, () => getEventPackSlot(eventKey));
  return visiblePack(slot?.pack, viewerId);
}
