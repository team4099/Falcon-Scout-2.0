import { useQuery } from "convex/react";
import { useConvexAuth } from "@convex-dev/auth/react";
import { api } from "../../convex/_generated/api";
import { isInlinePhoto, storedPhotoId } from "@/lib/photos";

/**
 * The URL to show for a photo answer. An inline data URI is shown as it is; a
 * File Storage reference is resolved through forms.photoUrl.
 *
 * Returns undefined while it is still loading (or while the session is not yet
 * authenticated), null when there is no photo to show, and the URL otherwise.
 */
export function usePhotoSrc(value: unknown): string | null | undefined {
  const { isAuthenticated } = useConvexAuth();
  const storageId = storedPhotoId(value);
  // Skipped until signed in: photoUrl would only answer null before then.
  const url = useQuery(api.forms.photoUrl, storageId !== null && isAuthenticated ? { storageId } : "skip");
  if (isInlinePhoto(value)) return value;
  if (storageId === null) return null;
  if (!isAuthenticated) return undefined;
  return url;
}
