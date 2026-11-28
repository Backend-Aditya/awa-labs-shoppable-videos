import type { AdminGraphqlClient, Reel } from "./reel.server";
import { updateReelConfig } from "./reel.server";
import { getCloudflareConfig, getVideoDetails } from "./cloudflare-stream.server";
import type { VideoDetails } from "./cloudflare-stream.server";
import { getVideoFiles } from "./shopify-files.server";
import type { ShopifyVideoDetails } from "./shopify-files.server";
import { posterAt } from "./reel-media";
import { log } from "../lib/logger.server";

// Videos a reel stopped using: the caller releases them (deletes them once
// no other reel shares them) so nothing is left behind on either host.
export interface ReleasedVideos {
  streamUids: string[];
  shopifyFileIds: string[];
}

export const noneReleased = (): ReleasedVideos => ({ streamUids: [], shopifyFileIds: [] });

// Writes a finished Cloudflare Stream video onto its reel: playback URLs,
// duration, and a poster at the merchant's chosen cover frame. Shared by
// the Stream webhook and the loaders' self-heal below, so both produce the
// same result. If the reel was on Shopify Files before (a replacement that
// moved hosts), the Shopify fields are cleared and that file is released.
export async function applyReadyVideo(
  admin: AdminGraphqlClient,
  reel: Reel,
  details: VideoDetails,
): Promise<{ reel: Reel; released: ReleasedVideos }> {
  const previous = reel.config.cloudflareStreamUid;
  const previousShopify = reel.config.shopifyVideoId;
  const updated = await updateReelConfig(admin, reel.id, {
    cloudflareStreamUid: details.uid,
    posterUrl: details.thumbnail ? posterAt(details.thumbnail, reel.config.coverTimeSeconds) : undefined,
    durationSeconds: details.duration ?? undefined,
    hlsManifestUrl: details.playback.hls ?? undefined,
    dashManifestUrl: details.playback.dash ?? undefined,
    uploadedAt:
      previous === details.uid && reel.config.uploadedAt ? reel.config.uploadedAt : new Date().toISOString(),
    // A replacement finished: it's now the live video.
    replacingStreamUid: "",
    replacingShopifyVideoId: "",
    shopifyVideoId: "",
    mp4Url: "",
    uploadFailedAt: "",
  });
  const released = noneReleased();
  if (previous && previous !== details.uid) released.streamUids.push(previous);
  if (previousShopify) released.shopifyFileIds.push(previousShopify);
  if (reel.config.replacingShopifyVideoId) released.shopifyFileIds.push(reel.config.replacingShopifyVideoId);
  return { reel: updated, released };
}

// The Shopify counterpart: a Files video finished transcoding. Its preview
// image is the cover (set from the editor's frame picker, see
// setVideoPreview), so posterUrl is taken as is.
export async function applyReadyShopifyVideo(
  admin: AdminGraphqlClient,
  reel: Reel,
  details: ShopifyVideoDetails,
): Promise<{ reel: Reel; released: ReleasedVideos }> {
  const previous = reel.config.shopifyVideoId;
  const previousStream = reel.config.cloudflareStreamUid;
  const sameVideo = previous === details.id;
  const updated = await updateReelConfig(admin, reel.id, {
    shopifyVideoId: details.id,
    posterUrl: details.poster ?? undefined,
    durationSeconds: details.durationSeconds ?? undefined,
    // Every reel needs an HLS URL to show on the storefront (blocks check
    // it); MP4 plays through the same path when Shopify made no playlist.
    hlsManifestUrl: details.hls ?? details.mp4 ?? undefined,
    mp4Url: details.mp4 ?? "",
    dashManifestUrl: "",
    // A new video starts from its own first frame.
    coverTimeSeconds: sameVideo ? reel.config.coverTimeSeconds : 0,
    uploadedAt: sameVideo && reel.config.uploadedAt ? reel.config.uploadedAt : new Date().toISOString(),
    replacingShopifyVideoId: "",
    replacingStreamUid: "",
    cloudflareStreamUid: "",
    uploadFailedAt: "",
  });
  const released = noneReleased();
  if (previous && !sameVideo) released.shopifyFileIds.push(previous);
  if (previousStream) released.streamUids.push(previousStream);
  if (reel.config.replacingStreamUid) released.streamUids.push(reel.config.replacingStreamUid);
  return { reel: updated, released };
}

// The video a reel is waiting on: a replacement, or a first upload that
// isn't playable yet.
function waitingOn(reel: Reel): { host: "shopify" | "cloudflare"; id: string } | null {
  const c = reel.config;
  if (c.uploadFailedAt && !c.replacingStreamUid && !c.replacingShopifyVideoId) return null;
  if (c.replacingShopifyVideoId) return { host: "shopify", id: c.replacingShopifyVideoId };
  if (c.replacingStreamUid) return { host: "cloudflare", id: c.replacingStreamUid };
  if (c.hlsManifestUrl) return null;
  if (c.shopifyVideoId) return { host: "shopify", id: c.shopifyVideoId };
  if (c.cloudflareStreamUid) return { host: "cloudflare", id: c.cloudflareStreamUid };
  return null;
}

// Marks a reel's pending upload as failed. A first upload that never played
// is unhooked so the reel can be deleted or retried; a replacement is
// dropped and the current video stays live.
async function markFailed(admin: AdminGraphqlClient, reel: Reel, host: "shopify" | "cloudflare") {
  const isFirstUpload = !reel.config.replacingStreamUid && !reel.config.replacingShopifyVideoId;
  return updateReelConfig(admin, reel.id, {
    uploadFailedAt: new Date().toISOString(),
    replacingStreamUid: "",
    replacingShopifyVideoId: "",
    ...(isFirstUpload ? (host === "shopify" ? { shopifyVideoId: "" } : { cloudflareStreamUid: "" }) : {}),
  });
}

// Neither host is guaranteed to tell us when a video is ready (Stream's
// webhook can be missed; Shopify has no file webhook at all). Rather than
// leave a reel stuck on "Processing", ask the host directly for reels that
// are still waiting and apply any that finished. Errors are swallowed per
// reel: this is a best-effort catch-up, never a reason to fail the page.
export async function healProcessingReels(
  admin: AdminGraphqlClient,
  reels: Reel[],
  maxChecks = 6,
  onReleased?: (released: ReleasedVideos) => Promise<void>,
): Promise<Reel[]> {
  const waiting = reels
    .map((reel) => ({ reel, target: waitingOn(reel) }))
    .filter((w): w is { reel: Reel; target: NonNullable<ReturnType<typeof waitingOn>> } => w.target !== null)
    .slice(0, maxChecks);
  if (waiting.length === 0) return reels;

  const updated = new Map<string, Reel>();
  const released = noneReleased();
  const collect = (r: ReleasedVideos) => {
    released.streamUids.push(...r.streamUids);
    released.shopifyFileIds.push(...r.shopifyFileIds);
  };

  // Shopify: one query for every waiting video.
  const shopifyWaiting = waiting.filter((w) => w.target.host === "shopify");
  if (shopifyWaiting.length) {
    try {
      const files = await getVideoFiles(admin, shopifyWaiting.map((w) => w.target.id));
      await Promise.all(
        shopifyWaiting.map(async ({ reel, target }) => {
          const details = files.get(target.id);
          try {
            if (details?.state === "ready") {
              const result = await applyReadyShopifyVideo(admin, reel, details);
              updated.set(reel.id, result.reel);
              collect(result.released);
            } else if (details?.state === "failed" || details?.state === "missing") {
              if (details.state === "failed") released.shopifyFileIds.push(target.id);
              updated.set(reel.id, await markFailed(admin, reel, "shopify"));
            }
          } catch (error) {
            log.warn("files.heal_apply_failed", { reelId: reel.id, id: target.id }, error);
          }
        }),
      );
    } catch (error) {
      log.warn("files.heal_check_failed", { count: shopifyWaiting.length }, error);
    }
  }

  const streamWaiting = waiting.filter((w) => w.target.host === "cloudflare");
  if (streamWaiting.length) {
    let config;
    try {
      config = getCloudflareConfig();
    } catch {
      config = null;
    }
    if (config) {
      await Promise.all(
        streamWaiting.map(async ({ reel, target }) => {
          try {
            const details = await getVideoDetails(config, target.id);
            if (details.state === "ready" && details.playback.hls) {
              const result = await applyReadyVideo(admin, reel, details);
              updated.set(reel.id, result.reel);
              collect(result.released);
            } else if (details.state === "error") {
              released.streamUids.push(target.id);
              updated.set(reel.id, await markFailed(admin, reel, "cloudflare"));
            }
          } catch (error) {
            // Leave it for the next page load or the webhook.
            log.warn("stream.heal_check_failed", { reelId: reel.id, uid: target.id }, error);
          }
        }),
      );
    }
  }

  if ((released.streamUids.length || released.shopifyFileIds.length) && onReleased) await onReleased(released);
  return reels.map((r) => updated.get(r.id) ?? r);
}
