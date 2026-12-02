// Settings › Brand kit: saving writes the cleaned brand to the database and
// to the `$app.brand` shop metafield the storefront reads; bad input falls
// back to defaults instead of reaching the theme.
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  shopUpdate: vi.fn(async () => ({})),
  setShopAppMetafield: vi.fn(async () => undefined),
}));

vi.mock("../shopify.server", () => ({
  authenticate: {
    admin: vi.fn(async () => ({ admin: { graphql: vi.fn() }, session: { shop: "test.myshopify.com" } })),
  },
}));

vi.mock("../models/shop.server", () => ({
  getOrCreateShop: vi.fn(async () => ({ id: "shop-1", shopDomain: "test.myshopify.com" })),
}));

vi.mock("../db.server", () => ({
  default: { shop: { update: mocks.shopUpdate, findUnique: vi.fn() } },
}));

vi.mock("../models/shop-metafield.server", () => ({
  setShopAppMetafield: mocks.setShopAppMetafield,
}));

import { action } from "../routes/app.settings";

const save = (body: unknown) =>
  action({
    request: new Request("https://app.test/app/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    params: {},
    context: {},
  } as never);

describe("settings route: brand kit", () => {
  beforeEach(() => vi.clearAllMocks());

  it("saves every setting to the database and the storefront metafield", async () => {
    const input = {
      accentColor: "#0B5CFF",
      buttonColor: "#1a7f5a",
      buttonTextColor: "#ffffff",
      salePriceColor: "#be123c",
      viewerTheme: "light",
      fontFamily: "system",
    };
    const expected = { ...input, accentColor: "#0b5cff" };

    await expect(save(input)).resolves.toEqual({ ok: true, error: null, brand: expected });
    expect(mocks.shopUpdate).toHaveBeenCalledWith({ where: { id: "shop-1" }, data: { brand: expected } });
    expect(mocks.setShopAppMetafield).toHaveBeenCalledWith(expect.anything(), "brand", expected);
  });

  it("replaces invalid values with defaults instead of sending them to the theme", async () => {
    const result = await save({ accentColor: "red", buttonColor: "#12", viewerTheme: "neon", fontFamily: "<script>" });
    expect(result.brand).toEqual({
      accentColor: "#141414",
      buttonColor: "#141414",
      buttonTextColor: "#ffffff",
      salePriceColor: "#b42318",
      viewerTheme: "dark",
      fontFamily: "theme",
    });
  });

  it("reports a failed save instead of pretending it worked", async () => {
    mocks.setShopAppMetafield.mockRejectedValueOnce(new Error("Shopify down"));
    await expect(save({})).resolves.toEqual({ ok: false, error: "Couldn't save your brand kit. Try again.", brand: null });
  });
});
