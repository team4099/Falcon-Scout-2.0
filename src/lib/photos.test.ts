/**
 * Photo values, and the upload step that turns inline captures into File
 * Storage references before a submission is sent (uploadInlinePhotos).
 */
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  PHOTO_REF_PREFIX, isInlinePhoto, isPhotoValue, storedPhotoId, uploadInlinePhotos,
} from "./photos";

const JPEG = "data:image/jpeg;base64,QUFB";
const JPEG_2 = "data:image/jpeg;base64,QkJC";

afterEach(() => {
  vi.unstubAllGlobals();
});

interface Upload {
  url: string;
  contentType: string | undefined;
  body: unknown;
}

/**
 * Stands in for fetch. A data URI comes back as a JPEG blob, as fetch(dataUri)
 * gives in a browser. A POST to an upload URL is recorded and answered with a
 * fresh storage id, or with `uploadStatus` when that is given.
 */
function fakeNetwork({ uploadStatus = 200 }: { uploadStatus?: number } = {}) {
  const uploads: Upload[] = [];
  let next = 0;
  const fakeFetch = vi.fn(async (input: string, init?: RequestInit) => {
    if (input.startsWith("data:")) {
      return { blob: async () => new Blob(["jpeg"], { type: "image/jpeg" }) };
    }
    const headers = init?.headers as Record<string, string> | undefined;
    uploads.push({ url: input, contentType: headers?.["Content-Type"], body: init?.body });
    return {
      ok: uploadStatus < 400,
      status: uploadStatus,
      json: async () => ({ storageId: `store${++next}` }),
    };
  });
  vi.stubGlobal("fetch", fakeFetch);
  return { fetch: fakeFetch, uploads };
}

describe("photo values", () => {
  test("the reference prefix matches the server's", () => {
    expect(PHOTO_REF_PREFIX).toBe("fsphoto:");
  });

  test("an inline data URI is an inline photo; a storage reference is not", () => {
    expect(isInlinePhoto(JPEG)).toBe(true);
    expect(isInlinePhoto("fsphoto:kg21x6xvfbce31c077qm5t01kx8k1fsj")).toBe(false);
  });

  test("storedPhotoId returns the storage id of a reference", () => {
    expect(storedPhotoId("fsphoto:kg21x6xvfbce31c077qm5t01kx8k1fsj")).toBe("kg21x6xvfbce31c077qm5t01kx8k1fsj");
  });

  test("storedPhotoId is null for anything that is not a usable reference", () => {
    expect(storedPhotoId("fsphoto:")).toBeNull();
    expect(storedPhotoId(JPEG)).toBeNull();
    expect(storedPhotoId("plain text")).toBeNull();
    expect(storedPhotoId("fsphoto: 3 cubes, fast")).toBeNull(); // a text answer, not an id
    expect(storedPhotoId(undefined)).toBeNull();
    expect(storedPhotoId(12)).toBeNull();
  });

  test("isPhotoValue accepts both forms and nothing else", () => {
    expect(isPhotoValue(JPEG)).toBe(true);
    expect(isPhotoValue("fsphoto:kg21x6xvfbce31c077qm5t01kx8k1fsj")).toBe(true);
    expect(isPhotoValue("fsphoto:")).toBe(false);
    expect(isPhotoValue("hello")).toBe(false);
    expect(isPhotoValue(undefined)).toBe(false);
  });
});

describe("uploadInlinePhotos", () => {
  test("uploads an inline photo as JPEG and swaps in its storage reference", async () => {
    const net = fakeNetwork();
    const getUploadUrl = vi.fn(async () => "https://upload.test/one");
    const data = JSON.stringify({ _matchNumber: 4, note: "fast", robotPhoto: JPEG, score: 12 });

    const out = JSON.parse(await uploadInlinePhotos(data, getUploadUrl));

    expect(out).toEqual({ _matchNumber: 4, note: "fast", robotPhoto: "fsphoto:store1", score: 12 });
    expect(net.uploads).toHaveLength(1);
    expect(net.uploads[0].url).toBe("https://upload.test/one");
    expect(net.uploads[0].contentType).toBe("image/jpeg");
    expect(net.uploads[0].body).toBeInstanceOf(Blob);
  });

  test("asks for a fresh upload URL for every photo", async () => {
    const net = fakeNetwork();
    let n = 0;
    const getUploadUrl = vi.fn(async () => `https://upload.test/${++n}`);
    const data = JSON.stringify({ front: JPEG, side: JPEG_2 });

    const out = JSON.parse(await uploadInlinePhotos(data, getUploadUrl));

    expect(out).toEqual({ front: "fsphoto:store1", side: "fsphoto:store2" });
    expect(getUploadUrl).toHaveBeenCalledTimes(2);
    expect(net.uploads.map((u) => u.url)).toEqual(["https://upload.test/1", "https://upload.test/2"]);
  });

  test("returns the same string, and makes no requests, when there is no inline photo", async () => {
    const net = fakeNetwork();
    const getUploadUrl = vi.fn(async () => "https://upload.test/x");
    const data = JSON.stringify({ note: "hi", robotPhoto: "fsphoto:already", score: 3 });

    expect(await uploadInlinePhotos(data, getUploadUrl)).toBe(data);
    expect(getUploadUrl).not.toHaveBeenCalled();
    expect(net.fetch).not.toHaveBeenCalled();
  });

  test("throws when the upload is rejected, so the caller retries later", async () => {
    fakeNetwork({ uploadStatus: 500 });
    const data = JSON.stringify({ robotPhoto: JPEG });

    await expect(uploadInlinePhotos(data, async () => "https://upload.test/x")).rejects.toThrow("HTTP 500");
  });

  test("throws when the upload answer has no storage id", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string) => (
      input.startsWith("data:")
        ? { blob: async () => new Blob(["jpeg"], { type: "image/jpeg" }) }
        : { ok: true, status: 200, json: async () => ({}) }
    )));
    const data = JSON.stringify({ robotPhoto: JPEG });

    await expect(uploadInlinePhotos(data, async () => "https://upload.test/x")).rejects.toThrow("no storage id");
  });

  test("passes data that is not a JSON object through untouched", async () => {
    const net = fakeNetwork();
    const getUploadUrl = vi.fn(async () => "https://upload.test/x");

    expect(await uploadInlinePhotos("not json", getUploadUrl)).toBe("not json");
    expect(await uploadInlinePhotos("null", getUploadUrl)).toBe("null");
    expect(await uploadInlinePhotos("[1,2]", getUploadUrl)).toBe("[1,2]");
    expect(net.fetch).not.toHaveBeenCalled();
  });
});
