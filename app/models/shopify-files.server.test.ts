import { afterEach, describe, expect, it, vi } from "vitest";
import {
  canUseShopifyFiles,
  cleanFilename,
  deleteShopifyFiles,
  getVideoFiles,
  isStagedResourceUrl,
  pickHls,
  pickMp4,
  setVideoPreview,
  uploadToStagedTarget,
} from "./shopify-files.server";

const admin = (...responses: unknown[]) => {
  const graphql = vi.fn();
  for (const r of responses) graphql.mockResolvedValueOnce({ json: async () => r });
  return { graphql };
};

const source = (format: string, width: number, height: number, url = `https://cdn.shopify.com/v/${width}x${height}.${format}`) => ({
  url,
  format,
  mimeType: format === "m3u8" ? "application/x-mpegURL" : "video/mp4",
  width,
  height,
});

afterEach(() => vi.unstubAllGlobals());

describe("canUseShopifyFiles", () => {
  it("needs write_files", () => {
    expect(canUseShopifyFiles("write_files,write_products")).toBe(true);
    expect(canUseShopifyFiles("write_metaobjects, write_files")).toBe(true);
    expect(canUseShopifyFiles("read_files,write_products")).toBe(false);
    expect(canUseShopifyFiles(undefined)).toBe(false);
  });
});

describe("isStagedResourceUrl", () => {
  it("accepts Shopify's staged upload buckets only", () => {
    expect(isStagedResourceUrl("https://shopify-staged-uploads.storage.googleapis.com/tmp/1/a.mp4")).toBe(true);
    expect(isStagedResourceUrl("https://storage.googleapis.com/shopify-video-production-core-originals/a.mp4")).toBe(true);
    expect(isStagedResourceUrl("http://storage.googleapis.com/a.mp4")).toBe(false);
    expect(isStagedResourceUrl("https://storage.googleapis.com.evil.com/a.mp4")).toBe(false);
    expect(isStagedResourceUrl("https://example.com/a.mp4")).toBe(false);
    expect(isStagedResourceUrl(42)).toBe(false);
  });
});

describe("cleanFilename", () => {
  it("keeps a readable name and drops characters Files rejects", () => {
    expect(cleanFilename("  my  clip?.mp4 ")).toBe("my clip-.mp4");
    expect(cleanFilename("a/b\\c.mov")).toBe("a-b-c.mov");
    expect(cleanFilename("")).toBe("video.mp4");
  });
});

describe("pickMp4 / pickHls", () => {
  it("prefers the sharpest MP4 up to 720p on its short side, for vertical and wide video", () => {
    expect(pickMp4([source("mp4", 480, 854), source("mp4", 720, 1280), source("mp4", 1080, 1920)])).toContain("720x1280");
    expect(pickMp4([source("mp4", 1920, 1080), source("mp4", 1280, 720)])).toContain("1280x720");
  });
  it("falls back to the smallest MP4 when all are larger, and to null without any", () => {
    expect(pickMp4([source("mp4", 2160, 3840), source("mp4", 1080, 1920)])).toContain("1080x1920");
    expect(pickMp4([source("m3u8", 1080, 1920)])).toBeNull();
  });
  it("finds the playlist", () => {
    expect(pickHls([source("mp4", 720, 1280), source("m3u8", 1080, 1920)])).toContain(".m3u8");
    expect(pickHls([source("mp4", 720, 1280)])).toBeNull();
  });
});

describe("getVideoFiles", () => {
  it("normalizes ready, processing, failed and deleted videos", async () => {
    const client = admin({
      data: {
        nodes: [
          {
            id: "gid://shopify/Video/1",
            fileStatus: "READY",
            duration: 12_500,
            preview: { status: "READY", image: { url: "https://cdn.shopify.com/p1.jpg" } },
            sources: [source("m3u8", 1080, 1920), source("mp4", 720, 1280)],
            fileErrors: [],
          },
          { id: "gid://shopify/Video/2", fileStatus: "PROCESSING", duration: null, preview: null, sources: [], fileErrors: [] },
          {
            id: "gid://shopify/Video/3",
            fileStatus: "FAILED",
            sources: [],
            fileErrors: [{ code: "VIDEO_DURATION_TOO_LONG", message: "Too long" }],
          },
          null,
        ],
      },
    });
    const ids = ["gid://shopify/Video/1", "gid://shopify/Video/2", "gid://shopify/Video/3", "gid://shopify/Video/4"];
    const files = await getVideoFiles(client, ids);

    expect(files.get(ids[0])).toEqual({
      id: ids[0],
      state: "ready",
      hls: expect.stringContaining(".m3u8"),
      mp4: expect.stringContaining("720x1280"),
      poster: "https://cdn.shopify.com/p1.jpg",
      durationSeconds: 12.5,
      error: null,
    });
    expect(files.get(ids[1])?.state).toBe("processing");
    expect(files.get(ids[2])).toMatchObject({ state: "failed", error: "Too long" });
    expect(files.get(ids[3])?.state).toBe("missing");
  });

  it("treats READY without any playable source as still processing", async () => {
    const files = await getVideoFiles(admin({ data: { nodes: [{ id: "v", fileStatus: "READY", sources: [] }] } }), ["v"]);
    expect(files.get("v")?.state).toBe("processing");
  });

  it("asks nothing for no ids", async () => {
    const client = admin();
    expect((await getVideoFiles(client, [])).size).toBe(0);
    expect(client.graphql).not.toHaveBeenCalled();
  });
});

describe("deleteShopifyFiles", () => {
  it("counts a file already deleted in Files as done", async () => {
    const client = admin({
      data: { fileDelete: { deletedFileIds: [], userErrors: [{ field: ["fileIds"], message: "gone", code: "FILE_DOES_NOT_EXIST" }] } },
    });
    await expect(deleteShopifyFiles(client, ["gid://shopify/Video/1"])).resolves.toEqual([]);
  });

  it("surfaces other errors", async () => {
    const client = admin({ data: { fileDelete: { deletedFileIds: [], userErrors: [{ field: [], message: "Access denied", code: "ACCESS_DENIED" }] } } });
    await expect(deleteShopifyFiles(client, ["gid://shopify/Video/1"])).rejects.toThrow("Access denied");
  });
});

describe("setVideoPreview", () => {
  it("waits for the new preview image and returns it", async () => {
    const client = admin(
      { data: { fileUpdate: { files: [{ id: "v" }], userErrors: [] } } },
      { data: { nodes: [{ id: "v", fileStatus: "READY", preview: { image: { url: "https://cdn.shopify.com/old.jpg" } }, sources: [source("mp4", 720, 1280)] }] } },
      { data: { nodes: [{ id: "v", fileStatus: "READY", preview: { image: { url: "https://cdn.shopify.com/new.jpg" } }, sources: [source("mp4", 720, 1280)] }] } },
    );
    const poster = await setVideoPreview(client, "v", "https://x.storage.googleapis.com/c.jpg", "https://cdn.shopify.com/old.jpg", { delayMs: 0 });
    expect(poster).toBe("https://cdn.shopify.com/new.jpg");
    expect(client.graphql.mock.calls[0][1]).toEqual({
      variables: { files: [{ id: "v", previewImageSource: "https://x.storage.googleapis.com/c.jpg" }] },
    });
  });

  it("returns null when Shopify hasn't processed it in time", async () => {
    const still = { data: { nodes: [{ id: "v", fileStatus: "READY", preview: { image: { url: "old" } }, sources: [] }] } };
    const client = admin({ data: { fileUpdate: { files: [], userErrors: [] } } }, still, still);
    expect(await setVideoPreview(client, "v", "r", "old", { attempts: 2, delayMs: 0 })).toBeNull();
  });
});

describe("uploadToStagedTarget", () => {
  it("streams a multipart form: every parameter, then the file, with an exact length", async () => {
    let sent = "";
    let length = "";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit & { headers: Record<string, string> }) => {
        length = init.headers["Content-Length"];
        sent = await new Response(init.body as ReadableStream).text();
        return new Response(null, { status: 201 });
      }),
    );
    const bytes = new TextEncoder().encode("VIDEO-BYTES");
    await uploadToStagedTarget(
      { url: "https://bucket.storage.googleapis.com/", resourceUrl: "r", parameters: [{ name: "key", value: "tmp/a.mp4" }] },
      { stream: new Response(bytes).body!, size: bytes.byteLength },
      "a.mp4",
      "video/mp4",
    );
    expect(sent).toMatch(/name="key"\r\n\r\ntmp\/a\.mp4\r\n/);
    expect(sent.indexOf('name="key"')).toBeLessThan(sent.indexOf('name="file"'));
    expect(sent).toContain('filename="a.mp4"\r\nContent-Type: video/mp4\r\n\r\nVIDEO-BYTES\r\n');
    expect(Number(length)).toBe(new TextEncoder().encode(sent).byteLength);
  });

  it("throws when the bucket refuses", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("denied", { status: 403 })));
    await expect(
      uploadToStagedTarget({ url: "https://b/", resourceUrl: "r", parameters: [] }, new Uint8Array(3), "a.mp4", "video/mp4"),
    ).rejects.toThrow("403");
  });
});
