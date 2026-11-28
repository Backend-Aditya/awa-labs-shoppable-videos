import type { ReelConfig } from "./reel.server";
import { hasVideo } from "./video-hosting";

export type ReelStatus = "draft" | "processing" | "failed" | "ready";

// A replacement upload in progress doesn't change the status: the existing
// video is still live. Callers that care check isReplacing (video-hosting).
export function deriveReelStatus(config: ReelConfig): ReelStatus {
  if (config.hlsManifestUrl) return "ready";
  // Checked before the id: a failed upload usually already has one.
  if (config.uploadFailedAt) return "failed";
  if (hasVideo(config)) return "processing";
  return "draft";
}
