// Still frames from a video, drawn in the browser. Cloudflare Stream makes
// any frame a URL (?time=), Shopify Files doesn't, so for Shopify-hosted
// videos the cover picker draws frames from the MP4 rendition itself. The
// video is loaded with CORS so the canvas stays readable; if the CDN ever
// refuses that, capture rejects and the picker falls back to a live
// <video> preview.

function loadVideo(src: string): Promise<HTMLVideoElement> {
  return new Promise((resolve, reject) => {
    const video = document.createElement("video");
    video.crossOrigin = "anonymous";
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    const done = () => {
      video.removeEventListener("loadeddata", done);
      resolve(video);
    };
    video.addEventListener("loadeddata", done);
    video.addEventListener("error", () => reject(new Error("Couldn't load the video.")), { once: true });
    video.src = src;
  });
}

function seek(video: HTMLVideoElement, seconds: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const target = Math.min(Math.max(seconds, 0), Math.max((video.duration || 0) - 0.05, 0));
    if (Math.abs(video.currentTime - target) < 0.01 && video.readyState >= 2) return resolve();
    const timer = setTimeout(() => reject(new Error("Seeking timed out.")), 15_000);
    video.addEventListener(
      "seeked",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
    video.currentTime = target;
  });
}

function draw(video: HTMLVideoElement, maxWidth: number): HTMLCanvasElement {
  const scale = Math.min(1, maxWidth / (video.videoWidth || maxWidth));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round((video.videoWidth || maxWidth) * scale));
  canvas.height = Math.max(1, Math.round((video.videoHeight || maxWidth * (16 / 9)) * scale));
  canvas.getContext("2d")!.drawImage(video, 0, 0, canvas.width, canvas.height);
  return canvas;
}

function release(video: HTMLVideoElement) {
  video.removeAttribute("src");
  video.load();
}

// One frame as a JPEG, for uploading as the cover.
export async function captureFrame(src: string, seconds: number, maxWidth = 1080): Promise<Blob> {
  const video = await loadVideo(src);
  try {
    await seek(video, seconds);
    const canvas = draw(video, maxWidth);
    return await new Promise<Blob>((resolve, reject) =>
      // toBlob throws a SecurityError on a CORS-tainted canvas.
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("Couldn't capture the frame."))), "image/jpeg", 0.9),
    );
  } finally {
    release(video);
  }
}

// Small thumbnails (data URLs) for a row of suggested frames, one video
// element seeking through them in turn.
export async function captureThumbnails(src: string, times: number[], maxWidth = 180): Promise<string[]> {
  const video = await loadVideo(src);
  try {
    const out: string[] = [];
    for (const t of times) {
      await seek(video, t);
      out.push(draw(video, maxWidth).toDataURL("image/jpeg", 0.75));
    }
    return out;
  } finally {
    release(video);
  }
}
