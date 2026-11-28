/**
 * Stale-client and chunk-load detection.
 *
 * Two predicates, two recoveries (see src/lib/staleClient.ts):
 * - isStaleClientError: the deployed Convex backend dropped a function this device
 *   still calls. Recovery drops the service worker and caches, then reloads.
 * - isChunkLoadError: a lazy page's file could not be fetched. Recovery is a plain
 *   reload that keeps the caches.
 *
 * Getting either wrong is costly. A false negative leaves a scout on a dead screen
 * at a competition. A false positive over-recovers an unrelated bug, and on the
 * stale path it throws away the code cache, on a venue network that may have no
 * uplink.
 *
 * The real Convex message is the one returned when the deployed backend had
 * dropped checklists:* but a device was still serving its precached bundle.
 */
import { describe, expect, test } from "vitest";
import { isChunkLoadError, isStaleClientError } from "./staleClient";

const REAL_CONVEX_ERROR =
  "[CONVEX Q(checklists:listActiveChecklistTemplates)] [Request ID: b6b322de360ccafc] " +
  "Server Error Could not find public function for 'checklists:listActiveChecklistTemplates'. " +
  "Called by client";

// Each engine words a failed chunk import its own way. Vite words a failed CSS preload differently again.
const CHUNK_LOAD_ERRORS = {
  chrome: "Failed to fetch dynamically imported module: https://falconscout.example/assets/KanbanPage-3f9a.js",
  firefox: "error loading dynamically imported module: https://falconscout.example/assets/KanbanPage-3f9a.js",
  safari: "Importing a module script failed.",
  vite: "Unable to preload CSS for /assets/BettingPage-9c1e.css",
};

describe("isStaleClientError", () => {
  test("matches the real Convex missing-function error", () => {
    expect(isStaleClientError(new Error(REAL_CONVEX_ERROR))).toBe(true);
  });

  test("matches it as a bare string and regardless of casing", () => {
    expect(isStaleClientError(REAL_CONVEX_ERROR)).toBe(true);
    expect(isStaleClientError(new Error("could not find PUBLIC FUNCTION for 'x:y'"))).toBe(true);
  });

  test("does not match a failed route chunk, which needs a plain reload and no cache wipe", () => {
    for (const message of Object.values(CHUNK_LOAD_ERRORS)) {
      expect(isStaleClientError(new TypeError(message))).toBe(false);
    }
  });

  test("does not fire on unrelated failures", () => {
    // These must NOT discard the cache — offline is the normal state at a venue.
    expect(isStaleClientError(new Error("Failed to fetch"))).toBe(false);
    expect(isStaleClientError(new Error("NetworkError when attempting to fetch resource"))).toBe(false);
    expect(isStaleClientError(new Error("Not signed in"))).toBe(false);
    expect(
      isStaleClientError(new Error("Team 9999 is not registered at this event. Submission rejected.")),
    ).toBe(false);
    expect(isStaleClientError(new Error("Cannot read properties of undefined (reading 'map')"))).toBe(false);
  });

  test("survives values that are neither Error nor string", () => {
    expect(isStaleClientError(null)).toBe(false);
    expect(isStaleClientError(undefined)).toBe(false);
    expect(isStaleClientError(404)).toBe(false);
    expect(isStaleClientError({ message: "Could not find public function for 'a:b'" })).toBe(true);
    // A circular object must not throw on the way through JSON.stringify.
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => isStaleClientError(circular)).not.toThrow();
    expect(isStaleClientError(circular)).toBe(false);
  });
});

describe("isChunkLoadError", () => {
  test("matches Chrome's failed dynamic import", () => {
    expect(isChunkLoadError(new TypeError(CHUNK_LOAD_ERRORS.chrome))).toBe(true);
  });

  test("matches Firefox's failed dynamic import", () => {
    expect(isChunkLoadError(new TypeError(CHUNK_LOAD_ERRORS.firefox))).toBe(true);
  });

  test("matches Safari's failed dynamic import", () => {
    expect(isChunkLoadError(new TypeError(CHUNK_LOAD_ERRORS.safari))).toBe(true);
  });

  test("matches Vite's failed CSS preload", () => {
    expect(isChunkLoadError(new Error(CHUNK_LOAD_ERRORS.vite))).toBe(true);
  });

  test("does not match the Convex stale-client error", () => {
    expect(isChunkLoadError(new Error(REAL_CONVEX_ERROR))).toBe(false);
  });

  test("does not fire on unrelated failures", () => {
    expect(isChunkLoadError(new Error("Failed to fetch"))).toBe(false);
    expect(isChunkLoadError(new Error("NetworkError when attempting to fetch resource"))).toBe(false);
    expect(isChunkLoadError(new Error("Not signed in"))).toBe(false);
    // A chunk that arrived and then threw is a real bug, not a missing chunk.
    expect(isChunkLoadError(new TypeError("Cannot read properties of undefined (reading 'default')"))).toBe(false);
  });

  test("survives values that are neither Error nor string", () => {
    expect(isChunkLoadError(null)).toBe(false);
    expect(isChunkLoadError(undefined)).toBe(false);
    expect(isChunkLoadError(404)).toBe(false);
    expect(isChunkLoadError({ message: "Importing a module script failed." })).toBe(true);
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => isChunkLoadError(circular)).not.toThrow();
    expect(isChunkLoadError(circular)).toBe(false);
  });
});
