import { describe, expect, it, vi } from "vitest";

vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async (host: string) => {
    const table: Record<string, string[]> = {
      "cdn.example.com": ["93.184.216.34"],
      "internal.example.com": ["10.0.0.5"],
      "fly.example.com": ["fdaa:91:1357::2"],
      "mixed.example.com": ["93.184.216.34", "127.0.0.1"],
    };
    if (!table[host]) throw new Error("ENOTFOUND");
    return table[host].map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  }),
}));

import { assertPublicUrl, downloadVideo, TransferError } from "./video-transfer.server";

describe("assertPublicUrl", () => {
  it("allows public hosts", async () => {
    await expect(assertPublicUrl("https://cdn.example.com/a.mp4")).resolves.toBeInstanceOf(URL);
  });

  it.each([
    "https://internal.example.com/a.mp4",
    "https://fly.example.com/a.mp4",
    "https://mixed.example.com/a.mp4",
    "https://127.0.0.1/a.mp4",
    "https://[::1]/a.mp4",
    "https://169.254.169.254/latest",
    "https://nowhere.example.com/a.mp4",
    "ftp://cdn.example.com/a.mp4",
  ])("refuses %s", async (url) => {
    await expect(assertPublicUrl(url)).rejects.toBeInstanceOf(TransferError);
  });
});

describe("downloadVideo", () => {
  const video = (headers: Record<string, string>, body = "VIDEO") => new Response(body, { status: 200, headers });

  it("streams a sized video and names it from the link", async () => {
    const fetchImpl = vi.fn(async () => video({ "content-type": "video/mp4", "content-length": "5" }));
    const result = await downloadVideo("https://cdn.example.com/launch.mp4", { fallbackName: "reel.mp4", fetchImpl });
    expect(result).toMatchObject({ size: 5, mimeType: "video/mp4", filename: "launch.mp4" });
    expect(result.body).toHaveProperty("stream");
  });

  it("buffers a video with no declared size", async () => {
    const fetchImpl = vi.fn(async () => video({ "content-type": "video/quicktime" }, "MOVIE"));
    const result = await downloadVideo("https://cdn.example.com/watch?id=1", { fallbackName: "reel.mp4", fetchImpl });
    expect(result.body).toBeInstanceOf(Uint8Array);
    expect(result).toMatchObject({ size: 5, mimeType: "video/quicktime", filename: "reel.mp4" });
  });

  it("checks every redirect hop", async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 302, headers: { location: "https://internal.example.com/x.mp4" } }));
    await expect(downloadVideo("https://cdn.example.com/a.mp4", { fallbackName: "r.mp4", fetchImpl })).rejects.toThrow(/publicly reachable/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("refuses web pages and oversize files", async () => {
    const page = vi.fn(async () => video({ "content-type": "text/html" }, "<html>"));
    await expect(downloadVideo("https://cdn.example.com/a", { fallbackName: "r.mp4", fetchImpl: page })).rejects.toThrow(/web page/);
    const huge = vi.fn(async () => video({ "content-type": "video/mp4", "content-length": String(2 * 1024 ** 3) }));
    await expect(downloadVideo("https://cdn.example.com/a.mp4", { fallbackName: "r.mp4", fetchImpl: huge })).rejects.toThrow(/1 GB/);
  });
});
