import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import {
  deleteReel,
  generateReelHandle,
  getReel,
  listReels,
  syncProductReelMetafields,
  updateReelConfig,
  upsertReel,
} from "../models/reel.server";
import type { AdminGraphqlClient, ReelConfig } from "../models/reel.server";
import { getOrCreateShop } from "../models/shop.server";
import { planFor } from "../models/plans";
import {
  discardStreamAsset,
  recordStreamAsset,
  releaseShopifyVideos,
  releaseStreamAssets,
} from "../models/stream-assets.server";
import { log } from "../lib/logger.server";
import {
  copyVideoFromUrl,
  createDirectUploadUrl,
  getCloudflareConfig,
  uploadBufferToDirectUploadUrl,
} from "../models/cloudflare-stream.server";
import { classifyImportLink } from "../models/video-link";
import { downloadSocialVideo, resolveSocialVideo, SocialImportError } from "../models/social-import.server";
import {
  canUseShopifyFiles,
  createStagedTarget,
  createVideoFile,
  isStagedResourceUrl,
  setVideoPreview,
} from "../models/shopify-files.server";
import { downloadVideo, transferToShopifyFiles, TransferError } from "../models/video-transfer.server";
import { HOST_LIMITS, shopifyAcceptsFile } from "../models/video-hosting";
import type { VideoHost } from "../models/video-hosting";

// JSON API behind the reels library's upload queue, the editor's "Replace
// video" and its cover picker. Browsers upload files straight to the host
// with a one-time target returned here, so large files never pass through
// this server; App Bridge's fetch adds the session token to these requests.
//
// Hosts (video-hosting.ts): `host: "shopify"` uploads to the store's Files,
// anything else (or no host, as older clients send) to Cloudflare Stream.
//
//   { intent: "create", host, file, title, published, productIds }
//       -> { reelId, host, uploadURL }            (cloudflare)
//       -> { reelId, host, target }                (shopify: then "finalize")
//   { intent: "finalize", reelId, resourceUrl, filename, replace } -> {}
//   { intent: "import", host, title, published, productIds, sourceUrl } -> { reelId, host }
//   { intent: "replace", reelId, host, file } -> { host, uploadURL | target }
//   { intent: "failed",  reelId } -> {}
//   { intent: "discard", reelId } -> {}
//   { intent: "cover-target", reelId, size } -> { target }
//   { intent: "cover", reelId, resourceUrl, coverTimeSeconds } -> { posterUrl }

type FileMeta = { name?: unknown; type?: unknown; size?: unknown };

type Body = {
  intent?: string;
  host?: string;
  file?: FileMeta;
  title?: string;
  published?: boolean;
  productIds?: unknown;
  sourceUrl?: string;
  reelId?: string;
  rightsConfirmed?: boolean;
  resourceUrl?: string;
  filename?: string;
  replace?: boolean;
  size?: number;
  coverTimeSeconds?: number;
};

// Shoppable videos are short; capping length bounds storage cost per upload.
const MAX_VIDEO_SECONDS = 600;
const MAX_COVER_BYTES = 10 * 1024 * 1024;
const GID = /^gid:\/\/shopify\/Metaobject\/\d+$/;

const json = (data: Record<string, unknown>, status = 200) => Response.json(data, { status });

// A file the chosen host can't take: reported to the merchant as is.
class UploadRejection extends Error {}

function cleanProductIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map(String).filter((id) => /^gid:\/\/shopify\/Product\/\d+$/.test(id)))].slice(0, 50);
}

function cleanFile(meta: FileMeta | undefined): { name: string; type: string; size: number } | null {
  if (!meta || typeof meta !== "object") return null;
  const size = Number(meta.size);
  if (!Number.isFinite(size) || size <= 0) return null;
  return { name: String(meta.name ?? "video.mp4").slice(0, 200), type: String(meta.type ?? "").slice(0, 100), size };
}

function mimeTypeFor(file: { name: string; type: string }): string {
  if (/^video\//i.test(file.type)) return file.type;
  if (/\.mov$/i.test(file.name)) return "video/quicktime";
  if (/\.webm$/i.test(file.name)) return "video/webm";
  return "video/mp4";
}

async function createReel(admin: AdminGraphqlClient, body: Body, source: ReelConfig["source"]) {
  const title = String(body.title ?? "").trim().slice(0, 120);
  const productIds = cleanProductIds(body.productIds);
  const reel = await upsertReel(admin, generateReelHandle(title || "reel"), title || "Untitled video", body.published !== false, {
    productIds,
    interactions: {},
    source,
  });
  if (productIds.length > 0) {
    await syncProductReelMetafields(admin, reel.id, [], productIds);
  }
  return { reel, productIds };
}

async function discardReel(admin: AdminGraphqlClient, reelId: string, productIds: string[]) {
  try {
    // Clear product references first so no product points at a deleted reel.
    if (productIds.length > 0) await syncProductReelMetafields(admin, reelId, productIds, []);
    await deleteReel(admin, reelId);
  } catch {
    // Best effort; the caller reports the original failure.
  }
}

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const shop = await getOrCreateShop(session.shop);
  let body: Body;
  try {
    body = (await request.json()) as Body;
  } catch {
    return json({ error: "Invalid request." }, 400);
  }

  // Shopify Files needs the write_files permission; until the merchant
  // approves it, Shopify-hosted uploads quietly go to Cloudflare instead.
  const filesReady = canUseShopifyFiles(session.scope);
  const requestedHost: VideoHost = body.host === "shopify" ? "shopify" : "cloudflare";
  const host: VideoHost = requestedHost === "shopify" && filesReady ? "shopify" : "cloudflare";

  // The upload target for a browser upload of `file` to `host`.
  const shopifyTarget = async (file: { name: string; type: string; size: number }) => {
    if (!shopifyAcceptsFile(file)) throw new UploadRejection("Shopify Files takes MP4, MOV and WebM videos.");
    if (file.size > HOST_LIMITS.shopify.maxBytes) throw new UploadRejection("Videos can be up to 1 GB on Shopify Files.");
    return createStagedTarget(admin, { resource: "VIDEO", filename: file.name, mimeType: mimeTypeFor(file), fileSize: file.size });
  };

  try {
    // Plan limit: new videos stop at the plan's reel count. Replacing a
    // video on an existing reel is always allowed.
    if (body.intent === "create" || body.intent === "import") {
      const plan = planFor(shop.plan);
      const existing = (await listReels(admin)).length;
      if (existing >= plan.reelLimit) {
        return json(
          {
            error: `Your ${plan.name} plan includes up to ${plan.reelLimit.toLocaleString()} videos. Upgrade your plan to add more.`,
            code: "plan_limit",
          },
          403,
        );
      }
    }

    if (body.intent === "create") {
      const file = cleanFile(body.file);
      if (host === "shopify") {
        if (!file) return json({ error: "Choose a video file to upload." }, 400);
        // Check the file before creating anything, so a rejection leaves no reel.
        if (!shopifyAcceptsFile(file) || file.size > HOST_LIMITS.shopify.maxBytes) {
          await shopifyTarget(file);
        }
      }
      const { reel, productIds } = await createReel(admin, body, { type: "upload" });
      try {
        if (host === "shopify") {
          const target = await shopifyTarget(file!);
          return json({ reelId: reel.id, host, target });
        }
        const { uid, uploadURL } = await createDirectUploadUrl(getCloudflareConfig(), MAX_VIDEO_SECONDS, {
          reelId: reel.id,
          shop: session.shop,
        });
        // Record the uid now, not only when the "ready" webhook arrives, so
        // the reel can self-heal from Stream if that webhook is missed.
        await recordStreamAsset(shop.id, uid);
        await updateReelConfig(admin, reel.id, { cloudflareStreamUid: uid });
        return json({ reelId: reel.id, host, uploadURL });
      } catch (error) {
        log.error("upload.create_failed", { shop: session.shop, reelId: reel.id, host }, error);
        await discardReel(admin, reel.id, productIds);
        if (error instanceof UploadRejection) return json({ error: error.message }, 400);
        return json({ error: "Uploads are temporarily unavailable. Try again in a few minutes." }, 502);
      }
    }

    // The browser finished uploading to Shopify's staged target: register
    // the file. Shopify transcodes it next; the page polls until it's ready.
    if (body.intent === "finalize") {
      const reelId = String(body.reelId ?? "");
      if (!GID.test(reelId)) return json({ error: "Video not found." }, 404);
      if (!isStagedResourceUrl(body.resourceUrl)) return json({ error: "Invalid upload." }, 400);
      const reel = await getReel(admin, reelId);
      if (!reel) return json({ error: "Video not found." }, 404);
      const videoId = await createVideoFile(admin, body.resourceUrl, {
        alt: reel.title,
        filename: typeof body.filename === "string" ? body.filename.slice(0, 200) : undefined,
      });
      // A replacement only goes live once ready; a first upload has nothing
      // else to show.
      const hasLiveVideo = Boolean(reel.config.hlsManifestUrl);
      if (body.replace === true && hasLiveVideo) {
        const superseded = reel.config.replacingShopifyVideoId;
        await updateReelConfig(admin, reelId, { replacingShopifyVideoId: videoId, replacingStreamUid: "", uploadFailedAt: "" });
        if (superseded) await releaseShopifyVideos(admin, shop.id, [superseded]);
        if (reel.config.replacingStreamUid) await releaseStreamAssets(admin, shop.id, [reel.config.replacingStreamUid]);
      } else {
        await updateReelConfig(admin, reelId, { shopifyVideoId: videoId, uploadFailedAt: "" });
      }
      return json({ host: "shopify" });
    }

    if (body.intent === "import") {
      if (body.rightsConfirmed !== true) {
        return json({ error: "Confirm you own this video or have permission to use it." }, 400);
      }
      const sourceUrl = String(body.sourceUrl ?? "").trim().slice(0, 2048);
      const link = classifyImportLink(sourceUrl);
      if (link.kind === "empty") return json({ error: "Paste a link to the video." }, 400);
      if (link.kind === "invalid") return json({ error: link.error }, 400);

      // A video file (or Dropbox) link.
      if (link.kind === "file") {
        const { reel, productIds } = await createReel(admin, body, { type: "link", originalUrl: sourceUrl });
        try {
          if (host === "shopify") {
            const video = await downloadVideo(link.url, { fallbackName: `${reel.handle}.mp4` });
            const videoId = await transferToShopifyFiles(admin, video, reel.title);
            await updateReelConfig(admin, reel.id, { shopifyVideoId: videoId });
            return json({ reelId: reel.id, host });
          }
          // Cloudflare fetches it directly.
          const { uid } = await copyVideoFromUrl(getCloudflareConfig(), link.url, {
            reelId: reel.id,
            shop: session.shop,
            name: reel.title,
          });
          await recordStreamAsset(shop.id, uid);
          await updateReelConfig(admin, reel.id, { cloudflareStreamUid: uid });
          return json({ reelId: reel.id, host });
        } catch (e) {
          log.warn("upload.link_import_failed", { shop: session.shop, reelId: reel.id, source: link.source, host }, e);
          await discardReel(admin, reel.id, productIds);
          return json(
            {
              error:
                e instanceof TransferError
                  ? e.message
                  : "We couldn't import that link. Check that it opens or downloads the video file directly, then try again.",
            },
            502,
          );
        }
      }

      // An Instagram or TikTok post. Look the video up before creating
      // anything, so a private or photo-only post leaves no trace.
      const platformName = link.platform === "instagram" ? "Instagram" : "TikTok";
      let resolved;
      try {
        resolved = await resolveSocialVideo(link.platform, sourceUrl);
      } catch (e) {
        log.warn("upload.social_resolve_failed", { shop: session.shop, platform: link.platform }, e);
        const message =
          e instanceof SocialImportError ? e.message : `Couldn't read that ${platformName} post. Try again in a minute.`;
        return json({ error: message }, 502);
      }

      const title = String(body.title ?? "").trim() || resolved.title || `${platformName} video`;
      const { reel, productIds } = await createReel(
        admin,
        { ...body, title },
        { type: link.platform, originalUrl: sourceUrl },
      );
      let createdUid: string | null = null;
      try {
        if (host === "shopify") {
          const video = await downloadVideo(resolved.videoUrl, {
            headers: resolved.downloadHeaders,
            fallbackName: `${reel.handle}.mp4`,
          });
          const videoId = await transferToShopifyFiles(admin, video, reel.title);
          await updateReelConfig(admin, reel.id, { shopifyVideoId: videoId });
          return json({ reelId: reel.id, host });
        }
        const meta = { reelId: reel.id, shop: session.shop, name: reel.title };
        if (!resolved.downloadHeaders) {
          // Publicly fetchable (Instagram's signed CDN link): Cloudflare
          // downloads it, nothing passes through this server.
          createdUid = (await copyVideoFromUrl(getCloudflareConfig(), resolved.videoUrl, meta)).uid;
          await recordStreamAsset(shop.id, createdUid);
        } else {
          // Needs the page's cookies (TikTok): fetch it here, hand it on.
          const video = await downloadSocialVideo(resolved);
          const { uid, uploadURL } = await createDirectUploadUrl(getCloudflareConfig(), MAX_VIDEO_SECONDS, meta);
          createdUid = uid;
          await recordStreamAsset(shop.id, uid);
          await uploadBufferToDirectUploadUrl(uploadURL, video, `${reel.handle}.mp4`);
        }
        await updateReelConfig(admin, reel.id, { cloudflareStreamUid: createdUid });
        return json({ reelId: reel.id, host });
      } catch (e) {
        log.warn("upload.import_failed", { shop: session.shop, reelId: reel.id, platform: link.platform, host }, e);
        await discardReel(admin, reel.id, productIds);
        if (createdUid) await discardStreamAsset(shop.id, createdUid);
        const message =
          e instanceof SocialImportError || e instanceof TransferError
            ? e.message
            : "Couldn't import that video. Try again or upload the file instead.";
        return json({ error: message }, 502);
      }
    }

    if (body.intent === "replace") {
      const reelId = String(body.reelId ?? "");
      if (!GID.test(reelId) || !(await getReel(admin, reelId))) return json({ error: "Video not found." }, 404);
      if (host === "shopify") {
        const file = cleanFile(body.file);
        if (!file) return json({ error: "Choose a video file to upload." }, 400);
        // Nothing changes on the reel until the upload is finalized.
        return json({ host, target: await shopifyTarget(file) });
      }
      const { uid, uploadURL } = await createDirectUploadUrl(getCloudflareConfig(), MAX_VIDEO_SECONDS, {
        reelId,
        shop: session.shop,
      });
      await recordStreamAsset(shop.id, uid);
      await updateReelConfig(admin, reelId, { replacingStreamUid: uid, uploadFailedAt: "" });
      return json({ host, uploadURL });
    }

    if (body.intent === "discard") {
      const reelId = String(body.reelId ?? "");
      if (!GID.test(reelId)) return json({ error: "Video not found." }, 404);
      const reel = await getReel(admin, reelId);
      if (!reel) return json({});
      // Only ever for a reel whose first upload never arrived.
      if (reel.config.hlsManifestUrl) return json({ error: "This video already has footage." }, 409);
      await discardReel(admin, reel.id, reel.config.productIds);
      if (reel.config.cloudflareStreamUid) await discardStreamAsset(shop.id, reel.config.cloudflareStreamUid);
      if (reel.config.shopifyVideoId) await releaseShopifyVideos(admin, shop.id, [reel.config.shopifyVideoId]);
      return json({});
    }

    if (body.intent === "failed") {
      const reelId = String(body.reelId ?? "");
      if (!GID.test(reelId)) return json({ error: "Video not found." }, 404);
      const reel = await getReel(admin, reelId);
      if (!reel) return json({ error: "Video not found." }, 404);
      // The video that failed: a pending replacement, or a first upload that
      // never became playable.
      const live = Boolean(reel.config.hlsManifestUrl);
      const failedUid = reel.config.replacingStreamUid || (!live ? reel.config.cloudflareStreamUid : "");
      const failedFile = reel.config.replacingShopifyVideoId || (!live ? reel.config.shopifyVideoId : "");
      await updateReelConfig(admin, reelId, {
        uploadFailedAt: new Date().toISOString(),
        replacingStreamUid: "",
        replacingShopifyVideoId: "",
        // Unhook a first upload that never played so it can be deleted.
        ...(failedUid && failedUid === reel.config.cloudflareStreamUid ? { cloudflareStreamUid: "" } : {}),
        ...(failedFile && failedFile === reel.config.shopifyVideoId ? { shopifyVideoId: "" } : {}),
      });
      if (failedUid) await releaseStreamAssets(admin, shop.id, [failedUid]);
      if (failedFile) await releaseShopifyVideos(admin, shop.id, [failedFile]);
      return json({});
    }

    // Cover frames for Shopify videos: the editor captures the chosen frame
    // in the browser, uploads it here, and it becomes the video's preview
    // image (so Content > Files shows the same cover).
    if (body.intent === "cover-target") {
      const size = Number(body.size);
      if (!Number.isFinite(size) || size <= 0 || size > MAX_COVER_BYTES) return json({ error: "Invalid image." }, 400);
      if (!filesReady) return json({ error: "Approve the app's Files permission to change this cover." }, 403);
      const target = await createStagedTarget(admin, { resource: "IMAGE", filename: "cover.jpg", mimeType: "image/jpeg", fileSize: size });
      return json({ target });
    }

    if (body.intent === "cover") {
      const reelId = String(body.reelId ?? "");
      if (!GID.test(reelId)) return json({ error: "Video not found." }, 404);
      if (!isStagedResourceUrl(body.resourceUrl)) return json({ error: "Invalid upload." }, 400);
      const reel = await getReel(admin, reelId);
      if (!reel?.config.shopifyVideoId) return json({ error: "Video not found." }, 404);
      const duration = reel.config.durationSeconds ?? 0;
      const seconds =
        typeof body.coverTimeSeconds === "number" && Number.isFinite(body.coverTimeSeconds)
          ? Math.min(Math.max(body.coverTimeSeconds, 0), Math.max(duration - 0.1, 0))
          : 0;
      const posterUrl = await setVideoPreview(admin, reel.config.shopifyVideoId, body.resourceUrl, reel.config.posterUrl ?? null);
      await updateReelConfig(admin, reelId, { coverTimeSeconds: seconds, ...(posterUrl ? { posterUrl } : {}) });
      return json({ posterUrl });
    }

    return json({ error: "Unknown request." }, 400);
  } catch (e) {
    if (e instanceof Response) throw e;
    if (e instanceof UploadRejection) return json({ error: e.message }, 400);
    log.error("upload.unexpected_error", { shop: session.shop, intent: body.intent, host }, e);
    return json({ error: "Something went wrong. Please try again." }, 500);
  }
};
