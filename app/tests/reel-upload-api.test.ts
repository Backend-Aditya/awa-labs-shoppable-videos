import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  upsertReel: vi.fn(),
  getReel: vi.fn(),
  updateReelConfig: vi.fn(),
  deleteReel: vi.fn(),
  listReels: vi.fn(async (): Promise<unknown[]> => []),
  syncProductReelMetafields: vi.fn(),
  createDirectUploadUrl: vi.fn(),
  copyVideoFromUrl: vi.fn(),
  uploadBufferToDirectUploadUrl: vi.fn(),
  resolveSocialVideo: vi.fn(),
  downloadSocialVideo: vi.fn(),
  recordStreamAsset: vi.fn(),
  discardStreamAsset: vi.fn(),
  releaseStreamAssets: vi.fn(),
  releaseShopifyVideos: vi.fn(),
  createStagedTarget: vi.fn(),
  createVideoFile: vi.fn(),
  setVideoPreview: vi.fn(),
  downloadVideo: vi.fn(),
  transferToShopifyFiles: vi.fn(),
  scope: "write_metaobject_definitions,write_metaobjects,write_products" as string | undefined,
}));

vi.mock("../shopify.server", () => ({
  authenticate: {
    admin: vi.fn(async () => ({ admin: { graphql: vi.fn() }, session: { shop: "test.myshopify.com", scope: mocks.scope } })),
  },
}));

vi.mock("../models/reel.server", () => ({
  upsertReel: mocks.upsertReel,
  getReel: mocks.getReel,
  updateReelConfig: mocks.updateReelConfig,
  deleteReel: mocks.deleteReel,
  listReels: mocks.listReels,
  syncProductReelMetafields: mocks.syncProductReelMetafields,
  generateReelHandle: (title: string) => `${title}-handle`,
}));

vi.mock("../models/shop.server", () => ({
  getOrCreateShop: vi.fn(async () => ({ id: "shop-1", shopDomain: "test.myshopify.com", plan: "FREE" })),
}));

vi.mock("../models/stream-assets.server", () => ({
  recordStreamAsset: mocks.recordStreamAsset,
  discardStreamAsset: mocks.discardStreamAsset,
  releaseStreamAssets: mocks.releaseStreamAssets,
  releaseShopifyVideos: mocks.releaseShopifyVideos,
}));

vi.mock("../models/shopify-files.server", async (importOriginal) => {
  const real = await importOriginal<typeof import("../models/shopify-files.server")>();
  return {
    canUseShopifyFiles: real.canUseShopifyFiles,
    isStagedResourceUrl: real.isStagedResourceUrl,
    createStagedTarget: mocks.createStagedTarget,
    createVideoFile: mocks.createVideoFile,
    setVideoPreview: mocks.setVideoPreview,
  };
});

vi.mock("../models/video-transfer.server", () => ({
  downloadVideo: mocks.downloadVideo,
  transferToShopifyFiles: mocks.transferToShopifyFiles,
  TransferError: class TransferError extends Error {},
}));

vi.mock("../models/cloudflare-stream.server", () => ({
  createDirectUploadUrl: mocks.createDirectUploadUrl,
  copyVideoFromUrl: mocks.copyVideoFromUrl,
  getCloudflareConfig: () => ({ accountId: "a", apiToken: "t" }),
  uploadBufferToDirectUploadUrl: mocks.uploadBufferToDirectUploadUrl,
}));

vi.mock("../models/social-import.server", () => ({
  resolveSocialVideo: mocks.resolveSocialVideo,
  downloadSocialVideo: mocks.downloadSocialVideo,
  SocialImportError: class SocialImportError extends Error {},
}));

import { action } from "../routes/app.reels.upload";

const call = async (body: unknown) => {
  const request = new Request("https://app.test/app/reels/upload", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const response = (await action({ request, params: {}, context: {} } as never)) as Response;
  return { status: response.status, data: (await response.json()) as Record<string, unknown> };
};

const REEL = { id: "gid://shopify/Metaobject/7", handle: "h", title: "T", published: true, config: { productIds: [] } };

describe("reel upload API", () => {
  beforeEach(() => {
    Object.values(mocks).forEach((m) => (typeof m === "function" ? m.mockReset() : undefined));
    mocks.scope = "write_metaobject_definitions,write_metaobjects,write_products";
    mocks.listReels.mockResolvedValue([]);
    mocks.upsertReel.mockResolvedValue(REEL);
    mocks.updateReelConfig.mockResolvedValue(REEL);
    mocks.getReel.mockResolvedValue(REEL);
    mocks.createDirectUploadUrl.mockResolvedValue({ uid: "uid-1", uploadURL: "https://upload.test/1" });
  });

  it("creates a reel, records the Stream uid and returns the one-time upload URL", async () => {
    const { status, data } = await call({
      intent: "create",
      title: "  Summer look  ",
      productIds: ["gid://shopify/Product/1", "not-a-gid", "gid://shopify/Product/1"],
    });

    expect(status).toBe(200);
    expect(data).toEqual({ reelId: REEL.id, host: "cloudflare", uploadURL: "https://upload.test/1" });
    const [, , title, published, config] = mocks.upsertReel.mock.calls[0];
    expect(title).toBe("Summer look");
    expect(published).toBe(true);
    expect(config.productIds).toEqual(["gid://shopify/Product/1"]);
    expect(mocks.updateReelConfig).toHaveBeenCalledWith(expect.anything(), REEL.id, { cloudflareStreamUid: "uid-1" });
    // Recorded so it can be deleted from Cloudflare later.
    expect(mocks.recordStreamAsset).toHaveBeenCalledWith("shop-1", "uid-1");
  });

  it("refuses a new video once the plan's reel limit is reached", async () => {
    mocks.listReels.mockResolvedValue(Array.from({ length: 10 }, () => REEL));

    const { status, data } = await call({ intent: "create", title: "One too many" });

    expect(status).toBe(403);
    expect(data.code).toBe("plan_limit");
    expect(mocks.upsertReel).not.toHaveBeenCalled();
  });

  it("deletes the Stream video of a first upload that failed", async () => {
    mocks.getReel.mockResolvedValue({ ...REEL, config: { productIds: [], cloudflareStreamUid: "uid-9" } });

    const { status } = await call({ intent: "failed", reelId: REEL.id });

    expect(status).toBe(200);
    expect(mocks.updateReelConfig).toHaveBeenCalledWith(
      expect.anything(),
      REEL.id,
      expect.objectContaining({ cloudflareStreamUid: "", replacingStreamUid: "" }),
    );
    expect(mocks.releaseStreamAssets).toHaveBeenCalledWith(expect.anything(), "shop-1", ["uid-9"]);
  });

  it("keeps the live video when only a replacement failed", async () => {
    mocks.getReel.mockResolvedValue({
      ...REEL,
      config: { productIds: [], cloudflareStreamUid: "live", hlsManifestUrl: "x.m3u8", replacingStreamUid: "new" },
    });

    await call({ intent: "failed", reelId: REEL.id });

    const [, , patch] = mocks.updateReelConfig.mock.calls.at(-1)!;
    expect(patch).not.toHaveProperty("cloudflareStreamUid");
    expect(mocks.releaseStreamAssets).toHaveBeenCalledWith(expect.anything(), "shop-1", ["new"]);
  });

  it("deletes the half-created reel when Cloudflare can't issue an upload URL", async () => {
    mocks.createDirectUploadUrl.mockRejectedValue(new Error("cloudflare down"));

    const { status, data } = await call({ intent: "create", title: "x", productIds: ["gid://shopify/Product/1"] });

    expect(status).toBe(502);
    expect(data.error).toMatch(/temporarily unavailable/);
    expect(mocks.syncProductReelMetafields).toHaveBeenLastCalledWith(expect.anything(), REEL.id, ["gid://shopify/Product/1"], []);
    expect(mocks.deleteReel).toHaveBeenCalledWith(expect.anything(), REEL.id);
  });

  it("refuses an import until the merchant confirms the rights", async () => {
    const { status } = await call({ intent: "import", title: "x", sourceUrl: "https://cdn.shop.com/v.mp4" });
    expect(status).toBe(400);
    expect(mocks.upsertReel).not.toHaveBeenCalled();
  });

  it("imports a video file link by having Cloudflare download it", async () => {
    mocks.copyVideoFromUrl.mockResolvedValue({ uid: "uid-copy" });

    const { status, data } = await call({
      intent: "import",
      title: "Launch",
      sourceUrl: "https://www.dropbox.com/scl/fi/abc/launch.mp4?rlkey=k&dl=0",
      rightsConfirmed: true,
    });

    expect(status).toBe(200);
    expect(data).toEqual({ reelId: REEL.id, host: "cloudflare" });
    const [, url, meta] = mocks.copyVideoFromUrl.mock.calls[0];
    expect(url).toBe("https://www.dropbox.com/scl/fi/abc/launch.mp4?rlkey=k&dl=1");
    // The webhook finds the reel by these.
    expect(meta).toMatchObject({ reelId: REEL.id, shop: "test.myshopify.com" });
    const [, , , , config] = mocks.upsertReel.mock.calls[0];
    expect(config.source).toEqual({ type: "link", originalUrl: "https://www.dropbox.com/scl/fi/abc/launch.mp4?rlkey=k&dl=0" });
    expect(mocks.recordStreamAsset).toHaveBeenCalledWith("shop-1", "uid-copy");
    expect(mocks.updateReelConfig).toHaveBeenCalledWith(expect.anything(), REEL.id, { cloudflareStreamUid: "uid-copy" });
    // Nothing is downloaded through this server.
    expect(mocks.createDirectUploadUrl).not.toHaveBeenCalled();
  });

  it("cleans up and explains when Cloudflare rejects the link", async () => {
    mocks.copyVideoFromUrl.mockRejectedValue(new Error("Invalid URL"));

    const { status, data } = await call({
      intent: "import",
      title: "x",
      sourceUrl: "https://cdn.shop.com/v.mp4",
      rightsConfirmed: true,
    });

    expect(status).toBe(502);
    expect(data.error).toMatch(/couldn't import that link/);
    expect(mocks.deleteReel).toHaveBeenCalledWith(expect.anything(), REEL.id);
    expect(mocks.recordStreamAsset).not.toHaveBeenCalled();
  });

  it.each([
    ["https://drive.google.com/file/d/1abc/view", /Google Drive/],
    ["https://www.youtube.com/shorts/abc", /YouTube/],
    ["http://localhost/v.mp4", /publicly reachable/],
    ["", /Paste a link/],
  ])("rejects %s with a reason and creates nothing", async (sourceUrl, message) => {
    const { status, data } = await call({ intent: "import", title: "x", sourceUrl, rightsConfirmed: true });
    expect(status).toBe(400);
    expect(data.error).toMatch(message);
    expect(mocks.upsertReel).not.toHaveBeenCalled();
    expect(mocks.copyVideoFromUrl).not.toHaveBeenCalled();
  });

  it("imports an Instagram reel: titled from its caption, downloaded by Cloudflare", async () => {
    mocks.resolveSocialVideo.mockResolvedValue({
      platform: "instagram",
      videoUrl: "https://instagram.fcdn.test/v.mp4",
      posterUrl: null,
      title: "Summer linen, three ways",
      durationSeconds: 27,
      downloadHeaders: null,
    });
    mocks.copyVideoFromUrl.mockResolvedValue({ uid: "uid-ig" });

    const { status, data } = await call({
      intent: "import",
      title: "",
      sourceUrl: "https://www.instagram.com/reel/DRcloKUDRAd/",
      rightsConfirmed: true,
    });

    expect(status).toBe(200);
    expect(data).toEqual({ reelId: REEL.id, host: "cloudflare" });
    expect(mocks.resolveSocialVideo).toHaveBeenCalledWith("instagram", "https://www.instagram.com/reel/DRcloKUDRAd/");
    const [, , title, , config] = mocks.upsertReel.mock.calls[0];
    expect(title).toBe("Summer linen, three ways");
    expect(config.source).toEqual({ type: "instagram", originalUrl: "https://www.instagram.com/reel/DRcloKUDRAd/" });
    expect(mocks.copyVideoFromUrl.mock.calls[0][1]).toBe("https://instagram.fcdn.test/v.mp4");
    expect(mocks.copyVideoFromUrl.mock.calls[0][2]).toMatchObject({ reelId: REEL.id, shop: "test.myshopify.com" });
    expect(mocks.downloadSocialVideo).not.toHaveBeenCalled();
    expect(mocks.recordStreamAsset).toHaveBeenCalledWith("shop-1", "uid-ig");
    expect(mocks.updateReelConfig).toHaveBeenCalledWith(expect.anything(), REEL.id, { cloudflareStreamUid: "uid-ig" });
  });

  it("imports a TikTok: downloaded here with the page's cookies, then uploaded to Stream", async () => {
    const resolved = {
      platform: "tiktok",
      videoUrl: "https://v16.tiktok.test/play.mp4",
      posterUrl: null,
      title: null,
      durationSeconds: 18,
      downloadHeaders: { cookie: "tt_chain_token=a" },
    };
    mocks.resolveSocialVideo.mockResolvedValue(resolved);
    const file = new Response("bytes");
    mocks.downloadSocialVideo.mockResolvedValue(file);

    const { status } = await call({
      intent: "import",
      title: "My title",
      sourceUrl: "https://www.tiktok.com/@shop/video/7590942601512013086",
      rightsConfirmed: true,
    });

    expect(status).toBe(200);
    expect(mocks.upsertReel.mock.calls[0][2]).toBe("My title");
    expect(mocks.downloadSocialVideo).toHaveBeenCalledWith(resolved);
    expect(mocks.uploadBufferToDirectUploadUrl).toHaveBeenCalledWith("https://upload.test/1", file, "h.mp4");
    expect(mocks.copyVideoFromUrl).not.toHaveBeenCalled();
    expect(mocks.updateReelConfig).toHaveBeenCalledWith(expect.anything(), REEL.id, { cloudflareStreamUid: "uid-1" });
  });

  it("falls back to a platform title when the post has no caption", async () => {
    mocks.resolveSocialVideo.mockResolvedValue({
      platform: "tiktok",
      videoUrl: "https://v",
      posterUrl: null,
      title: null,
      durationSeconds: null,
      downloadHeaders: {},
    });
    mocks.downloadSocialVideo.mockResolvedValue(new Response("x"));
    await call({ intent: "import", sourceUrl: "https://vm.tiktok.com/ZMabc/", rightsConfirmed: true });
    expect(mocks.upsertReel.mock.calls[0][2]).toBe("TikTok video");
  });

  it("creates nothing when the post can't be read, and passes the reason on", async () => {
    const { SocialImportError } = await import("../models/social-import.server");
    mocks.resolveSocialVideo.mockRejectedValue(new SocialImportError("That Instagram post is a photo, not a video."));

    const { status, data } = await call({
      intent: "import",
      sourceUrl: "https://www.instagram.com/p/CUbHfhpswxt/",
      rightsConfirmed: true,
    });

    expect(status).toBe(502);
    expect(data.error).toBe("That Instagram post is a photo, not a video.");
    expect(mocks.upsertReel).not.toHaveBeenCalled();
  });

  it("removes the reel and its Stream video when the hand-off fails", async () => {
    mocks.resolveSocialVideo.mockResolvedValue({
      platform: "tiktok",
      videoUrl: "https://v",
      posterUrl: null,
      title: "t",
      durationSeconds: null,
      downloadHeaders: {},
    });
    mocks.downloadSocialVideo.mockResolvedValue(new Response("x"));
    mocks.uploadBufferToDirectUploadUrl.mockRejectedValue(new Error("Cloudflare 500"));

    const { status, data } = await call({
      intent: "import",
      sourceUrl: "https://www.tiktok.com/@a/video/1",
      rightsConfirmed: true,
    });

    expect(status).toBe(502);
    expect(data.error).toMatch(/Couldn't import that video/);
    expect(mocks.deleteReel).toHaveBeenCalledWith(expect.anything(), REEL.id);
    expect(mocks.discardStreamAsset).toHaveBeenCalledWith("shop-1", "uid-1");
  });

  it("starts a replacement without touching the live video", async () => {
    const { status, data } = await call({ intent: "replace", reelId: REEL.id });
    expect(status).toBe(200);
    expect(data.uploadURL).toBe("https://upload.test/1");
    expect(mocks.updateReelConfig).toHaveBeenCalledWith(expect.anything(), REEL.id, {
      replacingStreamUid: "uid-1",
      uploadFailedAt: "",
    });
  });

  it("refuses malformed reel ids", async () => {
    expect((await call({ intent: "replace", reelId: "../../etc" })).status).toBe(404);
    expect((await call({ intent: "failed", reelId: "nope" })).status).toBe(404);
    expect(mocks.updateReelConfig).not.toHaveBeenCalled();
  });

  it("rejects unknown intents and bad JSON", async () => {
    expect((await call({ intent: "explode" })).status).toBe(400);
    const request = new Request("https://app.test/app/reels/upload", { method: "POST", body: "{not json" });
    const response = (await action({ request, params: {}, context: {} } as never)) as Response;
    expect(response.status).toBe(400);
  });

  describe("Shopify Files hosting", () => {
    const FILES_SCOPE = "write_files,write_metaobject_definitions,write_metaobjects,write_products";
    const TARGET = {
      url: "https://shopify-staged-uploads.storage.googleapis.com/",
      resourceUrl: "https://shopify-staged-uploads.storage.googleapis.com/tmp/1/clip.mp4",
      parameters: [{ name: "key", value: "tmp/1/clip.mp4" }],
    };
    const MP4 = { name: "clip.mp4", type: "video/mp4", size: 50 * 1024 * 1024 };

    beforeEach(() => {
      mocks.scope = FILES_SCOPE;
      mocks.createStagedTarget.mockResolvedValue(TARGET);
      mocks.createVideoFile.mockResolvedValue("gid://shopify/Video/55");
    });

    it("creates the reel and hands back a staged target; nothing goes to Cloudflare", async () => {
      const { status, data } = await call({ intent: "create", host: "shopify", file: MP4, title: "Clip" });

      expect(status).toBe(200);
      expect(data).toEqual({ reelId: REEL.id, host: "shopify", target: TARGET });
      expect(mocks.createStagedTarget).toHaveBeenCalledWith(expect.anything(), {
        resource: "VIDEO",
        filename: "clip.mp4",
        mimeType: "video/mp4",
        fileSize: MP4.size,
      });
      expect(mocks.createDirectUploadUrl).not.toHaveBeenCalled();
      expect(mocks.recordStreamAsset).not.toHaveBeenCalled();
    });

    it("falls back to Cloudflare until the store approves the Files permission", async () => {
      mocks.scope = "write_metaobjects,write_products";

      const { data } = await call({ intent: "create", host: "shopify", file: MP4, title: "Clip" });

      expect(data).toMatchObject({ host: "cloudflare", uploadURL: "https://upload.test/1" });
      expect(mocks.createStagedTarget).not.toHaveBeenCalled();
    });

    it("rejects a file Shopify can't take before creating anything", async () => {
      const { status, data } = await call({
        intent: "create",
        host: "shopify",
        file: { name: "clip.mkv", type: "video/x-matroska", size: 1000 },
      });

      expect(status).toBe(400);
      expect(data.error).toMatch(/MP4, MOV and WebM/);
      expect(mocks.upsertReel).not.toHaveBeenCalled();
    });

    it("finalize registers the upload as the reel's video", async () => {
      const { status } = await call({ intent: "finalize", reelId: REEL.id, resourceUrl: TARGET.resourceUrl, filename: "clip.mp4" });

      expect(status).toBe(200);
      expect(mocks.createVideoFile).toHaveBeenCalledWith(expect.anything(), TARGET.resourceUrl, { alt: "T", filename: "clip.mp4" });
      expect(mocks.updateReelConfig).toHaveBeenCalledWith(expect.anything(), REEL.id, {
        shopifyVideoId: "gid://shopify/Video/55",
        uploadFailedAt: "",
      });
    });

    it("finalize of a replacement keeps the live video until the new one is ready", async () => {
      mocks.getReel.mockResolvedValue({
        ...REEL,
        config: { productIds: [], cloudflareStreamUid: "live", hlsManifestUrl: "x.m3u8" },
      });

      await call({ intent: "finalize", reelId: REEL.id, resourceUrl: TARGET.resourceUrl, replace: true });

      expect(mocks.updateReelConfig).toHaveBeenCalledWith(expect.anything(), REEL.id, {
        replacingShopifyVideoId: "gid://shopify/Video/55",
        replacingStreamUid: "",
        uploadFailedAt: "",
      });
    });

    it("finalize refuses an upload URL Shopify didn't issue", async () => {
      const { status } = await call({ intent: "finalize", reelId: REEL.id, resourceUrl: "https://evil.example.com/x.mp4" });

      expect(status).toBe(400);
      expect(mocks.createVideoFile).not.toHaveBeenCalled();
    });

    it("replace returns a staged target and leaves the reel untouched until finalize", async () => {
      const { data } = await call({ intent: "replace", reelId: REEL.id, host: "shopify", file: MP4 });

      expect(data).toEqual({ host: "shopify", target: TARGET });
      expect(mocks.updateReelConfig).not.toHaveBeenCalled();
    });

    it("imports a video link into Files through this server", async () => {
      const video = { body: new Uint8Array(4), size: 4, mimeType: "video/mp4", filename: "launch.mp4" };
      mocks.downloadVideo.mockResolvedValue(video);
      mocks.transferToShopifyFiles.mockResolvedValue("gid://shopify/Video/77");

      const { status, data } = await call({
        intent: "import",
        host: "shopify",
        rightsConfirmed: true,
        sourceUrl: "https://cdn.example.com/launch.mp4",
      });

      expect(status).toBe(200);
      expect(data).toEqual({ reelId: REEL.id, host: "shopify" });
      expect(mocks.transferToShopifyFiles).toHaveBeenCalledWith(expect.anything(), video, "T");
      expect(mocks.updateReelConfig).toHaveBeenCalledWith(expect.anything(), REEL.id, { shopifyVideoId: "gid://shopify/Video/77" });
      expect(mocks.copyVideoFromUrl).not.toHaveBeenCalled();
    });

    it("discards a first upload's Shopify file along with the reel", async () => {
      mocks.getReel.mockResolvedValue({ ...REEL, config: { productIds: [], shopifyVideoId: "gid://shopify/Video/55" } });

      await call({ intent: "discard", reelId: REEL.id });

      expect(mocks.deleteReel).toHaveBeenCalled();
      expect(mocks.releaseShopifyVideos).toHaveBeenCalledWith(expect.anything(), "shop-1", ["gid://shopify/Video/55"]);
    });

    it("sets a captured frame as the video's cover", async () => {
      mocks.getReel.mockResolvedValue({
        ...REEL,
        config: { productIds: [], shopifyVideoId: "gid://shopify/Video/55", durationSeconds: 20, posterUrl: "https://cdn.shopify.com/old.jpg" },
      });
      mocks.setVideoPreview.mockResolvedValue("https://cdn.shopify.com/new.jpg");

      const { data } = await call({ intent: "cover", reelId: REEL.id, resourceUrl: TARGET.resourceUrl, coverTimeSeconds: 99 });

      expect(data).toEqual({ posterUrl: "https://cdn.shopify.com/new.jpg" });
      expect(mocks.setVideoPreview).toHaveBeenCalledWith(
        expect.anything(),
        "gid://shopify/Video/55",
        TARGET.resourceUrl,
        "https://cdn.shopify.com/old.jpg",
      );
      // Clamped into the video.
      expect(mocks.updateReelConfig).toHaveBeenCalledWith(expect.anything(), REEL.id, {
        coverTimeSeconds: 19.9,
        posterUrl: "https://cdn.shopify.com/new.jpg",
      });
    });

    it("cover targets are images of a sane size", async () => {
      expect((await call({ intent: "cover-target", reelId: REEL.id, size: 50 * 1024 * 1024 })).status).toBe(400);
      const { data } = await call({ intent: "cover-target", reelId: REEL.id, size: 120_000 });
      expect(data).toEqual({ target: TARGET });
      expect(mocks.createStagedTarget).toHaveBeenCalledWith(expect.anything(), {
        resource: "IMAGE",
        filename: "cover.jpg",
        mimeType: "image/jpeg",
        fileSize: 120_000,
      });
    });
  });
});
