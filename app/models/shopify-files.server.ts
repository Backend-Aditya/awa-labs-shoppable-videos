// Shopify-hosted reel videos: the store's Files (Content > Files), the
// default alternative to Cloudflare Stream (see video-hosting.ts).
//
// Flow: stagedUploadsCreate gives a one-time target the browser uploads
// to directly (the file never passes through this server), fileCreate
// turns it into a Video file, and Shopify transcodes it into HLS + MP4
// renditions in the background. Readiness is polled (Shopify has no file
// webhook), on the same page-load catch-up as Stream's (reel-media.server).
import type { AdminGraphqlClient } from "./reel.server";
import { assertNoGraphqlErrors, throwOnUserErrors } from "./reel.server";

export interface StagedTarget {
  url: string;
  resourceUrl: string;
  parameters: { name: string; value: string }[];
}

export interface ShopifyVideoDetails {
  id: string;
  state: "processing" | "ready" | "failed" | "missing";
  hls: string | null;
  mp4: string | null;
  poster: string | null;
  durationSeconds: number | null;
  error: string | null;
}

// Granted by the merchant with the app's write_files scope. Until they
// approve the updated permissions, uploads go to Cloudflare instead.
export function canUseShopifyFiles(scope: string | null | undefined): boolean {
  return (scope ?? "").split(",").map((s) => s.trim()).includes("write_files");
}

// Only resource URLs Shopify itself handed out are accepted back from the
// browser: staged uploads live on Google Cloud Storage buckets Shopify owns.
export function isStagedResourceUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      (url.hostname === "storage.googleapis.com" || url.hostname.endsWith(".storage.googleapis.com") || url.hostname.endsWith(".shopify.com"))
    );
  } catch {
    return false;
  }
}

// A filename Shopify Files will show: the upload's own name, tidied.
export function cleanFilename(name: string, fallback = "video.mp4"): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|#%{}^~[\]`]+/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(-120);
  return cleaned || fallback;
}

export async function createStagedTarget(
  admin: AdminGraphqlClient,
  input: { resource: "VIDEO" | "IMAGE"; filename: string; mimeType: string; fileSize: number },
): Promise<StagedTarget> {
  const response = await admin.graphql(
    `#graphql
    mutation StagedVideoUpload($input: [StagedUploadInput!]!) {
      stagedUploadsCreate(input: $input) {
        stagedTargets { url resourceUrl parameters { name value } }
        userErrors { field message }
      }
    }`,
    {
      variables: {
        input: [
          {
            resource: input.resource,
            filename: cleanFilename(input.filename, input.resource === "IMAGE" ? "cover.jpg" : "video.mp4"),
            mimeType: input.mimeType,
            fileSize: String(Math.max(1, Math.round(input.fileSize))),
            httpMethod: "POST",
          },
        ],
      },
    },
  );
  const json = await response.json();
  assertNoGraphqlErrors(json);
  throwOnUserErrors(json.data.stagedUploadsCreate.userErrors);
  const target = json.data.stagedUploadsCreate.stagedTargets?.[0];
  if (!target?.url || !target.resourceUrl) throw new Error("Shopify didn't return an upload target");
  return { url: target.url, resourceUrl: target.resourceUrl, parameters: target.parameters ?? [] };
}

// Registers an uploaded video in Files. Returns the Video gid; it starts
// out PROCESSING.
export async function createVideoFile(
  admin: AdminGraphqlClient,
  resourceUrl: string,
  options: { alt: string; filename?: string },
): Promise<string> {
  const response = await admin.graphql(
    `#graphql
    mutation CreateVideoFile($files: [FileCreateInput!]!) {
      fileCreate(files: $files) {
        files { id fileStatus }
        userErrors { field message code }
      }
    }`,
    {
      variables: {
        files: [
          {
            originalSource: resourceUrl,
            contentType: "VIDEO",
            alt: options.alt.slice(0, 512),
            ...(options.filename ? { filename: cleanFilename(options.filename) } : {}),
          },
        ],
      },
    },
  );
  const json = await response.json();
  assertNoGraphqlErrors(json);
  throwOnUserErrors(json.data.fileCreate.userErrors);
  const id = json.data.fileCreate.files?.[0]?.id;
  if (!id) throw new Error("Shopify didn't create the video file");
  return id;
}

interface RawSource {
  url: string;
  format: string;
  mimeType: string;
  height: number;
  width: number;
}

// The progressive MP4 to fall back on: the sharpest rendition whose short
// side is at most 720px (sharp on phones, light enough to start quickly),
// else the smallest one there is.
export function pickMp4(sources: RawSource[]): string | null {
  const mp4s = sources
    .filter((s) => s.format === "mp4" || s.mimeType === "video/mp4")
    .map((s) => ({ url: s.url, side: Math.min(s.width || 0, s.height || 0) }))
    .sort((a, b) => a.side - b.side);
  if (mp4s.length === 0) return null;
  const fitting = mp4s.filter((s) => s.side > 0 && s.side <= 720);
  return (fitting.length ? fitting[fitting.length - 1] : mp4s[0]).url;
}

export function pickHls(sources: RawSource[]): string | null {
  return sources.find((s) => s.format === "m3u8" || /mpegurl/i.test(s.mimeType))?.url ?? null;
}

// Current state of Shopify videos, by gid. A gid missing from the result
// was deleted (e.g. by the merchant in Content > Files).
export async function getVideoFiles(admin: AdminGraphqlClient, ids: string[]): Promise<Map<string, ShopifyVideoDetails>> {
  const out = new Map<string, ShopifyVideoDetails>();
  if (ids.length === 0) return out;
  const response = await admin.graphql(
    `#graphql
    query VideoFiles($ids: [ID!]!) {
      nodes(ids: $ids) {
        ... on Video {
          id
          fileStatus
          duration
          preview { status image { url width height } }
          sources { url format mimeType height width }
          fileErrors { code message details }
        }
      }
    }`,
    { variables: { ids } },
  );
  const json = await response.json();
  assertNoGraphqlErrors(json);
  for (const id of ids) out.set(id, { id, state: "missing", hls: null, mp4: null, poster: null, durationSeconds: null, error: null });
  for (const node of json.data?.nodes ?? []) {
    if (!node?.id) continue;
    const sources: RawSource[] = node.sources ?? [];
    const status: string = node.fileStatus;
    const hls = pickHls(sources);
    const mp4 = pickMp4(sources);
    out.set(node.id, {
      id: node.id,
      state: status === "FAILED" ? "failed" : status === "READY" && (hls || mp4) ? "ready" : "processing",
      hls,
      mp4,
      poster: node.preview?.image?.url ?? null,
      durationSeconds: typeof node.duration === "number" && node.duration > 0 ? node.duration / 1000 : null,
      error: node.fileErrors?.[0]?.message ?? null,
    });
  }
  return out;
}

export async function deleteShopifyFiles(admin: AdminGraphqlClient, ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const response = await admin.graphql(
    `#graphql
    mutation DeleteFiles($ids: [ID!]!) {
      fileDelete(fileIds: $ids) {
        deletedFileIds
        userErrors { field message code }
      }
    }`,
    { variables: { ids } },
  );
  const json = await response.json();
  assertNoGraphqlErrors(json);
  // Already gone (deleted in Files) counts as done.
  const errors = (json.data.fileDelete.userErrors ?? []).filter(
    (e: { code?: string }) => e.code !== "FILE_DOES_NOT_EXIST" && e.code !== "NOT_FOUND",
  );
  throwOnUserErrors(errors);
  return json.data.fileDelete.deletedFileIds ?? [];
}

// Sets a video's preview image (its cover, also shown in Content > Files)
// from an uploaded image, then waits briefly for Shopify to process it.
// Returns the new preview URL, or null if it isn't ready yet.
export async function setVideoPreview(
  admin: AdminGraphqlClient,
  videoId: string,
  resourceUrl: string,
  previousPoster: string | null,
  { attempts = 8, delayMs = 750 }: { attempts?: number; delayMs?: number } = {},
): Promise<string | null> {
  const response = await admin.graphql(
    `#graphql
    mutation SetVideoCover($files: [FileUpdateInput!]!) {
      fileUpdate(files: $files) {
        files { id ... on Video { preview { status image { url } } } }
        userErrors { field message code }
      }
    }`,
    { variables: { files: [{ id: videoId, previewImageSource: resourceUrl }] } },
  );
  const json = await response.json();
  assertNoGraphqlErrors(json);
  throwOnUserErrors(json.data.fileUpdate.userErrors);
  for (let i = 0; i < attempts; i++) {
    const details = (await getVideoFiles(admin, [videoId])).get(videoId);
    if (details?.poster && details.poster !== previousPoster) return details.poster;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return null;
}

// Server-side upload to a staged target, for imports (the browser uploads
// its own files). Streams the body when its size is known, so a large
// video never sits in memory: multipart preamble, the bytes, the closing
// boundary, with an exact Content-Length (Google Cloud Storage needs one).
export async function uploadToStagedTarget(
  target: StagedTarget,
  body: { stream: ReadableStream<Uint8Array>; size: number } | Uint8Array,
  filename: string,
  mimeType: string,
): Promise<void> {
  const boundary = `----awasv${crypto.randomUUID().replace(/-/g, "")}`;
  const encoder = new TextEncoder();
  const fields = target.parameters
    .map((p) => `--${boundary}\r\nContent-Disposition: form-data; name="${p.name}"\r\n\r\n${p.value}\r\n`)
    .join("");
  const head = encoder.encode(
    `${fields}--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${cleanFilename(filename).replace(/"/g, "")}"\r\nContent-Type: ${mimeType}\r\n\r\n`,
  );
  const tail = encoder.encode(`\r\n--${boundary}--\r\n`);
  const size = body instanceof Uint8Array ? body.byteLength : body.size;
  const source =
    body instanceof Uint8Array
      ? new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(body);
            controller.close();
          },
        })
      : body.stream;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(head);
      const reader = source.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          controller.enqueue(value);
        }
        controller.enqueue(tail);
        controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
  });

  const response = await fetch(target.url, {
    method: "POST",
    headers: {
      "Content-Type": `multipart/form-data; boundary=${boundary}`,
      "Content-Length": String(head.byteLength + size + tail.byteLength),
    },
    body: stream,
    // Node's fetch needs this to send a streamed body.
    duplex: "half",
  } as RequestInit);
  if (!response.ok) throw new Error(`Staged upload failed (${response.status})`);
}
