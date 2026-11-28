// @vitest-environment jsdom
// Frame capture for Shopify-hosted covers. jsdom has no media pipeline, so
// <video> and <canvas> are stand-ins that behave like a loaded video.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureFrame, captureThumbnails } from "./video-frames";

type Behaviour = "ok" | "load-error" | "tainted";
let behaviour: Behaviour = "ok";
let videos: FakeVideo[] = [];

class FakeVideo extends EventTarget {
  crossOrigin = "";
  muted = false;
  playsInline = false;
  preload = "";
  duration = 10;
  videoWidth = 1080;
  videoHeight = 1920;
  readyState = 0;
  private time = 0;
  private source = "";
  seeks: number[] = [];
  constructor() {
    super();
    videos.push(this);
  }
  get src() {
    return this.source;
  }
  set src(value: string) {
    this.source = value;
    queueMicrotask(() => {
      if (behaviour === "load-error") return this.dispatchEvent(new Event("error"));
      this.readyState = 2;
      this.dispatchEvent(new Event("loadeddata"));
    });
  }
  get currentTime() {
    return this.time;
  }
  set currentTime(value: number) {
    this.time = value;
    this.seeks.push(value);
    queueMicrotask(() => this.dispatchEvent(new Event("seeked")));
  }
  removeAttribute() {
    this.source = "";
  }
  load() {}
}

class FakeCanvas {
  width = 0;
  height = 0;
  drawn: unknown[] = [];
  getContext() {
    return { drawImage: (...args: unknown[]) => this.drawn.push(args) };
  }
  toBlob(callback: (blob: Blob | null) => void, type: string) {
    if (behaviour === "tainted") throw new DOMException("Tainted canvases may not be exported.", "SecurityError");
    callback(new Blob([`${this.width}x${this.height}`], { type }));
  }
  toDataURL() {
    if (behaviour === "tainted") throw new DOMException("Tainted canvases may not be exported.", "SecurityError");
    return `data:image/jpeg;${this.width}x${this.height}`;
  }
}

beforeEach(() => {
  behaviour = "ok";
  videos = [];
  const real = document.createElement.bind(document);
  vi.spyOn(document, "createElement").mockImplementation(((tag: string) => {
    if (tag === "video") return new FakeVideo() as unknown as HTMLVideoElement;
    if (tag === "canvas") return new FakeCanvas() as unknown as HTMLCanvasElement;
    return real(tag);
  }) as typeof document.createElement);
});
afterEach(() => vi.restoreAllMocks());

describe("captureFrame", () => {
  it("loads the video with CORS, seeks, and returns a JPEG scaled to fit", async () => {
    const blob = await captureFrame("https://cdn.shopify.com/v.mp4", 3.2, 540);
    expect(blob.type).toBe("image/jpeg");
    // The stand-in canvas encodes its size as the blob's contents.
    const text = await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.readAsText(blob);
    });
    expect(text).toBe("540x960");
    expect(videos[0]).toMatchObject({ crossOrigin: "anonymous", muted: true });
    expect(videos[0].seeks).toEqual([3.2]);
    // Released afterwards so it stops downloading.
    expect(videos[0].src).toBe("");
  });

  it("keeps the seek inside the video", async () => {
    await captureFrame("v.mp4", 99);
    expect(videos[0].seeks[0]).toBeCloseTo(9.95);
  });

  it("rejects when the video won't load or the CDN refuses CORS", async () => {
    behaviour = "load-error";
    await expect(captureFrame("v.mp4", 1)).rejects.toThrow("Couldn't load the video.");
    behaviour = "tainted";
    await expect(captureFrame("v.mp4", 1)).rejects.toThrow(/Tainted/);
  });
});

describe("captureThumbnails", () => {
  it("draws each time from one video, in order", async () => {
    const urls = await captureThumbnails("v.mp4", [1, 4, 7], 90);
    expect(urls).toEqual(["data:image/jpeg;90x160", "data:image/jpeg;90x160", "data:image/jpeg;90x160"]);
    expect(videos).toHaveLength(1);
    expect(videos[0].seeks).toEqual([1, 4, 7]);
  });

  it("rejects on a tainted canvas so the picker falls back to time labels", async () => {
    behaviour = "tainted";
    await expect(captureThumbnails("v.mp4", [1])).rejects.toThrow(/Tainted/);
  });
});
