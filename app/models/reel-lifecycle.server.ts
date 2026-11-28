import type { AdminGraphqlClient, Reel } from "./reel.server";
import { deleteReel, syncProductReelMetafields } from "./reel.server";
import { removeReelFromWidgets } from "./widget.server";
import { releaseVideos } from "./stream-assets.server";

// Deletes a reel and every reference to it: tagged products' `reels`
// metafields first (so no product points at a missing metaobject), then the
// reel, then any widget that showed it.
export async function deleteReelEverywhere(
  admin: AdminGraphqlClient,
  shopId: string,
  reel: Reel,
): Promise<void> {
  if (reel.config.productIds.length > 0) {
    await syncProductReelMetafields(admin, reel.id, reel.config.productIds, []);
  }
  await deleteReel(admin, reel.id);
  await removeReelFromWidgets(admin, shopId, reel.id);
  // Last: the reel is gone, so its video is only kept if a duplicate of
  // this reel still uses it.
  await releaseVideos(admin, shopId, {
    streamUids: [reel.config.cloudflareStreamUid, reel.config.replacingStreamUid].filter((id): id is string => Boolean(id)),
    shopifyFileIds: [reel.config.shopifyVideoId, reel.config.replacingShopifyVideoId].filter((id): id is string => Boolean(id)),
  });
}
