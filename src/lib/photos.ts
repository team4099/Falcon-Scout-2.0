/**
 * Photo fields in every form they take between capture and the server.
 *
 * Capture produces an inline base64 JPEG data URI. That string is what the
 * offline queue, My QR Codes and the live submit carry until uploadInlinePhotos
 * swaps each one for a File Storage reference just before submitForm. The
 * server (convex/forms.ts) stores whatever it is given, so the reference
 * format is shared with it by hand.
 *
 * Pure on purpose (no React or Convex imports): the QR and team-profile code
 * use it too, and it is tested without a browser.
 */

/** Must match PHOTO_REF_PREFIX in convex/forms.ts. */
export const PHOTO_REF_PREFIX = "fsphoto:";

const INLINE_PREFIX = "data:image/";

/** A photo still held inline, waiting to be uploaded. */
export function isInlinePhoto(v: unknown): v is string {
  return typeof v === "string" && v.startsWith(INLINE_PREFIX);
}

/** The File Storage id a photo reference points at, or null for anything else. */
export function storedPhotoId(v: unknown): string | null {
  if (typeof v !== "string" || !v.startsWith(PHOTO_REF_PREFIX)) return null;
  // Convex ids are lowercase alphanumeric; anything else is a text answer.
  const id = v.slice(PHOTO_REF_PREFIX.length);
  return /^[a-z0-9]{16,}$/.test(id) ? id : null;
}

/** Either form of photo value: inline data or a stored reference. */
export function isPhotoValue(v: unknown): v is string {
  return isInlinePhoto(v) || storedPhotoId(v) !== null;
}

/**
 * Uploads every inline photo at the top level of a submission's JSON `data`
 * and returns that JSON with each photo replaced by its storage reference.
 *
 * Returns `data` itself, and asks for no upload URL, when there is nothing to
 * upload. Any failure throws. Callers treat that as transient: the submission
 * keeps its inline photos and is tried again later.
 */
export async function uploadInlinePhotos(
  data: string,
  getUploadUrl: () => Promise<string>,
): Promise<string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return data;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return data;
  const fields = parsed as Record<string, unknown>;

  let changed = false;
  for (const [key, value] of Object.entries(fields)) {
    if (!isInlinePhoto(value)) continue;
    const blob = await (await fetch(value)).blob();
    const res = await fetch(await getUploadUrl(), {
      method: "POST",
      headers: { "Content-Type": blob.type },
      body: blob,
    });
    if (!res.ok) throw new Error(`Photo upload failed (HTTP ${res.status})`);
    const { storageId } = (await res.json()) as { storageId?: unknown };
    if (typeof storageId !== "string") throw new Error("Photo upload returned no storage id");
    fields[key] = PHOTO_REF_PREFIX + storageId;
    changed = true;
  }
  return changed ? JSON.stringify(fields) : data;
}

/**
 * Compresses a photo (from a file input or camera capture) down to a small
 * base64 JPEG data URI so it can travel through the same `FormData` pipe as
 * every other field: the IndexedDB offline queue and the My QR Codes copy.
 *
 * Kept aggressive on purpose: the inline copy sits in a scout's local queue
 * until it uploads, and that queue shares storage with every other pending
 * submission at the event.
 */

const MAX_DIMENSION = 900;
const JPEG_QUALITY = 0.6;

export function compressImageFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const objectUrl = URL.createObjectURL(file);

    img.onload = () => {
      URL.revokeObjectURL(objectUrl);

      let { width, height } = img;
      if (width > MAX_DIMENSION || height > MAX_DIMENSION) {
        const scale = MAX_DIMENSION / Math.max(width, height);
        width = Math.round(width * scale);
        height = Math.round(height * scale);
      }

      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        reject(new Error("Canvas not supported"));
        return;
      }
      ctx.drawImage(img, 0, 0, width, height);
      resolve(canvas.toDataURL("image/jpeg", JPEG_QUALITY));
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error("Could not read image"));
    };
    img.src = objectUrl;
  });
}
