// The only way screens read an event's submissions. Rows come from the shared
// store in lib/submissionSync.ts: the stored copy first, then only what is newer
// than its cursor (forms.submissionsSince). Do not call that query from a
// screen. Full-table subscriptions are what this replaces.
import { useEffect, useSyncExternalStore } from "react";
import { useQuery } from "convex/react";
import { api } from "../../convex/_generated/api";
import {
  applySubmissionsResult,
  getSubmissionsState,
  hydrateSubmissions,
  subscribeSubmissions,
  type EventSubmissionRow,
  type EventSubmissionsState,
} from "@/lib/submissionSync";

const NO_EVENT: EventSubmissionsState = { hydrated: false, since: 0, rows: undefined, map: new Map() };

/** An event's submissions in team order, or undefined while nothing is known yet. */
export function useEventSubmissions(eventKey: string | null | undefined): EventSubmissionRow[] | undefined {
  const key = eventKey || null;
  const state = useSyncExternalStore(subscribeSubmissions, () => (key ? getSubmissionsState(key) : NO_EVENT));

  // Runs again after a clear unhydrates a screen that is still mounted.
  useEffect(() => { if (key && !state.hydrated) void hydrateSubmissions(key); }, [key, state.hydrated]);

  // Not subscribed before the stored copy is read: since 0 would download every row.
  const args = key && state.hydrated ? { eventKey: key, since: state.since } : "skip";
  const result = useQuery(api.forms.submissionsSince, args);
  // The cursor this result was asked with, applied together with the result.
  const queriedSince = args === "skip" ? null : args.since;
  useEffect(() => {
    if (key && queriedSince !== null) applySubmissionsResult(key, result, queriedSince);
  }, [key, result, queriedSince]);

  return state.rows;
}
