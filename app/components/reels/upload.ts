// Client side of the upload flow: ask app.reels.upload for a one-time
// target on the chosen host, then send the file straight there with XHR so
// there's real progress. fetch() to our own origin goes through App
// Bridge, which attaches the session token.
//
// - Cloudflare Stream: one POST of the file to a direct-upload URL.
// - Shopify Files: a POST of the staged target's form fields plus the
//   file, then "finalize" so the app registers it in the store's Files.
import { DEFAULT_VIDEO_HOST, HOST_LIMITS, hostForFile } from "../../models/video-hosting";
import type { VideoHost } from "../../models/video-hosting";

const ENDPOINT = "/app/reels/upload";

// The most any host takes (Shopify Files); each host's own cap is checked
// in planUpload.
export const MAX_UPLOAD_BYTES = HOST_LIMITS.shopify.maxBytes;

type StagedTarget = { url: string; resourceUrl: string; parameters: { name: string; value: string }[] };
type ApiResult = {
  error?: string;
  reelId?: string;
  uploadURL?: string;
  host?: VideoHost;
  target?: StagedTarget;
  posterUrl?: string | null;
};

async function call(body: Record<string, unknown>): Promise<ApiResult> {
  const response = await fetch(ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
  });
  let data: ApiResult = {};
  try {
    data = (await response.json()) as ApiResult;
  } catch {
    // Non-JSON (e.g. an auth redirect), handled below.
  }
  if (!response.ok || data.error) {
    throw new Error(data.error ?? "Something went wrong. Please try again.");
  }
  return data;
}

function post(url: string, body: FormData, onProgress: (ratio: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(event.loaded / event.total);
    };
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error("Upload failed.")));
    xhr.onerror = () => reject(new Error("The upload failed. Check your connection and try again."));
    xhr.send(body);
  });
}

function sendToCloudflare(uploadURL: string, file: Blob, onProgress: (ratio: number) => void): Promise<void> {
  const body = new FormData();
  body.append("file", file);
  return post(uploadURL, body, onProgress);
}

// Staged targets are signed form posts: every parameter first, file last.
function sendToShopify(target: StagedTarget, file: Blob, filename: string, onProgress: (ratio: number) => void): Promise<void> {
  const body = new FormData();
  for (const { name, value } of target.parameters) body.append(name, value);
  body.append("file", file, filename);
  return post(target.url, body, onProgress);
}

const fileMeta = (file: File) => ({ name: file.name, type: file.type, size: file.size });

export function titleFromFilename(name: string): string {
  const base = name.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  return base ? base.charAt(0).toUpperCase() + base.slice(1) : "Untitled video";
}

const VIDEO_EXTENSIONS = /\.(mp4|m4v|mov|webm|mkv|avi|wmv|mpe?g|3gp|ogv)$/i;

// Some systems (notably Windows for .mov/.mkv) report an empty MIME type,
// so fall back to the file extension.
export function isVideoFile(file: File): boolean {
  return file.type.startsWith("video/") || (!file.type && VIDEO_EXTENSIONS.test(file.name));
}

// Where a file will go given the merchant's choice, and why if that
// differs; or why it can't be uploaded at all.
export function planUpload(file: File, chosen: VideoHost = DEFAULT_VIDEO_HOST): { host: VideoHost; note?: string; error?: string } {
  if (!isVideoFile(file)) return { host: chosen, error: "Not a video file." };
  return hostForFile({ name: file.name ?? "", type: file.type ?? "", size: file.size }, chosen);
}

export function validateVideoFile(file: File, chosen: VideoHost = DEFAULT_VIDEO_HOST): string | null {
  return planUpload(file, chosen).error ?? null;
}

export async function uploadNewReel(
  file: File,
  options: { title: string; published: boolean; productIds: string[]; host?: VideoHost },
  onProgress: (ratio: number) => void,
): Promise<string> {
  const { host, ...rest } = options;
  const result = await call({ intent: "create", ...rest, ...(host ? { host, file: fileMeta(file) } : {}) });
  const { reelId } = result;
  if (!reelId || (!result.uploadURL && !result.target)) throw new Error("Upload couldn't start.");
  try {
    if (result.target) {
      await sendToShopify(result.target, file, file.name, onProgress);
      await call({ intent: "finalize", reelId, resourceUrl: result.target.resourceUrl, filename: file.name });
    } else {
      await sendToCloudflare(result.uploadURL!, file, onProgress);
    }
  } catch (error) {
    // Nothing usable was uploaded: remove the new reel (and its empty
    // video) so a retry doesn't leave a trail of "Failed" tiles.
    await discardFailedUpload(reelId);
    throw error;
  }
  return reelId;
}

export async function discardFailedUpload(reelId: string): Promise<void> {
  await call({ intent: "discard", reelId }).catch(() => {});
}

export async function importReel(options: {
  title: string;
  published: boolean;
  productIds: string[];
  sourceUrl: string;
  host?: VideoHost;
}): Promise<string> {
  const { reelId } = await call({ intent: "import", ...options, rightsConfirmed: true });
  if (!reelId) throw new Error("Import failed.");
  return reelId;
}

// The current video stays live until the new one is ready, on either host.
export async function replaceReelVideo(
  reelId: string,
  file: File,
  onProgress: (ratio: number) => void,
  host?: VideoHost,
): Promise<void> {
  const result = await call({ intent: "replace", reelId, ...(host ? { host, file: fileMeta(file) } : {}) });
  if (!result.uploadURL && !result.target) throw new Error("Upload couldn't start.");
  try {
    if (result.target) {
      await sendToShopify(result.target, file, file.name, onProgress);
      await call({ intent: "finalize", reelId, resourceUrl: result.target.resourceUrl, filename: file.name, replace: true });
    } else {
      await sendToCloudflare(result.uploadURL!, file, onProgress);
    }
  } catch (error) {
    await call({ intent: "failed", reelId }).catch(() => {});
    throw error;
  }
}

// A cover frame for a Shopify-hosted video: becomes its preview image.
// Returns the new poster URL, or null while Shopify is still processing it.
export async function uploadCoverFrame(reelId: string, image: Blob, coverTimeSeconds: number): Promise<string | null> {
  const { target } = await call({ intent: "cover-target", reelId, size: image.size });
  if (!target) throw new Error("Couldn't save the cover.");
  await sendToShopify(target, image, "cover.jpg", () => {});
  const { posterUrl } = await call({ intent: "cover", reelId, resourceUrl: target.resourceUrl, coverTimeSeconds });
  return posterUrl ?? null;
}
