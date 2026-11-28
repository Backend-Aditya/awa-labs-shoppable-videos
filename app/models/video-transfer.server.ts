// Moves a video from a link into Shopify Files. Shopify only takes videos
// through a staged upload (fileCreate won't fetch a video URL itself), so
// for imports this server downloads the video and streams it on: it never
// sits in memory whole unless the source hides its size.
//
// The link comes from a merchant, so every hop (redirects included) must
// resolve to a public address: this server is inside Fly's private
// network and must not be talked into fetching from it.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { AdminGraphqlClient } from "./reel.server";
import { createStagedTarget, createVideoFile, uploadToStagedTarget } from "./shopify-files.server";
import { HOST_LIMITS } from "./video-hosting";

export class TransferError extends Error {}

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const TIMEOUT_MS = 180_000;
const MAX_REDIRECTS = 5;
// Without a Content-Length the body has to be buffered to learn its size.
const MAX_UNSIZED_BYTES = 200 * 1024 * 1024;

function isPrivateAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) {
    const [a, b] = address.split(".").map(Number);
    return (
      a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19)) || a >= 224
    );
  }
  if (version === 6) {
    const lower = address.toLowerCase();
    if (lower === "::" || lower === "::1") return true;
    const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateAddress(mapped[1]);
    // Unique-local (fc00::/7, incl. Fly's fdaa:), link-local, multicast.
    return /^(f[cd]|fe[89ab]|ff)/.test(lower);
  }
  return true;
}

export async function assertPublicUrl(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new TransferError("That link isn't valid.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new TransferError("That link isn't a web link.");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host) ? [host] : (await lookup(host, { all: true }).catch(() => [])).map((a) => a.address);
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
    throw new TransferError("That link isn't publicly reachable. Paste a public link to the video.");
  }
  return url;
}

export interface DownloadedVideo {
  body: { stream: ReadableStream<Uint8Array>; size: number } | Uint8Array;
  size: number;
  mimeType: string;
  filename: string;
}

function filenameFrom(url: URL, fallback: string): string {
  const last = decodeURIComponent(url.pathname.split("/").pop() ?? "");
  return /\.(mp4|m4v|mov|webm)$/i.test(last) ? last : fallback;
}

function mimeFor(type: string, filename: string): string {
  if (/^video\/(mp4|quicktime|webm)/i.test(type)) return type.split(";")[0].trim();
  if (/\.mov$/i.test(filename)) return "video/quicktime";
  if (/\.webm$/i.test(filename)) return "video/webm";
  return "video/mp4";
}

export async function downloadVideo(
  raw: string,
  options: { headers?: Record<string, string> | null; fallbackName: string; fetchImpl?: typeof fetch },
): Promise<DownloadedVideo> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    let url = await assertPublicUrl(raw);
    let response: Response | null = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      response = await fetchImpl(url.toString(), {
        headers: options.headers ?? { "user-agent": USER_AGENT },
        redirect: "manual",
        signal: controller.signal,
      }).catch(() => {
        throw new TransferError("Couldn't download the video. Check the link opens and try again.");
      });
      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location) {
        await response.body?.cancel().catch(() => {});
        url = await assertPublicUrl(new URL(location, url).toString());
        continue;
      }
      break;
    }
    if (!response || !response.ok || !response.body) {
      throw new TransferError("Couldn't download the video. Check that the link opens or downloads the video file.");
    }
    const type = response.headers.get("content-type") ?? "";
    if (type && !/^(video\/|application\/octet-stream|binary\/)/i.test(type)) {
      await response.body.cancel().catch(() => {});
      throw new TransferError("That link opens a web page, not a video file.");
    }
    const filename = filenameFrom(url, options.fallbackName);
    const mimeType = mimeFor(type, filename);
    const declared = Number(response.headers.get("content-length") ?? 0);
    if (declared > HOST_LIMITS.shopify.maxBytes) {
      await response.body.cancel().catch(() => {});
      throw new TransferError("That video is larger than 1 GB.");
    }
    if (declared > 0) {
      return { body: { stream: response.body, size: declared }, size: declared, mimeType, filename };
    }
    // No size given: read it in, within a cap.
    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_UNSIZED_BYTES) {
        await reader.cancel().catch(() => {});
        throw new TransferError("That video is too large to import from this link. Upload the file instead.");
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { body: bytes, size: total, mimeType, filename };
  } finally {
    clearTimeout(timer);
  }
}

// Download, stage, register: returns the new Video's gid (processing).
export async function transferToShopifyFiles(
  admin: AdminGraphqlClient,
  video: DownloadedVideo,
  alt: string,
): Promise<string> {
  const target = await createStagedTarget(admin, {
    resource: "VIDEO",
    filename: video.filename,
    mimeType: video.mimeType,
    fileSize: video.size,
  });
  await uploadToStagedTarget(target, video.body, video.filename, video.mimeType);
  return createVideoFile(admin, target.resourceUrl, { alt, filename: video.filename });
}
