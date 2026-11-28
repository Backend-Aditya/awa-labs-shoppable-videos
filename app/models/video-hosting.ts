// Where a reel's video lives. Two hosts, chosen per upload:
//
// - "shopify": the store's own Files (Content > Files). Free, no per-minute
//   cost, served from Shopify's CDN as HLS plus MP4 renditions, and the
//   merchant keeps the file if they uninstall. Shopify takes MP4, MOV and
//   WebM up to 1 GB.
// - "cloudflare": Cloudflare Stream. Takes more formats and gives frame-
//   accurate cover images and animated hover previews from URL tweaks.
//
// Client-safe: the upload dialog, the editor and the server all read these.
import type { ReelConfig } from "./reel.server";

export type VideoHost = "shopify" | "cloudflare";

export const DEFAULT_VIDEO_HOST: VideoHost = "shopify";

const MB = 1024 * 1024;

export const HOST_LIMITS: Record<VideoHost, { maxBytes: number; maxLabel: string }> = {
  shopify: { maxBytes: 1024 * MB, maxLabel: "1 GB" },
  // Stream's basic (single POST) direct upload stops at 200 MB.
  cloudflare: { maxBytes: 200 * MB, maxLabel: "200 MB" },
};

// Shown in the upload and import dialogs, next to each choice.
export const HOST_INFO: Record<VideoHost, { name: string; tagline: string; features: string[] }> = {
  shopify: {
    name: "Shopify Files",
    tagline: "Free, stored in your store",
    features: [
      "No storage or streaming fees",
      "HD streaming from Shopify's CDN",
      "Up to 1 GB · MP4, MOV, WebM",
      "Kept in Content > Files if you uninstall",
    ],
  },
  cloudflare: {
    name: "Cloudflare Stream",
    tagline: "Video platform, more formats",
    features: [
      "Adaptive streaming built for video",
      "Animated hover previews in the app",
      "Up to 200 MB · MKV, AVI and more",
      "Removed when you delete the video",
    ],
  },
};

const SHOPIFY_TYPES = /^video\/(mp4|quicktime|webm)$/i;
const SHOPIFY_EXTENSIONS = /\.(mp4|m4v|mov|webm)$/i;

// Shopify transcodes MP4, MOV and WebM only. Windows often reports no MIME
// type for .mov, so the extension decides when the type is empty.
export function shopifyAcceptsFile(file: { name: string; type: string }): boolean {
  return file.type ? SHOPIFY_TYPES.test(file.type) || SHOPIFY_EXTENSIONS.test(file.name) : SHOPIFY_EXTENSIONS.test(file.name);
}

// The host a file actually goes to: the chosen one, unless the file can't
// go there and the other host can take it. `note` explains a switch.
export function hostForFile(
  file: { name: string; type: string; size: number },
  chosen: VideoHost,
): { host: VideoHost; note?: string; error?: string } {
  if (chosen === "shopify") {
    if (!shopifyAcceptsFile(file)) {
      if (file.size > HOST_LIMITS.cloudflare.maxBytes) {
        return { host: "shopify", error: "Convert to MP4 to upload: Shopify takes MP4, MOV and WebM." };
      }
      return { host: "cloudflare", note: "Goes to Cloudflare Stream: Shopify takes MP4, MOV and WebM." };
    }
    if (file.size > HOST_LIMITS.shopify.maxBytes) return { host: "shopify", error: "Larger than 1 GB." };
    return { host: "shopify" };
  }
  if (file.size > HOST_LIMITS.cloudflare.maxBytes) {
    if (shopifyAcceptsFile(file) && file.size <= HOST_LIMITS.shopify.maxBytes) {
      return { host: "shopify", note: "Goes to Shopify Files: Cloudflare uploads stop at 200 MB." };
    }
    return { host: "cloudflare", error: "Larger than 200 MB." };
  }
  return { host: "cloudflare" };
}

type HostFields = Pick<
  ReelConfig,
  "cloudflareStreamUid" | "replacingStreamUid" | "shopifyVideoId" | "replacingShopifyVideoId"
>;

// The host of the video the reel plays (or will play, for a first upload).
export function videoHostOf(config: HostFields): VideoHost | null {
  if (config.shopifyVideoId) return "shopify";
  if (config.cloudflareStreamUid) return "cloudflare";
  return null;
}

// A replacement upload is processing; the current video stays live.
export function isReplacing(config: HostFields): boolean {
  return Boolean(config.replacingStreamUid || config.replacingShopifyVideoId);
}

export function hasVideo(config: HostFields): boolean {
  return Boolean(config.shopifyVideoId || config.cloudflareStreamUid);
}

export const SHOPIFY_VIDEO_GID = /^gid:\/\/shopify\/Video\/\d+$/;
