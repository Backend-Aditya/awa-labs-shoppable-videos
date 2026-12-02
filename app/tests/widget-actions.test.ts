import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getWidget: vi.fn(),
  updateWidget: vi.fn(),
  deleteWidget: vi.fn(),
  createWidget: vi.fn(),
  saveWidgetSettings: vi.fn(),
  listReels: vi.fn(async (): Promise<{ id: string }[]> => []),
}));

vi.mock("../shopify.server", () => ({
  authenticate: {
    admin: vi.fn(async () => ({ admin: { graphql: vi.fn() }, session: { shop: "test.myshopify.com" } })),
  },
}));

vi.mock("../models/shop.server", () => ({
  getOrCreateShop: vi.fn(async () => ({ id: "shop-1", shopDomain: "test.myshopify.com" })),
}));

vi.mock("../models/reel.server", () => ({
  getProductsByIds: vi.fn(async () => []),
  listReels: mocks.listReels,
}));

vi.mock("../models/widget.server", () => ({
  getWidget: mocks.getWidget,
  updateWidget: mocks.updateWidget,
  deleteWidget: mocks.deleteWidget,
  createWidget: mocks.createWidget,
  isSingleLiveKind: (kind: string) => kind === "REEL_POPS",
  listWidgetsForShop: vi.fn(async () => []),
  saveWidgetSettings: mocks.saveWidgetSettings,
}));

import { action } from "../routes/app.widgets.$id";

const post = (fields: Record<string, string>) => {
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.set(k, v);
  return action({
    request: new Request("https://app.test/app/widgets/w1", { method: "POST", body }),
    params: { id: "w1" },
    context: {},
  } as never);
};

describe("widget route: publish intent", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getWidget.mockResolvedValue({ id: "w1", name: "Strip", type: "PRODUCT_PAGE_REELS", published: false, config: {} });
    mocks.updateWidget.mockResolvedValue({});
  });

  it("puts the widget live through updateWidget (which keeps one live per type)", async () => {
    await expect(post({ intent: "publish", published: "true" })).resolves.toEqual({ ok: true, error: null });
    expect(mocks.updateWidget).toHaveBeenCalledWith(expect.anything(), "shop-1", "w1", { published: true });
  });

  it("switches it back to draft", async () => {
    await post({ intent: "publish", published: "false" });
    expect(mocks.updateWidget).toHaveBeenCalledWith(expect.anything(), "shop-1", "w1", { published: false });
  });

  it("turns a failure into an inline error instead of a crash", async () => {
    mocks.updateWidget.mockRejectedValue(new Error("Shopify down"));
    await expect(post({ intent: "publish", published: "true" })).resolves.toMatchObject({ ok: false });
  });

  it("404s for a widget from another shop", async () => {
    mocks.getWidget.mockResolvedValue(null);
    await expect(post({ intent: "publish", published: "true" })).rejects.toMatchObject({ status: 404 });
  });
});

describe("widget route: save REEL_POPS with per-product videos", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getWidget.mockResolvedValue({ id: "w-pop", name: "Floating", type: "REEL_POPS", published: true, config: {} });
    mocks.listReels.mockResolvedValue([
      { id: "gid://shopify/Metaobject/10" },
      { id: "gid://shopify/Metaobject/11" },
    ]);
    mocks.saveWidgetSettings.mockResolvedValue({});
  });

  it("sanitizes and saves productReels alongside optional featuredReelId", async () => {
    const response = await action({
      request: new Request("https://app.test/app/widgets/w-pop", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Floating",
          published: true,
          featuredReelId: "",
          productReels: [
            { productId: "gid://shopify/Product/1", handle: "linen-shirt", title: "Linen shirt", reelId: "gid://shopify/Metaobject/10" },
            { productId: "gid://shopify/Product/1", handle: "linen-shirt", title: "Duplicate", reelId: "gid://shopify/Metaobject/11" },
            { productId: "gid://shopify/Product/2", handle: "bad handle!", title: "Bad handle", reelId: "gid://shopify/Metaobject/11" },
            { productId: "gid://shopify/Product/3", handle: "stale-reel", title: "Stale", reelId: "gid://shopify/Metaobject/999" },
            { productId: "gid://shopify/Product/4", handle: "sun-hat", title: "Sun hat", reelId: "gid://shopify/Metaobject/11" },
          ],
          targetRule: { type: "all_products" },
          deviceVisibility: "all",
          pageTypes: [],
          style: {},
        }),
      }),
      params: { id: "w-pop" },
      context: {},
    } as never);

    expect(response).toEqual({ ok: true, error: null });
    expect(mocks.saveWidgetSettings).toHaveBeenCalledWith(
      expect.anything(),
      "shop-1",
      "w-pop",
      expect.objectContaining({
        featuredReelId: "",
        productReels: [
          { productId: "gid://shopify/Product/1", handle: "linen-shirt", title: "Linen shirt", reelId: "gid://shopify/Metaobject/10" },
          { productId: "gid://shopify/Product/4", handle: "sun-hat", title: "Sun hat", reelId: "gid://shopify/Metaobject/11" },
        ],
      }),
    );
  });
});
