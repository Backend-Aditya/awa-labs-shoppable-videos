import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Reel, ReelConfig } from "./reel.server";

const mocks = vi.hoisted(() => ({
  updateReelConfig: vi.fn(),
  getVideoFiles: vi.fn(),
  getVideoDetails: vi.fn(),
}));

vi.mock("./reel.server", () => ({ updateReelConfig: mocks.updateReelConfig }));
vi.mock("./shopify-files.server", () => ({ getVideoFiles: mocks.getVideoFiles }));
vi.mock("./cloudflare-stream.server", () => ({
  getCloudflareConfig: () => ({ accountId: "a", apiToken: "t" }),
  getVideoDetails: mocks.getVideoDetails,
}));
vi.mock("../lib/logger.server", () => ({ log: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));

import { applyReadyShopifyVideo, applyReadyVideo, healProcessingReels } from "./reel-media.server";

const admin = { graphql: vi.fn() };
const reel = (config: Partial<ReelConfig>, id = "gid://shopify/Metaobject/1"): Reel => ({
  id,
  handle: "h",
  title: "T",
  published: true,
  config: { productIds: [], interactions: {}, source: { type: "upload" }, ...config },
});
const readyFile = (id: string) => ({
  id,
  state: "ready" as const,
  hls: "https://cdn.shopify.com/v.m3u8",
  mp4: "https://cdn.shopify.com/v.mp4",
  poster: "https://cdn.shopify.com/p.jpg",
  durationSeconds: 14.2,
  error: null,
});

beforeEach(() => {
  Object.values(mocks).forEach((m) => m.mockReset());
  mocks.updateReelConfig.mockImplementation(async (_a, id, patch) => reel(patch, id));
});

describe("applyReadyShopifyVideo", () => {
  it("writes the playlist, MP4, poster and duration, and resets the cover for a new video", async () => {
    const { released } = await applyReadyShopifyVideo(admin, reel({ shopifyVideoId: "v1", coverTimeSeconds: 4 }), readyFile("v1"));
    const [, , patch] = mocks.updateReelConfig.mock.calls[0];
    expect(patch).toMatchObject({
      shopifyVideoId: "v1",
      hlsManifestUrl: "https://cdn.shopify.com/v.m3u8",
      mp4Url: "https://cdn.shopify.com/v.mp4",
      posterUrl: "https://cdn.shopify.com/p.jpg",
      durationSeconds: 14.2,
      coverTimeSeconds: 4,
      cloudflareStreamUid: "",
    });
    expect(released).toEqual({ streamUids: [], shopifyFileIds: [] });
  });

  it("moving from Stream to Files releases the Stream video", async () => {
    const r = reel({ cloudflareStreamUid: "old-uid", hlsManifestUrl: "https://stream/x.m3u8", replacingShopifyVideoId: "v2", coverTimeSeconds: 3 });
    const { released } = await applyReadyShopifyVideo(admin, r, readyFile("v2"));
    expect(released).toEqual({ streamUids: ["old-uid"], shopifyFileIds: [] });
    expect(mocks.updateReelConfig.mock.calls[0][2]).toMatchObject({ coverTimeSeconds: 0, replacingShopifyVideoId: "" });
  });

  it("uses the MP4 as the stream URL when Shopify made no playlist", async () => {
    await applyReadyShopifyVideo(admin, reel({ shopifyVideoId: "v1" }), { ...readyFile("v1"), hls: null });
    expect(mocks.updateReelConfig.mock.calls[0][2].hlsManifestUrl).toBe("https://cdn.shopify.com/v.mp4");
  });
});

describe("applyReadyVideo (Stream)", () => {
  it("moving from Files to Stream clears the Shopify fields and releases the file", async () => {
    const r = reel({ shopifyVideoId: "v1", mp4Url: "m.mp4", hlsManifestUrl: "https://cdn.shopify.com/v.m3u8", replacingStreamUid: "new" });
    const { released } = await applyReadyVideo(admin, r, {
      uid: "new",
      state: "ready",
      readyToStream: true,
      duration: 9,
      thumbnail: "https://customer-x.cloudflarestream.com/new/thumbnails/thumbnail.jpg",
      meta: {},
      playback: { hls: "https://stream/new.m3u8", dash: null },
    });
    expect(mocks.updateReelConfig.mock.calls[0][2]).toMatchObject({ cloudflareStreamUid: "new", shopifyVideoId: "", mp4Url: "" });
    expect(released).toEqual({ streamUids: [], shopifyFileIds: ["v1"] });
  });
});

describe("healProcessingReels", () => {
  it("checks every waiting Shopify video in one query and applies the finished ones", async () => {
    const first = reel({ shopifyVideoId: "v1" }, "gid://shopify/Metaobject/1");
    const replacing = reel(
      { shopifyVideoId: "v0", hlsManifestUrl: "https://cdn.shopify.com/old.m3u8", replacingShopifyVideoId: "v2" },
      "gid://shopify/Metaobject/2",
    );
    const live = reel({ shopifyVideoId: "v9", hlsManifestUrl: "https://cdn.shopify.com/9.m3u8" }, "gid://shopify/Metaobject/3");
    mocks.getVideoFiles.mockResolvedValue(
      new Map([
        ["v1", readyFile("v1")],
        ["v2", { ...readyFile("v2"), state: "processing" }],
      ]),
    );
    const onReleased = vi.fn();

    const result = await healProcessingReels(admin, [first, replacing, live], 6, onReleased);

    expect(mocks.getVideoFiles).toHaveBeenCalledTimes(1);
    expect(mocks.getVideoFiles).toHaveBeenCalledWith(admin, ["v1", "v2"]);
    expect(result[0].config.hlsManifestUrl).toBe("https://cdn.shopify.com/v.m3u8");
    expect(result[1]).toBe(replacing);
    expect(result[2]).toBe(live);
    expect(onReleased).not.toHaveBeenCalled();
  });

  it("marks a failed or deleted upload as failed, releasing a failed file", async () => {
    const failed = reel({ shopifyVideoId: "v1" }, "gid://shopify/Metaobject/1");
    const deleted = reel({ shopifyVideoId: "v2" }, "gid://shopify/Metaobject/2");
    mocks.getVideoFiles.mockResolvedValue(
      new Map([
        ["v1", { ...readyFile("v1"), state: "failed", error: "Too long" }],
        ["v2", { ...readyFile("v2"), state: "missing" }],
      ]),
    );
    const onReleased = vi.fn();

    await healProcessingReels(admin, [failed, deleted], 6, onReleased);

    for (const call of mocks.updateReelConfig.mock.calls) {
      expect(call[2]).toMatchObject({ uploadFailedAt: expect.any(String), shopifyVideoId: "" });
    }
    expect(onReleased).toHaveBeenCalledWith({ streamUids: [], shopifyFileIds: ["v1"] });
  });

  it("handles both hosts in one pass and reports everything to release", async () => {
    const toShopify = reel(
      { cloudflareStreamUid: "s-old", hlsManifestUrl: "https://stream/old.m3u8", replacingShopifyVideoId: "v1" },
      "gid://shopify/Metaobject/1",
    );
    const onStream = reel({ cloudflareStreamUid: "s-new" }, "gid://shopify/Metaobject/2");
    mocks.getVideoFiles.mockResolvedValue(new Map([["v1", readyFile("v1")]]));
    mocks.getVideoDetails.mockResolvedValue({
      uid: "s-new",
      state: "ready",
      readyToStream: true,
      duration: 5,
      thumbnail: null,
      meta: {},
      playback: { hls: "https://stream/new.m3u8", dash: null },
    });
    const onReleased = vi.fn();

    await healProcessingReels(admin, [toShopify, onStream], 6, onReleased);

    expect(mocks.getVideoDetails).toHaveBeenCalledWith(expect.anything(), "s-new");
    expect(onReleased).toHaveBeenCalledWith({ streamUids: ["s-old"], shopifyFileIds: [] });
  });

  it("leaves reels as they are when Shopify can't be reached", async () => {
    const waiting = reel({ shopifyVideoId: "v1" });
    mocks.getVideoFiles.mockRejectedValue(new Error("timeout"));
    expect(await healProcessingReels(admin, [waiting])).toEqual([waiting]);
  });
});
