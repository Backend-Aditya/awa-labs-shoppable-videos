import prisma from "../db.server";
import { log } from "../lib/logger.server";
import { deleteStreamVideo, getCloudflareConfig } from "./cloudflare-stream.server";
import type { AdminGraphqlClient } from "./reel.server";
import { listReels } from "./reel.server";
import { deleteShopifyFiles } from "./shopify-files.server";
import type { ReleasedVideos } from "./reel-media.server";

// Bookkeeping for Cloudflare Stream videos. Stream bills per stored minute,
// so a video must be deleted once nothing uses it, but duplicated reels
// share one video, so "unused" means no reel in the shop still points at it.

export async function recordStreamAsset(shopId: string, uid: string): Promise<void> {
  await prisma.streamAsset.upsert({ where: { uid }, create: { uid, shopId }, update: {} });
}

async function deleteAsset(uid: string, context: Record<string, unknown>) {
  await deleteStreamVideo(getCloudflareConfig(), uid);
  await prisma.streamAsset.deleteMany({ where: { uid } });
  log.info("stream.asset_deleted", { uid, ...context });
}

// Deletes each uid that no remaining reel references. Never throws: a
// failed delete is logged and retried by the next release or erasure.
export async function releaseStreamAssets(
  admin: AdminGraphqlClient,
  shopId: string,
  uids: (string | undefined | null)[],
): Promise<void> {
  const candidates = [...new Set(uids.filter((u): u is string => Boolean(u)))];
  if (candidates.length === 0) return;
  try {
    const inUse = new Set(
      (await listReels(admin)).flatMap((r) => [r.config.cloudflareStreamUid, r.config.replacingStreamUid]).filter(Boolean),
    );
    for (const uid of candidates) {
      if (inUse.has(uid)) continue;
      try {
        await deleteAsset(uid, { shopId });
      } catch (error) {
        log.error("stream.asset_delete_failed", { shopId, uid }, error);
      }
    }
  } catch (error) {
    log.error("stream.release_failed", { shopId, uids: candidates }, error);
  }
}

// Shopify Files videos the app uploaded for reels, deleted the same way
// once no reel uses them (a duplicated reel shares its original's file).
// Files cost the merchant nothing, but leaving orphans clutters their
// Content > Files. Never throws.
export async function releaseShopifyVideos(
  admin: AdminGraphqlClient,
  shopId: string,
  ids: (string | undefined | null)[],
): Promise<void> {
  const candidates = [...new Set(ids.filter((id): id is string => Boolean(id)))];
  if (candidates.length === 0) return;
  try {
    const inUse = new Set(
      (await listReels(admin)).flatMap((r) => [r.config.shopifyVideoId, r.config.replacingShopifyVideoId]).filter(Boolean),
    );
    const unused = candidates.filter((id) => !inUse.has(id));
    if (unused.length === 0) return;
    await deleteShopifyFiles(admin, unused);
    log.info("files.video_deleted", { shopId, ids: unused });
  } catch (error) {
    log.error("files.release_failed", { shopId, ids: candidates }, error);
  }
}

// Both hosts at once: what healProcessingReels and the lifecycle hand back.
export async function releaseVideos(admin: AdminGraphqlClient, shopId: string, released: ReleasedVideos): Promise<void> {
  await releaseStreamAssets(admin, shopId, released.streamUids);
  await releaseShopifyVideos(admin, shopId, released.shopifyFileIds);
}

// Deletes a video the app just created but never attached to anything
// (e.g. an import that failed mid-way). No reference check needed.
export async function discardStreamAsset(shopId: string, uid: string): Promise<void> {
  try {
    await deleteAsset(uid, { shopId, reason: "discard" });
  } catch (error) {
    log.error("stream.asset_delete_failed", { shopId, uid }, error);
  }
}

// shop/redact: erase every video the shop ever uploaded. Returns how many
// couldn't be deleted (they stay recorded so a retry can finish the job).
export async function purgeShopStreamAssets(shopId: string): Promise<number> {
  const assets = await prisma.streamAsset.findMany({ where: { shopId } });
  let failed = 0;
  for (const asset of assets) {
    try {
      await deleteAsset(asset.uid, { shopId, reason: "shop_redact" });
    } catch (error) {
      failed += 1;
      log.error("stream.asset_delete_failed", { shopId, uid: asset.uid }, error);
    }
  }
  return failed;
}
