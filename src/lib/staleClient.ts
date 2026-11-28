/**
 * Two ways a cached client breaks after a deploy. They need different recovery,
 * so they are two predicates, consumed by RouteErrorBoundary (the errorElement in
 * src/main.tsx).
 *
 * 1. Stale Convex client (isStaleClientError). Convex deploys before Vercel does,
 *    and a PWA keeps serving its precached bundle until a new service worker
 *    installs. So there is a window where a cached client calls a backend
 *    function the server has dropped, and Convex answers "Could not find public
 *    function". Only a fresh service worker and fresh caches fix that, so the
 *    recovery drops both and then reloads.
 *
 * 2. Failed route chunk (isChunkLoadError). Pages are lazy chunks with
 *    content-hashed filenames, so an old cached page can request a chunk the
 *    deploy removed, and the browser rejects the import with its own wording.
 *    A plain reload is enough: the service worker serves the precached index and
 *    chunks, and if it updated mid-session the reload picks up the new index.
 *    The caches are kept, because offline they are the app.
 *
 * navigator.onLine is no guard for either. Venue Wi-Fi is often online with no
 * uplink, so the predicates match on the error alone.
 *
 * Lives in its own module rather than next to RouteErrorBoundary so that
 * component file only exports a component (react-refresh/only-export-components).
 */

/** The text to match: an Error's message, a string, or a JSON dump of anything else. */
function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    // Circular or otherwise unserialisable — not something we can match.
    return "";
  }
}

/** Convex's wording when the client asks for a function the backend doesn't have. */
const STALE_CLIENT = /could not find public function|could not find function/i;

/**
 * Failed-chunk wording: Chrome, Firefox and Safari each word a failed dynamic
 * import differently, and Vite words a failed CSS preload its own way.
 */
const CHUNK_LOAD =
  /failed to fetch dynamically imported module|error loading dynamically imported module|importing a module script failed|unable to preload css/i;

/**
 * The deployed backend no longer has a function this device calls. Needs the
 * service worker and caches dropped. Not for failed chunks: see isChunkLoadError.
 */
export function isStaleClientError(error: unknown): boolean {
  return STALE_CLIENT.test(messageOf(error));
}

/** A lazy page's JS or CSS could not be fetched. A plain reload is the fix. */
export function isChunkLoadError(error: unknown): boolean {
  return CHUNK_LOAD.test(messageOf(error));
}
