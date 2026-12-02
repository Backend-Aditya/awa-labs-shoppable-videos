import { afterAll, beforeEach, describe, expect, it } from "vitest";
import prisma from "../db.server";
import { getOrCreateShop } from "./shop.server";
import {
  createWidget,
  listWidgetsForShop,
  setWidgetPublished,
  deleteWidget,
  getWidget,
  updateWidget,
  updateWidgetDeviceVisibility,
  updateWidgetPageTypes,
  updateWidgetTargetRule,
  updateWidgetFeaturedReel,
  updateWidgetReels,
  syncShopWidgetState,
  saveWidgetSettings,
  removeReelFromWidgets,
  backfillWidgetEntries,
} from "./widget.server";

// Admin mock that records the variables passed to the metafieldsSet mutation.
// Per-widget metaobject entry calls (the theme block's widget picker) are
// recorded separately in `entries` and not counted in `callCount`, so the
// shop-metafield assertions below stay about the shop metafield.
function createRecordingAdmin() {
  const recorder: {
    variables?: Record<string, unknown>;
    callCount: number;
    entries: { query: string; variables?: Record<string, unknown> }[];
  } = {
    variables: undefined,
    callCount: 0,
    entries: [],
  };
  const admin = {
    graphql: async (query: string, options?: { variables?: Record<string, unknown> }) => {
      if (query.includes("WidgetEntry")) {
        recorder.entries.push({ query, variables: options?.variables });
        if (query.includes("query WidgetEntry")) {
          return { json: async () => ({ data: { metaobjectByHandle: { id: "gid://shopify/Metaobject/999" } } }) };
        }
        return { json: async () => ({ data: { metaobjectUpsert: { userErrors: [] }, metaobjectDelete: { userErrors: [] } } }) };
      }
      recorder.callCount += 1;
      if (query.includes("GetShopId")) {
        return { json: async () => ({ data: { shop: { id: "gid://shopify/Shop/1" } } }) };
      }
      recorder.variables = options?.variables;
      return { json: async () => ({ data: { metafieldsSet: { userErrors: [] } } }) };
    },
  };
  return { admin, recorder };
}

// PRODUCT_PAGE_REELS always writes its reel-list field alongside its json
// state field (an empty array when the live widget has no curated reels),
// so this helper defaults to that shape unless a test overrides reelIds.
function expectedMetafields(
  value: { published: boolean; targetRule: unknown; style?: unknown; deviceVisibility?: string; pageTypes?: string[] },
  reelIds: string[] = [],
) {
  return {
    metafields: [
      {
        ownerId: "gid://shopify/Shop/1",
        namespace: "$app",
        key: "product_page_reels_widget",
        type: "json",
        value: JSON.stringify({
          published: value.published,
          targetRule: value.targetRule,
          style: value.style ?? {},
          deviceVisibility: value.deviceVisibility ?? "all",
          pageTypes: value.pageTypes ?? [],
        }),
      },
      {
        ownerId: "gid://shopify/Shop/1",
        namespace: "$app",
        key: "product_page_reels_widget_reels",
        type: "list.metaobject_reference",
        value: JSON.stringify(reelIds),
      },
    ],
  };
}

describe("widget.server", () => {
  describe("per-widget metaobject entries (the theme block's widget picker)", () => {
    it("every save upserts an entry per widget of the kind, by handle, with its name, state and videos", async () => {
      const shop = await getOrCreateShop("widget-entries.myshopify.com");
      const a = await createWidget(shop.id, "CAROUSEL", "Best sellers", { templateStyle: "classic", targetRule: { type: "all_products" }, reelIds: ["gid://shopify/Metaobject/1"] });
      const b = await createWidget(shop.id, "CAROUSEL", "New in", { templateStyle: "classic", targetRule: { type: "all_products" } });
      const { admin, recorder } = createRecordingAdmin();

      await updateWidget(admin, shop.id, a.id, { published: true });

      const upserts = recorder.entries.filter((e) => e.query.includes("UpsertWidgetEntry"));
      expect(upserts).toHaveLength(2);
      const forA = upserts.find((e) => (e.variables!.handle as { handle: string }).handle === `widget-${a.id}`.toLowerCase())!;
      expect(forA.variables!.handle).toEqual({ type: "$app:stacked_carousel_widget", handle: `widget-${a.id}`.toLowerCase() });
      const fields = (forA.variables!.metaobject as { fields: { key: string; value: string }[] }).fields;
      expect(fields.find((f) => f.key === "name")!.value).toBe("Best sellers");
      expect(JSON.parse(fields.find((f) => f.key === "config")!.value)).toMatchObject({ published: true });
      expect(fields.find((f) => f.key === "reels")!.value).toBe(JSON.stringify(["gid://shopify/Metaobject/1"]));
      const forB = upserts.find((e) => (e.variables!.handle as { handle: string }).handle === `widget-${b.id}`.toLowerCase())!;
      expect(JSON.parse((forB.variables!.metaobject as { fields: { key: string; value: string }[] }).fields.find((f) => f.key === "config")!.value)).toMatchObject({ published: false });
    });

    it("single-video kinds write their featured reel (empty clears it); the floating video has no entries", async () => {
      const shop = await getOrCreateShop("widget-entries-single.myshopify.com");
      const single = await createWidget(shop.id, "SINGLE_VIDEO", "Hero", { templateStyle: "classic", targetRule: { type: "all_products" } });
      const pop = await createWidget(shop.id, "REEL_POPS", "Pop", { templateStyle: "classic", targetRule: { type: "all_products" } });
      const { admin, recorder } = createRecordingAdmin();
      await updateWidget(admin, shop.id, single.id, { published: true });
      const fields = (recorder.entries[0].variables!.metaobject as { fields: { key: string; value: string }[] }).fields;
      expect(fields.find((f) => f.key === "featured_reel")!.value).toBe("");
      expect(fields.find((f) => f.key === "reels")).toBeUndefined();

      const pops = createRecordingAdmin();
      await updateWidget(pops.admin, shop.id, pop.id, { published: true });
      expect(pops.recorder.entries).toHaveLength(0);
    });

    it("a failing entry write never fails the save", async () => {
      const shop = await getOrCreateShop("widget-entries-fail.myshopify.com");
      const widget = await createWidget(shop.id, "CAROUSEL", "C", { templateStyle: "classic", targetRule: { type: "all_products" } });
      const admin = {
        graphql: async (query: string) => {
          if (query.includes("UpsertWidgetEntry")) {
            return { json: async () => ({ data: { metaobjectUpsert: { userErrors: [{ field: ["handle"], message: "No such type" }] } } }) };
          }
          return { json: async () => ({ data: { shop: { id: "gid://shopify/Shop/1" }, metafieldsSet: { userErrors: [] } } }) };
        },
      };
      await expect(updateWidget(admin, shop.id, widget.id, { published: true })).resolves.toMatchObject({ published: true });
    });

    it("backfill writes entries for every block widget once per shop, skipping the floating video", async () => {
      const shop = await getOrCreateShop("widget-entries-backfill.myshopify.com");
      await createWidget(shop.id, "CAROUSEL", "C", { templateStyle: "classic", targetRule: { type: "all_products" } });
      await createWidget(shop.id, "STORIES", "S", { templateStyle: "classic", targetRule: { type: "all_products" } });
      await createWidget(shop.id, "REEL_POPS", "P", { templateStyle: "classic", targetRule: { type: "all_products" } });
      const widgets = await listWidgetsForShop(shop.id);
      const { admin, recorder } = createRecordingAdmin();
      await backfillWidgetEntries(admin, shop.id, widgets);
      expect(recorder.entries.map((e) => (e.variables!.handle as { type: string }).type).sort()).toEqual([
        "$app:insta_stories_widget",
        "$app:stacked_carousel_widget",
      ]);
      await backfillWidgetEntries(admin, shop.id, widgets);
      expect(recorder.entries).toHaveLength(2);
    });

    it("deleting a widget deletes its entry", async () => {
      const shop = await getOrCreateShop("widget-entries-delete.myshopify.com");
      const widget = await createWidget(shop.id, "CAROUSEL", "C", { templateStyle: "classic", targetRule: { type: "all_products" } });
      const { admin, recorder } = createRecordingAdmin();
      await deleteWidget(admin, shop.id, widget.id);
      expect(recorder.entries.map((e) => e.query.match(/(query|mutation) (\w+)/)![2])).toEqual(["WidgetEntry", "DeleteWidgetEntry"]);
      expect(recorder.entries[1].variables).toEqual({ id: "gid://shopify/Metaobject/999" });
    });

    it("blocks with no pick get the most recently saved live widget of the kind", async () => {
      const shop = await getOrCreateShop("widget-entries-latest.myshopify.com");
      const older = await createWidget(shop.id, "CAROUSEL", "Older", { templateStyle: "classic", targetRule: { type: "all_products" }, style: { heading: "Older" } });
      const newer = await createWidget(shop.id, "CAROUSEL", "Newer", { templateStyle: "classic", targetRule: { type: "all_products" }, style: { heading: "Newer" } });
      const { admin, recorder } = createRecordingAdmin();
      await updateWidget(admin, shop.id, older.id, { published: true });
      await updateWidget(admin, shop.id, newer.id, { published: true });
      const fields = (recorder.variables!.metafields as { key: string; value: string }[]);
      expect(JSON.parse(fields.find((f) => f.key === "stacked_carousel_widget")!.value).style).toEqual({ heading: "Newer" });
    });
  });

  beforeEach(async () => {
    await prisma.widget.deleteMany();
    await prisma.shop.deleteMany();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("creates a widget scoped to a shop, unpublished by default", async () => {
    const shop = await getOrCreateShop("widget-test.myshopify.com");
    const widget = await createWidget(shop.id, "CAROUSEL", "Homepage carousel", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
    });

    expect(widget.type).toBe("CAROUSEL");
    expect(widget.published).toBe(false);
  });

  it("lists only widgets belonging to the given shop", async () => {
    const shopA = await getOrCreateShop("widget-a.myshopify.com");
    const shopB = await getOrCreateShop("widget-b.myshopify.com");
    await createWidget(shopA.id, "GRID", "A grid", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
    });
    await createWidget(shopB.id, "STORIES", "B stories", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
    });

    const widgetsForA = await listWidgetsForShop(shopA.id);
    expect(widgetsForA).toHaveLength(1);
    expect(widgetsForA[0].name).toBe("A grid");
  });

  it("publishes and deletes a widget", async () => {
    const shop = await getOrCreateShop("widget-c.myshopify.com");
    const widget = await createWidget(shop.id, "REEL_POPS", "Pop", {
      templateStyle: "classic",
      targetRule: { type: "handles", handles: ["a-product"] },
    });
    const { admin } = createRecordingAdmin();

    const published = await setWidgetPublished(widget.id, true);
    expect(published.published).toBe(true);

    await deleteWidget(admin, shop.id, widget.id);
    const remaining = await listWidgetsForShop(shop.id);
    expect(remaining).toHaveLength(0);
  });

  it("syncs published:false when deleting a published PRODUCT_PAGE_REELS widget", async () => {
    const shop = await getOrCreateShop("widget-delete-sync.myshopify.com");
    const widget = await createWidget(shop.id, "PRODUCT_PAGE_REELS", "Deleted", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
    });
    await setWidgetPublished(widget.id, true);
    let capturedSetVariables: Record<string, unknown> | undefined;
    const admin = {
      graphql: async (query: string, options?: { variables?: Record<string, unknown> }) => {
        if (query.includes("GetShopId")) {
          return { json: async () => ({ data: { shop: { id: "gid://shopify/Shop/1" } } }) };
        }
        if (query.includes("WidgetEntry")) return { json: async () => ({ data: {} }) };
        capturedSetVariables = options?.variables;
        return { json: async () => ({ data: { metafieldsSet: { userErrors: [] } } }) };
      },
    };

    await deleteWidget(admin, shop.id, widget.id);

    expect(capturedSetVariables).toEqual(
      expectedMetafields({ published: false, targetRule: { type: "all_products" } }),
    );
  });

  it("refuses to update, delete, or retarget a widget belonging to a different shop", async () => {
    const shopA = await getOrCreateShop("widget-idor-a.myshopify.com");
    const shopB = await getOrCreateShop("widget-idor-b.myshopify.com");
    const widget = await createWidget(shopA.id, "CAROUSEL", "A's widget", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
    });
    const { admin } = createRecordingAdmin();

    await expect(
      updateWidget(admin, shopB.id, widget.id, { name: "Hijacked" }),
    ).rejects.toThrow();
    await expect(
      updateWidgetTargetRule(admin, shopB.id, widget.id, { type: "all_products" }),
    ).rejects.toThrow();
    await expect(
      updateWidgetFeaturedReel(admin, shopB.id, widget.id, "gid://shopify/Metaobject/1"),
    ).rejects.toThrow();
    await expect(
      updateWidgetReels(admin, shopB.id, widget.id, []),
    ).rejects.toThrow();
    // deleteWidget is a no-op (not a throw) for a widget outside the given
    // shop, since the route always 404s before reaching it anyway.
    await deleteWidget(admin, shopB.id, widget.id);

    const stillThere = await getWidget(shopA.id, widget.id);
    expect(stillThere?.name).toBe("A's widget");
  });

  it("gets a widget scoped to its shop, returns null for a different shop or missing id", async () => {
    const shopA = await getOrCreateShop("widget-get-a.myshopify.com");
    const shopB = await getOrCreateShop("widget-get-b.myshopify.com");
    const widget = await createWidget(shopA.id, "GRID", "A grid", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
    });

    const found = await getWidget(shopA.id, widget.id);
    expect(found?.id).toBe(widget.id);

    const wrongShop = await getWidget(shopB.id, widget.id);
    expect(wrongShop).toBeNull();

    const missing = await getWidget(shopA.id, "nonexistent-id");
    expect(missing).toBeNull();
  });

  it("updates a widget's name and published flag", async () => {
    const shop = await getOrCreateShop("widget-update.myshopify.com");
    const widget = await createWidget(shop.id, "CAROUSEL", "Original name", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
    });
    const { admin } = createRecordingAdmin();

    const updated = await updateWidget(admin, shop.id, widget.id, {
      name: "Renamed carousel",
      published: true,
    });

    expect(updated.name).toBe("Renamed carousel");
    expect(updated.published).toBe(true);
  });

  it("updates only the provided fields, leaving others unchanged", async () => {
    const shop = await getOrCreateShop("widget-partial-update.myshopify.com");
    const widget = await createWidget(shop.id, "STORIES", "Keep my name", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
    });
    const { admin } = createRecordingAdmin();

    const updated = await updateWidget(admin, shop.id, widget.id, { published: true });

    expect(updated.name).toBe("Keep my name");
    expect(updated.published).toBe(true);
  });

  it("block widgets of one kind can all be live: publishing one leaves the others live", async () => {
    const shop = await getOrCreateShop("widget-multi-live.myshopify.com");
    const admin = { graphql: async () => ({ json: async () => ({ data: { shop: { id: "gid://shopify/Shop/1" }, metafieldsSet: { userErrors: [] } } }) }) };
    const first = await createWidget(shop.id, "CAROUSEL", "First", { templateStyle: "classic", targetRule: { type: "all_products" } });
    const second = await createWidget(shop.id, "CAROUSEL", "Second", { templateStyle: "classic", targetRule: { type: "all_products" } });
    await updateWidget(admin, shop.id, first.id, { published: true });
    await updateWidget(admin, shop.id, second.id, { published: true });
    expect((await getWidget(shop.id, first.id))?.published).toBe(true);
    expect((await getWidget(shop.id, second.id))?.published).toBe(true);
  });

  it("publishing a floating video unpublishes the other live one (one app embed per store)", async () => {
    const shop = await getOrCreateShop("widget-exclusive.myshopify.com");
    const first = await createWidget(shop.id, "REEL_POPS", "First", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
    });
    const second = await createWidget(shop.id, "REEL_POPS", "Second", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
    });
    await updateWidget(
      { graphql: async () => ({ json: async () => ({ data: { shop: { id: "gid://shopify/Shop/1" }, metafieldsSet: { userErrors: [] } } }) }) },
      shop.id,
      first.id,
      { published: true },
    );

    const secondPublishedResult = await updateWidget(
      { graphql: async () => ({ json: async () => ({ data: { shop: { id: "gid://shopify/Shop/1" }, metafieldsSet: { userErrors: [] } } }) }) },
      shop.id,
      second.id,
      { published: true },
    );

    const firstAfter = await getWidget(shop.id, first.id);
    expect(firstAfter?.published).toBe(false);
    expect(secondPublishedResult.published).toBe(true);
  });

  it("publishing a widget does not unpublish a widget of a different type or shop", async () => {
    const shopA = await getOrCreateShop("widget-exclusive-a.myshopify.com");
    const shopB = await getOrCreateShop("widget-exclusive-b.myshopify.com");
    const sameShopDifferentType = await createWidget(shopA.id, "CAROUSEL", "Carousel", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
    });
    const differentShop = await createWidget(shopB.id, "PRODUCT_PAGE_REELS", "Other shop", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
    });
    await setWidgetPublished(sameShopDifferentType.id, true);
    await setWidgetPublished(differentShop.id, true);
    const target = await createWidget(shopA.id, "PRODUCT_PAGE_REELS", "Target", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
    });
    const admin = { graphql: async () => ({ json: async () => ({ data: { shop: { id: "gid://shopify/Shop/1" }, metafieldsSet: { userErrors: [] } } }) }) };

    await updateWidget(admin, shopA.id, target.id, { published: true });

    const sameShopDifferentTypeAfter = await getWidget(shopA.id, sameShopDifferentType.id);
    const differentShopAfter = await getWidget(shopB.id, differentShop.id);
    expect(sameShopDifferentTypeAfter?.published).toBe(true);
    expect(differentShopAfter?.published).toBe(true);
  });

  it("updates a widget's targetRule to specific product handles", async () => {
    const shop = await getOrCreateShop("widget-target-handles.myshopify.com");
    const widget = await createWidget(shop.id, "REEL_POPS", "Targeted pop", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
    });
    const { admin } = createRecordingAdmin();

    const updated = await updateWidgetTargetRule(admin, shop.id, widget.id, {
      type: "handles",
      handles: ["blue-shirt", "red-hat"],
    });

    expect(updated.config).toEqual({
      templateStyle: "classic",
      targetRule: { type: "handles", handles: ["blue-shirt", "red-hat"] },
    });
  });

  it("updates a widget's targetRule to specific collection handles", async () => {
    const shop = await getOrCreateShop("widget-target-collections.myshopify.com");
    const widget = await createWidget(shop.id, "REEL_POPS", "Targeted pop", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
    });
    const { admin } = createRecordingAdmin();

    const updated = await updateWidgetTargetRule(admin, shop.id, widget.id, {
      type: "collections",
      handles: ["summer-sale", "new-arrivals"],
    });

    expect(updated.config).toEqual({
      templateStyle: "classic",
      targetRule: { type: "collections", handles: ["summer-sale", "new-arrivals"] },
    });
  });

  it("resets a widget's targetRule to all_products, preserving other config keys", async () => {
    const shop = await getOrCreateShop("widget-target-reset.myshopify.com");
    const widget = await createWidget(shop.id, "REEL_POPS", "Reset pop", {
      templateStyle: "bold",
      targetRule: { type: "handles", handles: ["old-handle"] },
    });
    const { admin } = createRecordingAdmin();

    const updated = await updateWidgetTargetRule(admin, shop.id, widget.id, { type: "all_products" });

    expect(updated.config).toEqual({
      templateStyle: "bold",
      targetRule: { type: "all_products" },
    });
  });

  it("syncs the shop metafield when targetRule changes on a published PRODUCT_PAGE_REELS widget", async () => {
    const shop = await getOrCreateShop("widget-target-sync.myshopify.com");
    const widget = await createWidget(shop.id, "PRODUCT_PAGE_REELS", "Synced", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
    });
    await setWidgetPublished(widget.id, true);
    let capturedSetVariables: Record<string, unknown> | undefined;
    const admin = {
      graphql: async (query: string, options?: { variables?: Record<string, unknown> }) => {
        if (query.includes("GetShopId")) {
          return { json: async () => ({ data: { shop: { id: "gid://shopify/Shop/1" } } }) };
        }
        if (query.includes("WidgetEntry")) return { json: async () => ({ data: {} }) };
        capturedSetVariables = options?.variables;
        return { json: async () => ({ data: { metafieldsSet: { userErrors: [] } } }) };
      },
    };

    await updateWidgetTargetRule(admin, shop.id, widget.id, {
      type: "handles",
      handles: ["blue-shirt"],
    });

    expect(capturedSetVariables).toEqual(
      expectedMetafields({
        published: true,
        targetRule: { type: "handles", handles: ["blue-shirt"] },
      }),
    );
  });

  describe("shop metafield reflects the live widget, not the widget just touched", () => {
    async function seedLiveAndDraft(domain: string) {
      const shop = await getOrCreateShop(domain);
      const live = await createWidget(shop.id, "PRODUCT_PAGE_REELS", "Live A", {
        templateStyle: "classic",
        targetRule: { type: "handles", handles: ["live-product"] },
      });
      await setWidgetPublished(live.id, true);
      const draft = await createWidget(shop.id, "PRODUCT_PAGE_REELS", "Draft B", {
        templateStyle: "classic",
        targetRule: { type: "handles", handles: ["draft-product"] },
      });
      return { shop, live, draft };
    }

    const liveValue = {
      published: true,
      targetRule: { type: "handles", handles: ["live-product"] },
    };

    it("renaming an unrelated draft widget does not clobber the live widget's state", async () => {
      const { shop, draft } = await seedLiveAndDraft("widget-clobber-rename.myshopify.com");
      const { admin, recorder } = createRecordingAdmin();

      await updateWidget(admin, shop.id, draft.id, { name: "Draft B renamed" });

      expect(recorder.variables).toEqual(expectedMetafields(liveValue));
    });

    it("changing an unrelated draft widget's targetRule does not clobber the live widget's state", async () => {
      const { shop, draft } = await seedLiveAndDraft("widget-clobber-target.myshopify.com");
      const { admin, recorder } = createRecordingAdmin();

      await updateWidgetTargetRule(admin, shop.id, draft.id, {
        type: "handles",
        handles: ["some-other-product"],
      });

      expect(recorder.variables).toEqual(expectedMetafields(liveValue));
    });

    it("deleting an unrelated draft widget does not clobber the live widget's state", async () => {
      const { shop, draft } = await seedLiveAndDraft("widget-clobber-delete.myshopify.com");
      const { admin, recorder } = createRecordingAdmin();

      await deleteWidget(admin, shop.id, draft.id);

      // A draft was never on the storefront, so deleting it writes nothing.
      expect(recorder.callCount).toBe(0);
    });

    it("editing a widget of a different kind syncs only that kind's own metafield, not the reels widget's", async () => {
      const { shop } = await seedLiveAndDraft("widget-clobber-other-kind.myshopify.com");
      const carousel = await createWidget(shop.id, "CAROUSEL", "A carousel", {
        templateStyle: "classic",
        targetRule: { type: "all_products" },
      });
      const { admin, recorder } = createRecordingAdmin();

      await updateWidget(admin, shop.id, carousel.id, { name: "Renamed carousel", published: true });

      // Sync is scoped per-kind now, so publishing the carousel writes only
      // the carousel's own metafield, it never touches (and so can't
      // clobber) the unrelated live PRODUCT_PAGE_REELS widget's metafield.
      expect(recorder.variables).toEqual({
        metafields: [
          {
            ownerId: "gid://shopify/Shop/1",
            namespace: "$app",
            key: "stacked_carousel_widget",
            type: "json",
            value: JSON.stringify({ published: true, targetRule: { type: "all_products" }, style: {}, deviceVisibility: "all", pageTypes: [] }),
          },
          {
            ownerId: "gid://shopify/Shop/1",
            namespace: "$app",
            key: "stacked_carousel_widget_reels",
            type: "list.metaobject_reference",
            value: JSON.stringify([]),
          },
        ],
      });
    });
  });
});

describe("syncShopWidgetState", () => {
  beforeEach(async () => {
    await prisma.widget.deleteMany();
    await prisma.shop.deleteMany();
  });

  it("writes a shop-level $app metafield derived from the shop's published PRODUCT_PAGE_REELS widget", async () => {
    const shop = await getOrCreateShop("sync-state-published.myshopify.com");
    const widget = await createWidget(shop.id, "PRODUCT_PAGE_REELS", "Live", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
    });
    await setWidgetPublished(widget.id, true);
    const { admin, recorder } = createRecordingAdmin();

    await syncShopWidgetState(admin, shop.id, "PRODUCT_PAGE_REELS");

    expect(recorder.variables).toEqual(
      expectedMetafields({ published: true, targetRule: { type: "all_products" } }),
    );
  });

  it("writes published:false when the shop has a PRODUCT_PAGE_REELS widget but none published", async () => {
    const shop = await getOrCreateShop("sync-state-draft.myshopify.com");
    await createWidget(shop.id, "PRODUCT_PAGE_REELS", "Draft", {
      templateStyle: "classic",
      targetRule: { type: "handles", handles: ["x"] },
    });
    const { admin, recorder } = createRecordingAdmin();

    await syncShopWidgetState(admin, shop.id, "PRODUCT_PAGE_REELS");

    expect(recorder.variables).toEqual(
      expectedMetafields({ published: false, targetRule: { type: "all_products" } }),
    );
  });

  it("makes no Shopify calls for a shop with no PRODUCT_PAGE_REELS widget", async () => {
    const shop = await getOrCreateShop("sync-state-none.myshopify.com");
    await createWidget(shop.id, "CAROUSEL", "Carousel", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
    });
    const { admin, recorder } = createRecordingAdmin();

    await syncShopWidgetState(admin, shop.id, "PRODUCT_PAGE_REELS");

    expect(recorder.callCount).toBe(0);
  });

  it("writes published:false anyway when forced (e.g. the last reels widget was just deleted)", async () => {
    const shop = await getOrCreateShop("sync-state-forced.myshopify.com");
    const { admin, recorder } = createRecordingAdmin();

    await syncShopWidgetState(admin, shop.id, "PRODUCT_PAGE_REELS", { force: true });

    expect(recorder.variables).toEqual(
      expectedMetafields({ published: false, targetRule: { type: "all_products" } }),
    );
  });

  it("throws if the metafieldsSet mutation returns userErrors", async () => {
    const shop = await getOrCreateShop("sync-state-errors.myshopify.com");
    const admin = {
      graphql: async (query: string) => {
        if (query.includes("GetShopId")) {
          return { json: async () => ({ data: { shop: { id: "gid://shopify/Shop/1" } } }) };
        }
        return {
          json: async () => ({
            data: {
              metafieldsSet: {
                userErrors: [{ field: ["metafields", "0", "value"], message: "bad value" }],
              },
            },
          }),
        };
      },
    };

    await expect(
      syncShopWidgetState(admin, shop.id, "PRODUCT_PAGE_REELS", { force: true }),
    ).rejects.toThrow("bad value");
  });

  it("syncs a different kind to its own metafield key", async () => {
    const shop = await getOrCreateShop("sync-state-carousel.myshopify.com");
    const widget = await createWidget(shop.id, "CAROUSEL", "Live carousel", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
    });
    await setWidgetPublished(widget.id, true);
    const { admin, recorder } = createRecordingAdmin();

    await syncShopWidgetState(admin, shop.id, "CAROUSEL");

    expect(recorder.variables).toEqual({
      metafields: [
        {
          ownerId: "gid://shopify/Shop/1",
          namespace: "$app",
          key: "stacked_carousel_widget",
          type: "json",
          value: JSON.stringify({ published: true, targetRule: { type: "all_products" }, style: {}, deviceVisibility: "all", pageTypes: [] }),
        },
        {
          ownerId: "gid://shopify/Shop/1",
          namespace: "$app",
          key: "stacked_carousel_widget_reels",
          type: "list.metaobject_reference",
          value: JSON.stringify([]),
        },
      ],
    });
  });

  it("makes no Shopify calls for GRID, which has no sync config", async () => {
    const shop = await getOrCreateShop("sync-state-grid.myshopify.com");
    await createWidget(shop.id, "GRID", "A grid", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
    });
    const { admin, recorder } = createRecordingAdmin();

    await syncShopWidgetState(admin, shop.id, "GRID");

    expect(recorder.callCount).toBe(0);
  });

  it("includes the featured-reel reference field for SINGLE_VIDEO when one is set", async () => {
    const shop = await getOrCreateShop("sync-state-single-video.myshopify.com");
    const widget = await createWidget(shop.id, "SINGLE_VIDEO", "Featured video", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
      featuredReelId: "gid://shopify/Metaobject/999",
    });
    await setWidgetPublished(widget.id, true);
    const { admin, recorder } = createRecordingAdmin();

    await syncShopWidgetState(admin, shop.id, "SINGLE_VIDEO");

    expect(recorder.variables).toEqual({
      metafields: [
        {
          ownerId: "gid://shopify/Shop/1",
          namespace: "$app",
          key: "single_video_widget",
          type: "json",
          value: JSON.stringify({ published: true, targetRule: { type: "all_products" }, style: {}, deviceVisibility: "all", pageTypes: [] }),
        },
        {
          ownerId: "gid://shopify/Shop/1",
          namespace: "$app",
          key: "single_video_featured_reel",
          type: "metaobject_reference",
          value: "gid://shopify/Metaobject/999",
        },
      ],
    });
  });

  it("omits the featured-reel field for SINGLE_VIDEO when none is set", async () => {
    const shop = await getOrCreateShop("sync-state-single-video-none.myshopify.com");
    const widget = await createWidget(shop.id, "SINGLE_VIDEO", "No reel yet", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
    });
    await setWidgetPublished(widget.id, true);
    const { admin, recorder } = createRecordingAdmin();

    await syncShopWidgetState(admin, shop.id, "SINGLE_VIDEO");

    expect(recorder.variables).toEqual({
      metafields: [
        {
          ownerId: "gid://shopify/Shop/1",
          namespace: "$app",
          key: "single_video_widget",
          type: "json",
          value: JSON.stringify({ published: true, targetRule: { type: "all_products" }, style: {}, deviceVisibility: "all", pageTypes: [] }),
        },
      ],
    });
  });

  it("includes the featured-reel reference field for ADD_TO_CART_VIDEO when one is set", async () => {
    const shop = await getOrCreateShop("sync-state-add-to-cart-video.myshopify.com");
    const widget = await createWidget(shop.id, "ADD_TO_CART_VIDEO", "ATC video", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
      featuredReelId: "gid://shopify/Metaobject/777",
    });
    await setWidgetPublished(widget.id, true);
    const { admin, recorder } = createRecordingAdmin();

    await syncShopWidgetState(admin, shop.id, "ADD_TO_CART_VIDEO");

    expect(recorder.variables).toEqual({
      metafields: [
        {
          ownerId: "gid://shopify/Shop/1",
          namespace: "$app",
          key: "add_to_cart_video_widget",
          type: "json",
          value: JSON.stringify({ published: true, targetRule: { type: "all_products" }, style: {}, deviceVisibility: "all", pageTypes: [] }),
        },
        {
          ownerId: "gid://shopify/Shop/1",
          namespace: "$app",
          key: "add_to_cart_video_featured_reel",
          type: "metaobject_reference",
          value: "gid://shopify/Metaobject/777",
        },
      ],
    });
  });

  it("includes the reel-list reference field for PRODUCT_PAGE_REELS when non-empty", async () => {
    const shop = await getOrCreateShop("sync-state-reel-list.myshopify.com");
    const widget = await createWidget(shop.id, "PRODUCT_PAGE_REELS", "Curated", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
      reelIds: ["gid://shopify/Metaobject/10", "gid://shopify/Metaobject/11"],
    });
    await setWidgetPublished(widget.id, true);
    const { admin, recorder } = createRecordingAdmin();

    await syncShopWidgetState(admin, shop.id, "PRODUCT_PAGE_REELS");

    expect(recorder.variables).toEqual({
      metafields: [
        {
          ownerId: "gid://shopify/Shop/1",
          namespace: "$app",
          key: "product_page_reels_widget",
          type: "json",
          value: JSON.stringify({ published: true, targetRule: { type: "all_products" }, style: {}, deviceVisibility: "all", pageTypes: [] }),
        },
        {
          ownerId: "gid://shopify/Shop/1",
          namespace: "$app",
          key: "product_page_reels_widget_reels",
          type: "list.metaobject_reference",
          value: JSON.stringify(["gid://shopify/Metaobject/10", "gid://shopify/Metaobject/11"]),
        },
      ],
    });
  });

  it("writes the reel-list field as an empty array for PRODUCT_PAGE_REELS when reelIds is empty or unset", async () => {
    const shop = await getOrCreateShop("sync-state-reel-list-empty.myshopify.com");
    const widget = await createWidget(shop.id, "PRODUCT_PAGE_REELS", "No reels yet", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
    });
    await setWidgetPublished(widget.id, true);
    const { admin, recorder } = createRecordingAdmin();

    await syncShopWidgetState(admin, shop.id, "PRODUCT_PAGE_REELS");

    expect(recorder.variables).toEqual({
      metafields: [
        {
          ownerId: "gid://shopify/Shop/1",
          namespace: "$app",
          key: "product_page_reels_widget",
          type: "json",
          value: JSON.stringify({ published: true, targetRule: { type: "all_products" }, style: {}, deviceVisibility: "all", pageTypes: [] }),
        },
        {
          ownerId: "gid://shopify/Shop/1",
          namespace: "$app",
          key: "product_page_reels_widget_reels",
          type: "list.metaobject_reference",
          value: JSON.stringify([]),
        },
      ],
    });
  });

  it("clears a previously-written reel list to an empty array once a widget's reels are all removed", async () => {
    const shop = await getOrCreateShop("sync-state-reel-list-cleared.myshopify.com");
    const widget = await createWidget(shop.id, "PRODUCT_PAGE_REELS", "Was curated", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
      reelIds: ["gid://shopify/Metaobject/10", "gid://shopify/Metaobject/11"],
    });
    await setWidgetPublished(widget.id, true);
    const { admin, recorder } = createRecordingAdmin();

    await updateWidgetReels(admin, shop.id, widget.id, []);

    expect(recorder.variables).toEqual({
      metafields: [
        {
          ownerId: "gid://shopify/Shop/1",
          namespace: "$app",
          key: "product_page_reels_widget",
          type: "json",
          value: JSON.stringify({ published: true, targetRule: { type: "all_products" }, style: {}, deviceVisibility: "all", pageTypes: [] }),
        },
        {
          ownerId: "gid://shopify/Shop/1",
          namespace: "$app",
          key: "product_page_reels_widget_reels",
          type: "list.metaobject_reference",
          value: JSON.stringify([]),
        },
      ],
    });
  });

  it("includes the reel-list reference field for CAROUSEL under its own key", async () => {
    const shop = await getOrCreateShop("sync-state-carousel-reels.myshopify.com");
    const widget = await createWidget(shop.id, "CAROUSEL", "Deck", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
      reelIds: ["gid://shopify/Metaobject/20"],
    });
    await setWidgetPublished(widget.id, true);
    const { admin, recorder } = createRecordingAdmin();

    await syncShopWidgetState(admin, shop.id, "CAROUSEL");

    expect(recorder.variables).toEqual({
      metafields: [
        {
          ownerId: "gid://shopify/Shop/1",
          namespace: "$app",
          key: "stacked_carousel_widget",
          type: "json",
          value: JSON.stringify({ published: true, targetRule: { type: "all_products" }, style: {}, deviceVisibility: "all", pageTypes: [] }),
        },
        {
          ownerId: "gid://shopify/Shop/1",
          namespace: "$app",
          key: "stacked_carousel_widget_reels",
          type: "list.metaobject_reference",
          value: JSON.stringify(["gid://shopify/Metaobject/20"]),
        },
      ],
    });
  });
});

describe("updateWidgetFeaturedReel", () => {
  beforeEach(async () => {
    await prisma.widget.deleteMany();
    await prisma.shop.deleteMany();
  });

  it("sets featuredReelId on the widget's config and syncs", async () => {
    const shop = await getOrCreateShop("featured-reel-set.myshopify.com");
    const widget = await createWidget(shop.id, "SINGLE_VIDEO", "Featured", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
    });
    await setWidgetPublished(widget.id, true);
    const { admin, recorder } = createRecordingAdmin();

    const updated = await updateWidgetFeaturedReel(admin, shop.id, widget.id, "gid://shopify/Metaobject/42");

    expect((updated.config as { featuredReelId?: string }).featuredReelId).toBe(
      "gid://shopify/Metaobject/42",
    );
    expect(recorder.variables).toEqual({
      metafields: [
        {
          ownerId: "gid://shopify/Shop/1",
          namespace: "$app",
          key: "single_video_widget",
          type: "json",
          value: JSON.stringify({ published: true, targetRule: { type: "all_products" }, style: {}, deviceVisibility: "all", pageTypes: [] }),
        },
        {
          ownerId: "gid://shopify/Shop/1",
          namespace: "$app",
          key: "single_video_featured_reel",
          type: "metaobject_reference",
          value: "gid://shopify/Metaobject/42",
        },
      ],
    });
  });
});

describe("updateWidgetDeviceVisibility", () => {
  beforeEach(async () => {
    await prisma.widget.deleteMany();
    await prisma.shop.deleteMany();
  });

  it("sets deviceVisibility on the widget's config and syncs it into the metafield", async () => {
    const shop = await getOrCreateShop("device-visibility.myshopify.com");
    const widget = await createWidget(shop.id, "SINGLE_VIDEO", "Desktop only", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
    });
    await setWidgetPublished(widget.id, true);
    const { admin, recorder } = createRecordingAdmin();

    const updated = await updateWidgetDeviceVisibility(admin, shop.id, widget.id, "desktop");

    expect((updated.config as { deviceVisibility?: string }).deviceVisibility).toBe("desktop");
    expect(recorder.variables).toEqual({
      metafields: [
        {
          ownerId: "gid://shopify/Shop/1",
          namespace: "$app",
          key: "single_video_widget",
          type: "json",
          value: JSON.stringify({
            published: true,
            targetRule: { type: "all_products" },
            style: {},
            deviceVisibility: "desktop",
            pageTypes: [],
          }),
        },
      ],
    });
  });
});

describe("updateWidgetPageTypes", () => {
  beforeEach(async () => {
    await prisma.widget.deleteMany();
    await prisma.shop.deleteMany();
  });

  it("sets pageTypes on the widget's config and syncs it into the metafield", async () => {
    const shop = await getOrCreateShop("page-types.myshopify.com");
    const widget = await createWidget(shop.id, "SINGLE_VIDEO", "Home page only", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
    });
    await setWidgetPublished(widget.id, true);
    const { admin, recorder } = createRecordingAdmin();

    const updated = await updateWidgetPageTypes(admin, shop.id, widget.id, ["index"]);

    expect((updated.config as { pageTypes?: string[] }).pageTypes).toEqual(["index"]);
    expect(recorder.variables).toEqual({
      metafields: [
        {
          ownerId: "gid://shopify/Shop/1",
          namespace: "$app",
          key: "single_video_widget",
          type: "json",
          value: JSON.stringify({
            published: true,
            targetRule: { type: "all_products" },
            style: {},
            deviceVisibility: "all",
            pageTypes: ["index"],
          }),
        },
      ],
    });
  });
});

describe("updateWidgetReels", () => {
  beforeEach(async () => {
    await prisma.widget.deleteMany();
    await prisma.shop.deleteMany();
  });

  it("sets reelIds on the widget's config, preserving order, and syncs", async () => {
    const shop = await getOrCreateShop("reels-set.myshopify.com");
    const widget = await createWidget(shop.id, "CAROUSEL", "Deck", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
    });
    await setWidgetPublished(widget.id, true);
    const { admin, recorder } = createRecordingAdmin();

    const updated = await updateWidgetReels(admin, shop.id, widget.id, [
      "gid://shopify/Metaobject/2",
      "gid://shopify/Metaobject/1",
    ]);

    expect((updated.config as { reelIds?: string[] }).reelIds).toEqual([
      "gid://shopify/Metaobject/2",
      "gid://shopify/Metaobject/1",
    ]);
    expect(recorder.variables).toEqual({
      metafields: [
        {
          ownerId: "gid://shopify/Shop/1",
          namespace: "$app",
          key: "stacked_carousel_widget",
          type: "json",
          value: JSON.stringify({ published: true, targetRule: { type: "all_products" }, style: {}, deviceVisibility: "all", pageTypes: [] }),
        },
        {
          ownerId: "gid://shopify/Shop/1",
          namespace: "$app",
          key: "stacked_carousel_widget_reels",
          type: "list.metaobject_reference",
          value: JSON.stringify(["gid://shopify/Metaobject/2", "gid://shopify/Metaobject/1"]),
        },
      ],
    });
  });

  it("syncing an unpublished widget's reel list writes an empty reel list (published:false wins)", async () => {
    const shop = await getOrCreateShop("reels-set-unpublished.myshopify.com");
    const widget = await createWidget(shop.id, "CAROUSEL", "Draft deck", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
    });
    const { admin, recorder } = createRecordingAdmin();

    await updateWidgetReels(admin, shop.id, widget.id, ["gid://shopify/Metaobject/5"]);

    // Widget was never published, so syncShopWidgetState finds no "live"
    // widget for this kind, it writes published:false and, since `live`
    // is null, an empty reel list (the reference field is only ever built
    // from the DB's live/published widget's config, never from whichever
    // widget was just touched, and is always written, even empty, so a
    // stale reel list from a previously-live widget of this kind gets
    // cleared too).
    expect(recorder.variables).toEqual({
      metafields: [
        {
          ownerId: "gid://shopify/Shop/1",
          namespace: "$app",
          key: "stacked_carousel_widget",
          type: "json",
          value: JSON.stringify({ published: false, targetRule: { type: "all_products" }, style: {}, deviceVisibility: "all", pageTypes: [] }),
        },
        {
          ownerId: "gid://shopify/Shop/1",
          namespace: "$app",
          key: "stacked_carousel_widget_reels",
          type: "list.metaobject_reference",
          value: JSON.stringify([]),
        },
      ],
    });
  });
});

describe("saveWidgetSettings", () => {
  beforeEach(async () => {
    await prisma.widget.deleteMany();
    await prisma.shop.deleteMany();
  });

  it("writes name, publish state and config in one save and syncs once", async () => {
    const shop = await getOrCreateShop("save-settings.myshopify.com");
    const widget = await createWidget(shop.id, "PRODUCT_PAGE_REELS", "Old", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
    });
    const { admin, recorder } = createRecordingAdmin();

    const saved = await saveWidgetSettings(admin, shop.id, widget.id, {
      name: "New",
      published: true,
      targetRule: { type: "handles", handles: ["shirt"] },
      deviceVisibility: "mobile",
      pageTypes: ["product"],
      reelIds: ["gid://shopify/Metaobject/1"],
      style: { heading: "Watch" },
    });

    expect(saved.name).toBe("New");
    expect(saved.published).toBe(true);
    expect(saved.config).toMatchObject({
      templateStyle: "classic",
      targetRule: { type: "handles", handles: ["shirt"] },
      deviceVisibility: "mobile",
      pageTypes: ["product"],
      reelIds: ["gid://shopify/Metaobject/1"],
      style: { heading: "Watch" },
    });
    // GetShopId + metafieldsSet
    expect(recorder.callCount).toBe(2);
    expect(recorder.variables).toEqual(
      expectedMetafields(
        {
          published: true,
          targetRule: { type: "handles", handles: ["shirt"] },
          style: { heading: "Watch" },
          deviceVisibility: "mobile",
          pageTypes: ["product"],
        },
        ["gid://shopify/Metaobject/1"],
      ),
    );
  });

  it("publishing a floating video unpublishes the other live one", async () => {
    const shop = await getOrCreateShop("save-settings-sibling.myshopify.com");
    const live = await createWidget(shop.id, "REEL_POPS", "Live", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
    });
    await setWidgetPublished(live.id, true);
    const draft = await createWidget(shop.id, "REEL_POPS", "Draft", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
    });
    const { admin } = createRecordingAdmin();

    await saveWidgetSettings(admin, shop.id, draft.id, {
      name: "Draft",
      published: true,
      targetRule: { type: "all_products" },
      deviceVisibility: "all",
      pageTypes: [],
      style: {},
    });

    expect((await getWidget(shop.id, live.id))?.published).toBe(false);
    expect((await getWidget(shop.id, draft.id))?.published).toBe(true);
  });

  it("syncs REEL_POPS per-product video overrides and clears them when emptied", async () => {
    const shop = await getOrCreateShop("reel-pops-product-reels.myshopify.com");
    const widget = await createWidget(shop.id, "REEL_POPS", "Floating", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
    });
    const { admin, recorder } = createRecordingAdmin();

    await saveWidgetSettings(admin, shop.id, widget.id, {
      name: "Floating",
      published: true,
      targetRule: { type: "all_products" },
      deviceVisibility: "all",
      pageTypes: [],
      featuredReelId: "gid://shopify/Metaobject/1",
      productReels: [
        { productId: "gid://shopify/Product/10", handle: "shirt", title: "Shirt", reelId: "gid://shopify/Metaobject/2" },
        { productId: "gid://shopify/Product/11", handle: "hat", title: "Hat", reelId: "gid://shopify/Metaobject/2" },
        { productId: "gid://shopify/Product/12", handle: "boots", title: "Boots", reelId: "gid://shopify/Metaobject/3" },
      ],
      style: {},
    });

    expect(recorder.variables).toEqual({
      metafields: [
        {
          ownerId: "gid://shopify/Shop/1",
          namespace: "$app",
          key: "reel_pops_widget",
          type: "json",
          value: JSON.stringify({
            published: true,
            targetRule: { type: "all_products" },
            style: {},
            deviceVisibility: "all",
            pageTypes: [],
            productReels: {
              "10": "gid://shopify/Metaobject/2",
              "11": "gid://shopify/Metaobject/2",
              "12": "gid://shopify/Metaobject/3",
            },
          }),
        },
        {
          ownerId: "gid://shopify/Shop/1",
          namespace: "$app",
          key: "reel_pops_featured_reel",
          type: "metaobject_reference",
          value: "gid://shopify/Metaobject/1",
        },
        {
          ownerId: "gid://shopify/Shop/1",
          namespace: "$app",
          key: "reel_pops_product_reels",
          type: "list.metaobject_reference",
          value: JSON.stringify(["gid://shopify/Metaobject/2", "gid://shopify/Metaobject/3"]),
        },
      ],
    });

    const deletedKeys: string[] = [];
    const clearAdmin = {
      graphql: async (query: string, options?: { variables?: Record<string, unknown> }) => {
        if (query.includes("GetShopId")) return { json: async () => ({ data: { shop: { id: "gid://shopify/Shop/1" } } }) };
        if (query.includes("ClearFeaturedReel")) {
          const mfs = (options?.variables as { metafields: { key: string }[] }).metafields;
          deletedKeys.push(...mfs.map((m) => m.key));
          return { json: async () => ({ data: { metafieldsDelete: { userErrors: [] } } }) };
        }
        return { json: async () => ({ data: { metafieldsSet: { userErrors: [] } } }) };
      },
    };
    await saveWidgetSettings(clearAdmin, shop.id, widget.id, {
      name: "Floating",
      published: true,
      targetRule: { type: "all_products" },
      deviceVisibility: "all",
      pageTypes: [],
      featuredReelId: "gid://shopify/Metaobject/1",
      productReels: [],
      style: {},
    });
    expect(deletedKeys).toEqual(["reel_pops_product_reels"]);
  });
});

describe("removeReelFromWidgets", () => {
  beforeEach(async () => {
    await prisma.widget.deleteMany();
    await prisma.shop.deleteMany();
  });

  it("drops a deleted reel from curated lists and featured slots, and re-syncs only those kinds", async () => {
    const shop = await getOrCreateShop("remove-reel.myshopify.com");
    const gone = "gid://shopify/Metaobject/5";
    const keep = "gid://shopify/Metaobject/6";
    const list = await createWidget(shop.id, "PRODUCT_PAGE_REELS", "List", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
      reelIds: [keep, gone],
    });
    const featured = await createWidget(shop.id, "SINGLE_VIDEO", "Featured", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
      featuredReelId: gone,
    });
    const untouched = await createWidget(shop.id, "CAROUSEL", "Other", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
      reelIds: [keep],
    });
    const pop = await createWidget(shop.id, "REEL_POPS", "Pop", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
      productReels: [
        { productId: "gid://shopify/Product/1", handle: "shirt", title: "Shirt", reelId: gone },
        { productId: "gid://shopify/Product/2", handle: "hat", title: "Hat", reelId: keep },
      ],
    });
    const synced: string[] = [];
    const admin = {
      graphql: async (query: string, options?: { variables?: Record<string, unknown> }) => {
        if (query.includes("GetShopId")) {
          return { json: async () => ({ data: { shop: { id: "gid://shopify/Shop/1" } } }) };
        }
        // Featured kinds clear their featured-reel metafield (metafieldsDelete)
        // before writing state; record only the state writes.
        if (query.includes("ClearFeaturedReel")) {
          return { json: async () => ({ data: { metafieldsDelete: { userErrors: [] } } }) };
        }
        const metafields = (options?.variables as { metafields: { key: string }[] }).metafields;
        synced.push(metafields[0].key);
        return { json: async () => ({ data: { metafieldsSet: { userErrors: [] } } }) };
      },
    };

    await removeReelFromWidgets(admin, shop.id, gone);

    expect(((await getWidget(shop.id, list.id))!.config as { reelIds: string[] }).reelIds).toEqual([keep]);
    expect(((await getWidget(shop.id, featured.id))!.config as { featuredReelId?: string }).featuredReelId).toBeUndefined();
    expect(((await getWidget(shop.id, pop.id))!.config as { productReels?: { reelId: string }[] }).productReels).toEqual([
      { productId: "gid://shopify/Product/2", handle: "hat", title: "Hat", reelId: keep },
    ]);
    expect(((await getWidget(shop.id, untouched.id))!.config as { reelIds: string[] }).reelIds).toEqual([keep]);
    expect(synced.sort()).toEqual(["product_page_reels_widget", "reel_pops_widget", "single_video_widget"]);
  });
});

describe("deleteWidget", () => {
  beforeEach(async () => {
    await prisma.widget.deleteMany();
    await prisma.shop.deleteMany();
  });

  it("takes a live widget off the storefront before deleting its row", async () => {
    const shop = await getOrCreateShop("delete-live.myshopify.com");
    const live = await createWidget(shop.id, "PRODUCT_PAGE_REELS", "Live", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
    });
    await setWidgetPublished(live.id, true);
    const { admin, recorder } = createRecordingAdmin();

    await deleteWidget(admin, shop.id, live.id);

    expect(recorder.variables).toEqual(
      expectedMetafields({ published: false, targetRule: { type: "all_products" } }),
    );
    expect(await getWidget(shop.id, live.id)).toBeNull();
  });

  it("keeps the widget (unpublished) when the storefront sync fails, so it can be retried", async () => {
    const shop = await getOrCreateShop("delete-live-fail.myshopify.com");
    const live = await createWidget(shop.id, "PRODUCT_PAGE_REELS", "Live", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
    });
    await setWidgetPublished(live.id, true);
    const admin = {
      graphql: async (query: string) => {
        if (query.includes("GetShopId")) {
          return { json: async () => ({ data: { shop: { id: "gid://shopify/Shop/1" } } }) };
        }
        return { json: async () => ({ data: { metafieldsSet: { userErrors: [{ field: ["x"], message: "boom" }] } } }) };
      },
    };

    await expect(deleteWidget(admin, shop.id, live.id)).rejects.toThrow("boom");
    const remaining = await getWidget(shop.id, live.id);
    expect(remaining?.published).toBe(false);
  });
});

describe("syncShopWidgetState featured reel", () => {
  beforeEach(async () => {
    await prisma.widget.deleteMany();
    await prisma.shop.deleteMany();
  });

  it("deletes the featured-reel metafield when the live widget has none, so the store can't keep playing an old video", async () => {
    const shop = await getOrCreateShop("featured-clear.myshopify.com");
    const widget = await createWidget(shop.id, "SINGLE_VIDEO", "No video", {
      templateStyle: "classic",
      targetRule: { type: "all_products" },
    });
    await setWidgetPublished(widget.id, true);
    const queries: string[] = [];
    const deleted: unknown[] = [];
    const admin = {
      graphql: async (query: string, options?: { variables?: Record<string, unknown> }) => {
        queries.push(query);
        if (query.includes("GetShopId")) {
          return { json: async () => ({ data: { shop: { id: "gid://shopify/Shop/1" } } }) };
        }
        if (query.includes("ClearFeaturedReel")) {
          deleted.push(options?.variables);
          return { json: async () => ({ data: { metafieldsDelete: { userErrors: [] } } }) };
        }
        return { json: async () => ({ data: { metafieldsSet: { userErrors: [] } } }) };
      },
    };

    await syncShopWidgetState(admin, shop.id, "SINGLE_VIDEO");

    expect(deleted).toEqual([
      { metafields: [{ ownerId: "gid://shopify/Shop/1", namespace: "$app", key: "single_video_featured_reel" }] },
    ]);
  });
});
