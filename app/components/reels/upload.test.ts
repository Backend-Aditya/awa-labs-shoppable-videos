// Client upload flow: our API hands out a one-time Cloudflare URL, then the
// file goes straight to Cloudflare by XHR. No real network: fetch and
// XMLHttpRequest are stubbed.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  importReel,
  isVideoFile,
  MAX_UPLOAD_BYTES,
  planUpload,
  replaceReelVideo,
  titleFromFilename,
  uploadCoverFrame,
  uploadNewReel,
  validateVideoFile,
} from "./upload";

type XhrBehaviour = "ok" | "http-error" | "network-error";

class FakeXhr {
  static behaviour: XhrBehaviour = "ok";
  static instances: FakeXhr[] = [];
  method = "";
  url = "";
  status = 0;
  body: unknown;
  upload: { onprogress: ((event: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = {
    onprogress: null,
  };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() {
    FakeXhr.instances.push(this);
  }
  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }
  send(body: unknown) {
    this.body = body;
    queueMicrotask(() => {
      this.upload.onprogress?.({ lengthComputable: false, loaded: 0, total: 0 });
      this.upload.onprogress?.({ lengthComputable: true, loaded: 50, total: 100 });
      if (FakeXhr.behaviour === "network-error") return this.onerror?.();
      this.status = FakeXhr.behaviour === "ok" ? 201 : 500;
      this.onload?.();
    });
  }
}

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));

const file = (type = "video/mp4", size = 10) => new File([new Uint8Array(size)], "clip.mp4", { type });

let fetchMock: ReturnType<typeof vi.fn>;
const bodies = () => fetchMock.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string));

beforeEach(() => {
  FakeXhr.behaviour = "ok";
  FakeXhr.instances = [];
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("XMLHttpRequest", FakeXhr);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("titleFromFilename", () => {
  it.each([
    ["summer_sale-final.mp4", "Summer sale final"],
    ["  my   clip .mov", "My clip"],
    ["a.b.c.webm", "A.b.c"],
    [".mp4", "Untitled video"],
    ["___.mp4", "Untitled video"],
  ])("%j → %j", (name, title) => {
    expect(titleFromFilename(name)).toBe(title);
  });
});

const MB = 1024 * 1024;
const sized = (name: string, type: string, size: number) => ({ name, type, size }) as File;

describe("validateVideoFile", () => {
  it("accepts videos up to 1 GB on Shopify Files (the default) and 200 MB on Cloudflare", () => {
    expect(validateVideoFile(file())).toBeNull();
    expect(validateVideoFile(sized("a.mov", "video/quicktime", MAX_UPLOAD_BYTES))).toBeNull();
    expect(validateVideoFile(sized("a.mkv", "video/x-matroska", 200 * MB), "cloudflare")).toBeNull();
  });
  it("falls back to the extension when the OS reports no MIME type (Windows .mov/.mkv)", () => {
    expect(isVideoFile(new File([], "clip.MOV", { type: "" }))).toBe(true);
    expect(isVideoFile(new File([], "clip.mkv", { type: "" }))).toBe(true);
    expect(isVideoFile(new File([], "notes.txt", { type: "" }))).toBe(false);
    // A declared non-video type wins over the extension.
    expect(isVideoFile(new File([], "clip.mp4", { type: "text/plain" }))).toBe(false);
  });
  it("rejects non-videos and oversize files", () => {
    expect(validateVideoFile(file("image/png"))).toBe("Not a video file.");
    expect(validateVideoFile(sized("a.mp4", "video/mp4", MAX_UPLOAD_BYTES + 1))).toBe("Larger than 1 GB.");
    expect(validateVideoFile(sized("a.mkv", "video/x-matroska", 200 * MB + 1), "cloudflare")).toBe("Larger than 200 MB.");
  });
});

describe("planUpload", () => {
  it("keeps the chosen host when the file fits", () => {
    expect(planUpload(sized("a.mp4", "video/mp4", 10 * MB), "shopify")).toEqual({ host: "shopify" });
    expect(planUpload(sized("a.mp4", "video/mp4", 10 * MB), "cloudflare")).toEqual({ host: "cloudflare" });
  });
  it("moves a format Shopify can't take to Cloudflare, saying why", () => {
    const plan = planUpload(sized("a.mkv", "video/x-matroska", 10 * MB), "shopify");
    expect(plan.host).toBe("cloudflare");
    expect(plan.note).toMatch(/MP4, MOV and WebM/);
  });
  it("moves a file too big for Cloudflare to Shopify when Shopify takes it", () => {
    const plan = planUpload(sized("a.mp4", "video/mp4", 500 * MB), "cloudflare");
    expect(plan.host).toBe("shopify");
    expect(plan.note).toMatch(/200 MB/);
  });
  it("reads .mov with no MIME type (Windows) as a Shopify-ready file", () => {
    expect(planUpload(sized("clip.MOV", "", 10 * MB), "shopify")).toEqual({ host: "shopify" });
  });
  it("can't place a big file in a format only Cloudflare takes", () => {
    expect(planUpload(sized("a.avi", "video/x-msvideo", 300 * MB), "shopify").error).toMatch(/Convert to MP4/);
  });
});

describe("uploadNewReel", () => {
  it("creates the reel, uploads to the one-time URL and reports progress", async () => {
    fetchMock.mockReturnValueOnce(json({ reelId: "gid://shopify/Metaobject/1", uploadURL: "https://upload.cloudflare.test/x" }));
    const progress = vi.fn();
    const id = await uploadNewReel(file(), { title: "Clip", published: true, productIds: ["p1"] }, progress);
    expect(id).toBe("gid://shopify/Metaobject/1");
    expect(fetchMock).toHaveBeenCalledWith("/app/reels/upload", expect.objectContaining({ method: "POST" }));
    expect(bodies()).toEqual([{ intent: "create", title: "Clip", published: true, productIds: ["p1"] }]);
    expect(FakeXhr.instances[0].method).toBe("POST");
    expect(FakeXhr.instances[0].url).toBe("https://upload.cloudflare.test/x");
    expect(FakeXhr.instances[0].body).toBeInstanceOf(FormData);
    expect(progress).toHaveBeenCalledTimes(1);
    expect(progress).toHaveBeenCalledWith(0.5);
  });

  it("surfaces the API's error message", async () => {
    fetchMock.mockReturnValueOnce(json({ error: "Plan limit reached" }, 403));
    await expect(uploadNewReel(file(), { title: "", published: false, productIds: [] }, () => {})).rejects.toThrow("Plan limit reached");
  });

  it("uses a generic message for a non-JSON failure (e.g. auth redirect)", async () => {
    fetchMock.mockReturnValueOnce(Promise.resolve(new Response("<html>", { status: 302 })));
    await expect(uploadNewReel(file(), { title: "", published: false, productIds: [] }, () => {})).rejects.toThrow(
      "Something went wrong. Please try again.",
    );
  });

  it("refuses to upload without an upload URL", async () => {
    fetchMock.mockReturnValueOnce(json({ reelId: "r1" }));
    await expect(uploadNewReel(file(), { title: "", published: false, productIds: [] }, () => {})).rejects.toThrow("Upload couldn't start.");
    expect(FakeXhr.instances).toHaveLength(0);
  });

  it.each([
    ["http-error", "Upload failed."],
    ["network-error", "The upload failed. Check your connection and try again."],
  ] as const)("discards the new reel when the Cloudflare upload has a %s", async (behaviour, message) => {
    FakeXhr.behaviour = behaviour;
    fetchMock.mockReturnValueOnce(json({ reelId: "r1", uploadURL: "https://u" })).mockReturnValueOnce(json({ ok: true }));
    await expect(uploadNewReel(file(), { title: "", published: false, productIds: [] }, () => {})).rejects.toThrow(message);
    expect(bodies()[1]).toEqual({ intent: "discard", reelId: "r1" });
  });

  it("still reports the upload error if marking failed also fails", async () => {
    FakeXhr.behaviour = "http-error";
    fetchMock.mockReturnValueOnce(json({ reelId: "r1", uploadURL: "https://u" })).mockReturnValueOnce(Promise.reject(new Error("offline")));
    await expect(uploadNewReel(file(), { title: "", published: false, productIds: [] }, () => {})).rejects.toThrow("Upload failed.");
  });
});

describe("importReel", () => {
  it("posts an import intent and returns the reel id", async () => {
    fetchMock.mockReturnValueOnce(json({ reelId: "r9" }));
    await expect(
      importReel({ title: "T", published: true, productIds: [], sourceUrl: "https://www.instagram.com/reel/abc/" }),
    ).resolves.toBe("r9");
    expect(bodies()[0]).toMatchObject({ intent: "import", rightsConfirmed: true, sourceUrl: "https://www.instagram.com/reel/abc/" });
  });

  it("fails without a reel id", async () => {
    fetchMock.mockReturnValueOnce(json({}));
    await expect(importReel({ title: "T", published: true, productIds: [], sourceUrl: "x" })).rejects.toThrow("Import failed.");
  });
});

describe("replaceReelVideo", () => {
  it("asks for a replace URL and uploads", async () => {
    fetchMock.mockReturnValueOnce(json({ uploadURL: "https://u" }));
    await replaceReelVideo("r1", file(), () => {});
    expect(bodies()).toEqual([{ intent: "replace", reelId: "r1" }]);
    expect(FakeXhr.instances).toHaveLength(1);
  });

  it("fails without a URL, and marks failed uploads", async () => {
    fetchMock.mockReturnValueOnce(json({}));
    await expect(replaceReelVideo("r1", file(), () => {})).rejects.toThrow("Upload couldn't start.");

    FakeXhr.behaviour = "http-error";
    fetchMock.mockReturnValueOnce(json({ uploadURL: "https://u" })).mockReturnValueOnce(json({}));
    await expect(replaceReelVideo("r1", file(), () => {})).rejects.toThrow("Upload failed.");
    expect(bodies().at(-1)).toEqual({ intent: "failed", reelId: "r1" });
  });
});

describe("Shopify Files uploads", () => {
  const TARGET = {
    url: "https://shopify-staged-uploads.storage.googleapis.com/",
    resourceUrl: "https://shopify-staged-uploads.storage.googleapis.com/tmp/1/clip.mp4",
    parameters: [
      { name: "key", value: "tmp/1/clip.mp4" },
      { name: "policy", value: "abc" },
    ],
  };

  it("posts the staged form (fields first, file last), then finalizes", async () => {
    fetchMock.mockReturnValueOnce(json({ reelId: "r1", host: "shopify", target: TARGET })).mockReturnValueOnce(json({ host: "shopify" }));
    const id = await uploadNewReel(file(), { title: "Clip", published: true, productIds: [], host: "shopify" }, () => {});

    expect(id).toBe("r1");
    expect(bodies()[0]).toEqual({
      intent: "create",
      title: "Clip",
      published: true,
      productIds: [],
      host: "shopify",
      file: { name: "clip.mp4", type: "video/mp4", size: 10 },
    });
    const xhr = FakeXhr.instances[0];
    expect(xhr.url).toBe(TARGET.url);
    const form = xhr.body as FormData;
    expect([...form.keys()]).toEqual(["key", "policy", "file"]);
    expect(bodies()[1]).toEqual({ intent: "finalize", reelId: "r1", resourceUrl: TARGET.resourceUrl, filename: "clip.mp4" });
  });

  it("discards the reel when the staged upload fails", async () => {
    FakeXhr.behaviour = "http-error";
    fetchMock.mockReturnValueOnce(json({ reelId: "r1", host: "shopify", target: TARGET })).mockReturnValueOnce(json({}));
    await expect(uploadNewReel(file(), { title: "", published: true, productIds: [], host: "shopify" }, () => {})).rejects.toThrow(
      "Upload failed.",
    );
    expect(bodies()[1]).toEqual({ intent: "discard", reelId: "r1" });
  });

  it("replaces through a staged target and finalizes as a replacement", async () => {
    fetchMock.mockReturnValueOnce(json({ host: "shopify", target: TARGET })).mockReturnValueOnce(json({ host: "shopify" }));
    await replaceReelVideo("r1", file(), () => {}, "shopify");
    expect(bodies()[1]).toEqual({ intent: "finalize", reelId: "r1", resourceUrl: TARGET.resourceUrl, filename: "clip.mp4", replace: true });
  });

  it("uploads a cover frame and returns the new poster", async () => {
    fetchMock
      .mockReturnValueOnce(json({ target: TARGET }))
      .mockReturnValueOnce(json({ posterUrl: "https://cdn.shopify.com/p.jpg" }));
    const poster = await uploadCoverFrame("r1", new Blob([new Uint8Array(20)], { type: "image/jpeg" }), 3.5);
    expect(poster).toBe("https://cdn.shopify.com/p.jpg");
    expect(bodies()).toEqual([
      { intent: "cover-target", reelId: "r1", size: 20 },
      { intent: "cover", reelId: "r1", resourceUrl: TARGET.resourceUrl, coverTimeSeconds: 3.5 },
    ]);
  });
});
