// Live, approximate render of each storefront widget inside a mock page, so
// merchants see a change the moment they make it instead of saving and
// reloading their theme. Mirrors the shapes, spacing and style variables of
// extensions/shoppable-video-widgets/assets/*.css, keep the two in step when
// changing either.
import type { CSSProperties, KeyboardEvent } from "react";
import { useState } from "react";
import { animatedPreviewUrl } from "../../models/reel-media";
import type { WidgetKind, WidgetStyleConfig } from "../../models/widget-kinds";
import type { BrandConfig } from "../../models/brand";
import { BRAND_DEFAULTS } from "../../models/brand";
import styles from "./preview.module.css";
import { handleRovingKeys } from "./controls";
import { LivePreview } from "./LivePreview";
import type { LiveSource } from "./LivePreview";

export interface PreviewProduct {
  id: string;
  title: string;
  imageUrl: string | null;
  price: string;
  // Sample data only: real products reach the editor without one.
  compareAtPrice?: string;
  discountPercent?: number;
}

export interface PreviewReel {
  id: string;
  title: string;
  posterUrl?: string;
  durationSeconds?: number;
  coverTime?: number;
  // Shopify-hosted videos: played on hover in place of Stream's GIF.
  mp4Url?: string;
  products: PreviewProduct[];
}

const SAMPLE_POSTERS = [
  "linear-gradient(160deg, #d9c7b8, #8c6f5a)",
  "linear-gradient(160deg, #b9cbd6, #4f6b7d)",
  "linear-gradient(160deg, #d6d1b4, #7d7a4f)",
  "linear-gradient(160deg, #e0b9b9, #8a4f5a)",
  "linear-gradient(160deg, #c3c9e0, #565f8c)",
];

const SAMPLE_REELS: PreviewReel[] = ["Morning routine", "Styling tips", "Unboxing", "Behind the scenes", "How it fits"].map(
  (title, i) => ({
    id: `sample-${i}`,
    title,
    durationSeconds: [24, 41, 18, 33, 27][i],
    products: [
      {
        id: `p-${i}`,
        title: ["Linen shirt", "Canvas tote", "Ceramic mug", "Wool scarf", "Leather belt"][i],
        imageUrl: null,
        price: ["$48.00", "$32.00", "$18.00", "$56.00", "$40.00"][i],
        ...(i % 2 === 0 ? { compareAtPrice: ["$60.00", "", "$24.00", "", "$50.00"][i], discountPercent: [20, 0, 25, 0, 20][i] } : {}),
      },
      { id: `q-${i}`, title: "Everyday cap", imageUrl: null, price: "$24.00" },
    ],
  }),
);

const RADIUS = { sharp: "0px", rounded: "10px", soft: "18px" } as const;
const SHADOW = {
  none: "none",
  soft: "0 2px 10px rgb(0 0 0 / 0.10)",
  bold: "0 14px 32px rgb(0 0 0 / 0.24)",
} as const;

export function formatDuration(seconds?: number) {
  if (!seconds || !Number.isFinite(seconds)) return "";
  const s = Math.round(seconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

// `playing` swaps in Stream's short animated preview, the same clip the
// storefront plays on hover, so the mock moves like the real thing.
function Poster({
  reel,
  index,
  className,
  playing = false,
}: {
  reel: PreviewReel;
  index: number;
  className?: string;
  playing?: boolean;
}) {
  const gif = playing ? animatedPreviewUrl(reel.posterUrl, reel.coverTime) : null;
  const clip = playing && !gif && reel.mp4Url ? `${reel.mp4Url}#t=${reel.coverTime ?? 0}` : null;
  return (
    <div
      className={`${styles.poster} ${className ?? ""}`}
      style={{
        backgroundImage: reel.posterUrl ? `url("${reel.posterUrl}")` : SAMPLE_POSTERS[index % SAMPLE_POSTERS.length],
      }}
    >
      {gif && <img className={styles.posterGif} src={gif} alt="" />}
      {clip && <video className={styles.posterGif} src={clip} autoPlay muted loop playsInline aria-hidden="true" />}
    </div>
  );
}

// Shared by every mock trigger: hover/focus plays its preview, click or
// Enter opens that reel in the viewer preview.
interface Interact {
  hovered: number | null;
  bind: (
    index: number,
    title: string,
  ) => {
    role: "button";
    tabIndex: 0;
    "aria-label": string;
    "data-hit": "";
    onClick: () => void;
    onKeyDown: (event: KeyboardEvent) => void;
    onMouseEnter: () => void;
    onMouseLeave: () => void;
    onFocus: () => void;
    onBlur: () => void;
  };
}

function ProductThumb({ product, size }: { product: PreviewProduct; size: number }) {
  return (
    <span
      className={styles.productThumb}
      style={{
        width: size,
        height: size,
        backgroundImage: product.imageUrl ? `url("${product.imageUrl}")` : undefined,
      }}
    />
  );
}

function Skeleton({ w, h = 10, r = 4 }: { w: string | number; h?: number; r?: number }) {
  return <span className={styles.skeleton} style={{ width: w, height: h, borderRadius: r }} />;
}

export type Device = "desktop" | "mobile";
export type Mode = "page" | "viewer";
// The part of the widget being edited, outlined in the preview.
export type PreviewHighlight = "header" | "cards" | "layout" | "section";

// A size for the device being previewed: the phone value on mobile when
// one is set, else the desktop value (undefined = storefront default).
function sized(style: WidgetStyleConfig, key: keyof WidgetStyleConfig, mobileKey: keyof WidgetStyleConfig, device: Device) {
  const desktop = style[key] as number | undefined;
  if (device !== "mobile") return desktop;
  const mobile = style[mobileKey] as number | undefined;
  return mobile ?? desktop;
}

// Device and mode can be controlled by the editor (so its desktop/mobile
// size switch and the preview stay in step, and the Shopping tab can show the
// viewer); left uncontrolled they're internal state.
export function WidgetPreview({
  kind,
  style,
  reels,
  brand = BRAND_DEFAULTS,
  device: deviceProp,
  onDeviceChange,
  mode: modeProp,
  onModeChange,
  highlight = null,
  live,
}: {
  kind: WidgetKind;
  style: WidgetStyleConfig;
  reels: PreviewReel[];
  brand?: BrandConfig;
  // When set, the stage shows the real widget (LivePreview) for these
  // videos; the drawn preview remains the fallback (no ready videos yet).
  live?: LiveSource;
  device?: Device;
  onDeviceChange?: (device: Device) => void;
  mode?: Mode;
  onModeChange?: (mode: Mode) => void;
  highlight?: PreviewHighlight | null;
}) {
  const [liveUnavailable, setLiveUnavailable] = useState(false);
  const showLive = Boolean(live) && !liveUnavailable && reels.length > 0;
  const [deviceState, setDeviceState] = useState<Device>("desktop");
  const [modeState, setModeState] = useState<Mode>("page");
  const device = deviceProp ?? deviceState;
  const mode = modeProp ?? modeState;
  const setDevice = (next: Device) => {
    setDeviceState(next);
    onDeviceChange?.(next);
  };
  const setMode = (next: Mode) => {
    setModeState(next);
    onModeChange?.(next);
  };
  const [viewerIndex, setViewerIndex] = useState(0);
  const [hovered, setHovered] = useState<number | null>(null);
  const usingSamples = reels.length === 0;
  const shown = usingSamples ? SAMPLE_REELS : reels;
  const current = Math.min(viewerIndex, shown.length - 1);

  const openViewer = (index: number) => {
    setViewerIndex(index);
    setHovered(null);
    setMode("viewer");
  };
  const interact: Interact = {
    hovered,
    bind: (index, title) => ({
      role: "button",
      tabIndex: 0,
      "aria-label": `Preview “${title}” in the video viewer`,
      "data-hit": "",
      onClick: () => openViewer(index),
      onKeyDown: (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          openViewer(index);
        }
      },
      onMouseEnter: () => setHovered(index),
      onMouseLeave: () => setHovered((h) => (h === index ? null : h)),
      onFocus: () => setHovered(index),
      onBlur: () => setHovered((h) => (h === index ? null : h)),
    }),
  };

  const vars = {
    "--pv-radius": RADIUS[style.cornerStyle ?? "rounded"],
    "--pv-shadow": SHADOW[style.shadowPreset ?? "none"],
    "--pv-accent": style.accentColor || brand.accentColor,
    // Play buttons, as on the storefront: the widget's or brand's own accent
    // when one is set, otherwise the shared dark glass (the CSS fallback).
    "--pv-play": style.accentColor || (brand.accentColor !== BRAND_DEFAULTS.accentColor ? brand.accentColor : undefined),
    "--pv-accent-2": style.accentSecondaryColor || style.accentColor || brand.accentColor,
    "--pv-bg": style.backgroundColor || "transparent",
    "--pv-text": style.textColor || "#1a1a1a",
    "--pv-cta": style.ctaColor || brand.buttonColor,
    "--pv-cta-text": style.ctaTextColor || brand.buttonTextColor,
    "--pv-sale": brand.salePriceColor,
    "--pv-size": `${style.triggerSize ?? 200}px`,
    "--pv-columns": String(style.columns ?? 4),
    "--pv-eyebrow": style.accentColor || undefined,
    "--pv-card-badge": style.badgeColor || undefined,
  } as CSSProperties;

  return (
    <div className={styles.frame}>
      <div className={styles.toolbar}>
        <div /* eslint-disable-line jsx-a11y/interactive-supports-focus -- roving tabindex: the chosen child is the tab stop */
          className={styles.toolbarGroup}
          role="radiogroup"
          aria-label="Preview"
          onKeyDown={(e) => handleRovingKeys(e, ["page", "viewer"] as const, mode, setMode)}
        >
          <button type="button" role="radio" aria-checked={mode === "page"} tabIndex={mode === "page" ? 0 : -1} onClick={() => setMode("page")}>
            On page
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={mode === "viewer"}
            tabIndex={mode === "viewer" ? 0 : -1}
            onClick={() => setMode("viewer")}
          >
            Video viewer
          </button>
        </div>
        <div /* eslint-disable-line jsx-a11y/interactive-supports-focus -- roving tabindex: the chosen child is the tab stop */
          className={styles.toolbarGroup}
          role="radiogroup"
          aria-label="Device"
          onKeyDown={(e) => handleRovingKeys(e, ["desktop", "mobile"] as const, device, setDevice)}
        >
          <button
            type="button"
            role="radio"
            aria-checked={device === "desktop"}
            tabIndex={device === "desktop" ? 0 : -1}
            onClick={() => setDevice("desktop")}
            aria-label="Desktop"
          >
            <svg width="16" height="16" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path d="M3 4.5A1.5 1.5 0 0 1 4.5 3h11A1.5 1.5 0 0 1 17 4.5v8a1.5 1.5 0 0 1-1.5 1.5H11v1.5h2a.75.75 0 0 1 0 1.5H7a.75.75 0 0 1 0-1.5h2V14H4.5A1.5 1.5 0 0 1 3 12.5v-8Zm1.5 0v8h11v-8h-11Z" /></svg>
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={device === "mobile"}
            tabIndex={device === "mobile" ? 0 : -1}
            onClick={() => setDevice("mobile")}
            aria-label="Mobile"
          >
            <svg width="16" height="16" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path d="M6.5 2A1.5 1.5 0 0 0 5 3.5v13A1.5 1.5 0 0 0 6.5 18h7a1.5 1.5 0 0 0 1.5-1.5v-13A1.5 1.5 0 0 0 13.5 2h-7Zm0 1.5h7v13h-7v-13ZM9 14.25a.75.75 0 0 1 .75-.75h.5a.75.75 0 0 1 0 1.5h-.5a.75.75 0 0 1-.75-.75Z" /></svg>
          </button>
        </div>
      </div>

      <div className={styles.stage} data-device={device} data-live={showLive || undefined}>
        {showLive && live ? (
          <LivePreview
            source={live}
            style={style}
            device={device}
            mode={mode}
            highlight={mode === "page" ? highlight : null}
            onUnavailable={setLiveUnavailable}
          />
        ) : (
        <div className={styles.viewport} style={vars} data-device={device} data-highlight={(mode === "page" && highlight) || undefined}>
          {mode === "viewer" ? (
            <ViewerPreview
              reel={shown[current]}
              index={current}
              count={shown.length}
              onStep={(delta) => setViewerIndex((current + delta + shown.length) % shown.length)}
              style={style}
              device={device}
              theme={brand.viewerTheme}
            />
          ) : (
            <PagePreview kind={kind} style={style} reels={shown} device={device} interact={interact} />
          )}
        </div>
        )}
      </div>

      {showLive ? (
        <p className={styles.footnote}>Your real widget, with your videos and products. Click a video to try the player.</p>
      ) : usingSamples ? (
        <p className={styles.footnote}>Showing sample videos. Add reels on the Content tab to preview your own.</p>
      ) : (
        mode === "page" && <p className={styles.footnote}>Hover a video to play it; click it to open the viewer.</p>
      )}
    </div>
  );
}

function PagePreview({
  kind,
  style,
  reels,
  device,
  interact,
}: {
  kind: WidgetKind;
  style: WidgetStyleConfig;
  reels: PreviewReel[];
  device: Device;
  interact: Interact;
}) {
  switch (kind) {
    case "PRODUCT_PAGE_REELS":
      return (
        <>
          <ProductPageMock device={device} />
          <Filmstrip style={style} reels={reels} device={device} interact={interact} />
        </>
      );
    case "CAROUSEL":
      return (
        <>
          <HomeHeroMock />
          <Deck style={style} reels={reels} device={device} interact={interact} />
        </>
      );
    case "STORIES":
      return (
        <>
          <Stories style={style} reels={reels} interact={interact} />
          <HomeHeroMock />
        </>
      );
    case "SINGLE_VIDEO":
      return <Feature style={style} reel={reels[0]} device={device} interact={interact} />;
    case "REEL_POPS":
      return <Pop style={style} reel={reels[0]} interact={interact} />;
    case "ADD_TO_CART_VIDEO":
      return <AtcMock style={style} reel={reels[0]} device={device} interact={interact} />;
    default:
      return null;
  }
}

/* ------------------------------------------------------------------ mocks */

function ProductPageMock({ device }: { device: Device }) {
  return (
    <div className={styles.productMock} data-device={device}>
      <span className={styles.mockImage} />
      <div className={styles.mockLines}>
        <Skeleton w="70%" h={14} />
        <Skeleton w="30%" />
        <Skeleton w="100%" h={34} r={8} />
      </div>
    </div>
  );
}

function HomeHeroMock() {
  return (
    <div className={styles.heroMock}>
      <Skeleton w="45%" h={14} />
      <Skeleton w="30%" />
    </div>
  );
}

function Heading({ text, align = "start" }: { text?: string; align?: "start" | "center" }) {
  if (!text) return null;
  return (
    <h3 className={styles.heading} style={{ textAlign: align }}>
      {text}
    </h3>
  );
}

/* ------------------------------------------------------------- filmstrip */

function Filmstrip({
  style,
  reels,
  device,
  interact,
}: {
  style: WidgetStyleConfig;
  reels: PreviewReel[];
  device: Device;
  interact: Interact;
}) {
  const grid = style.layoutMode === "grid";
  const template = style.cardTemplate ?? "title";
  return (
    <div className={styles.section} style={sectionStyleFor(style, device)} data-hl="section">
      <DeckHeader style={style} align="start" />
      <div className={grid ? styles.filmGrid : styles.filmRow} data-hl="layout">
        {reels.map((reel, i) =>
          template === "title" ? (
            <div key={reel.id} className={styles.filmCard}>
              <div className={styles.filmPosterWrap} data-hl="cards" {...interact.bind(i, reel.title)}>
                <Poster reel={reel} index={i} playing={interact.hovered === i} />
                {style.showCardBadge && reel.products[0]?.discountPercent ? (
                  <span className={styles.cardBadge}>{reel.products[0].discountPercent}% OFF</span>
                ) : null}
                {style.showDuration && formatDuration(reel.durationSeconds) && (
                  <span className={styles.chip}>
                    <PlayGlyph size={12} />
                    {formatDuration(reel.durationSeconds)}
                  </span>
                )}
              </div>
              {style.showCaption && <p className={styles.caption}>{reel.title}</p>}
              {style.showProductPreview && reel.products[0] && (
                <div className={styles.filmProduct}>
                  <ProductThumb product={reel.products[0]} size={26} />
                  <span className={styles.filmProductText}>
                    <span className={styles.oneLine}>{reel.products[0].title}</span>
                    {style.showPrice && <span className={styles.subdued}>{reel.products[0].price}</span>}
                  </span>
                </div>
              )}
            </div>
          ) : (
            <div key={reel.id} className={styles.filmCard} data-template={template} {...interact.bind(i, reel.title)}>
              <CardFace reel={reel} index={i} style={style} playing={interact.hovered === i} front />
              <CardInfo reel={reel} style={style} />
            </div>
          ),
        )}
      </div>
    </div>
  );
}

// Section-level sizing for the mock, from the device's values. The mock is
// drawn at roughly 75% of storefront scale (spacing at half).
function sectionStyleFor(style: WidgetStyleConfig, device: Device): CSSProperties {
  const px = (value: number | undefined, scale = 0.75) => (value === undefined ? undefined : `${Math.round(value * scale)}px`);
  return {
    background: "var(--pv-bg)",
    paddingBlock: px(sized(style, "sectionPaddingY", "sectionPaddingYMobile", device), 0.5),
    paddingInline: px(sized(style, "sectionPaddingX", "sectionPaddingXMobile", device), 0.5),
    "--pv-eyebrow-size": px(sized(style, "eyebrowSize", "eyebrowSizeMobile", device)),
    "--pv-heading-size": px(sized(style, "headingSize", "headingSizeMobile", device)),
    "--pv-sub-size": px(sized(style, "subheadingSize", "subheadingSizeMobile", device)),
    "--pv-card-text": px(sized(style, "cardTextSize", "cardTextSizeMobile", device)),
    "--pv-gap": px(sized(style, "cardGap", "cardGapMobile", device)),
    "--pv-card-w": px(sized(style, "triggerSize", "triggerSizeMobile", device), 0.6),
    "--pv-columns": String(device === "mobile" ? (style.columnsMobile ?? 2) : (style.columns ?? 4)),
  } as CSSProperties;
}

/* ------------------------------------------------------------------ deck */

type CardTemplate = NonNullable<WidgetStyleConfig["cardTemplate"]>;
const BELOW_TEMPLATES: CardTemplate[] = ["classic", "modern", "vibrant"];
// Height the product line adds under each card (storefront: --awa-sv-info-h).
const INFO_HEIGHT: Partial<Record<CardTemplate, number>> = { classic: 46, modern: 92, vibrant: 84 };

function DeckHeader({ style, align = "center" }: { style: WidgetStyleConfig; align?: "start" | "center" }) {
  if (!style.eyebrow && !style.heading && !style.subheading) return null;
  return (
    <div className={styles.deckHeader} data-align={style.headerAlign ?? align} data-hl="header">
      {style.eyebrow && <p className={styles.eyebrow}>{style.eyebrow}</p>}
      {style.heading && <h3 className={styles.heading}>{style.heading}</h3>}
      {style.subheading && <p className={styles.subheading}>{style.subheading}</p>}
    </div>
  );
}

function CardProduct({ reel, style, template }: { reel: PreviewReel; style: WidgetStyleConfig; template: CardTemplate }) {
  const product = reel.products[0];
  if (!product) {
    return reel.title ? (
      <span className={styles.cardProduct}>
        <span className={styles.cardProductTitle}>{reel.title}</span>
      </span>
    ) : null;
  }
  return (
    <span className={styles.cardProduct}>
      {template !== "modern" && <ProductThumb product={product} size={26} />}
      <span className={styles.cardProductText}>
        <span className={styles.cardProductTitle}>{product.title}</span>
        {style.showPrice !== false && (
          <span className={styles.cardProductPrice}>
            <span>{product.price}</span>
            {product.compareAtPrice && <s>{product.compareAtPrice}</s>}
          </span>
        )}
      </span>
    </span>
  );
}

// Everything drawn over a card's poster: discount ribbon, play button,
// and the title caption or the overlay product bar.
function CardFace({
  reel,
  index,
  style,
  playing,
  front,
}: {
  reel: PreviewReel;
  index: number;
  style: WidgetStyleConfig;
  playing: boolean;
  front: boolean;
}) {
  const template = style.cardTemplate ?? "title";
  const discount = reel.products[0]?.discountPercent;
  return (
    <span className={styles.cardFace} data-hl="cards">
      <Poster reel={reel} index={index} playing={playing} />
      {style.showCardBadge && discount ? <span className={styles.cardBadge}>{discount}% OFF</span> : null}
      {front && style.showPlayIcon !== false && (
        <span className={styles.deckPlay}>
          <PlayGlyph size={14} />
        </span>
      )}
      {front && template === "title" && style.showCaption && <span className={styles.overlayCaption}>{reel.title}</span>}
      {front && template === "overlay" && (
        <span className={styles.cardOverlay}>
          <CardProduct reel={reel} style={style} template={template} />
        </span>
      )}
    </span>
  );
}

function CardInfo({ reel, style }: { reel: PreviewReel; style: WidgetStyleConfig }) {
  const template = style.cardTemplate ?? "title";
  if (!BELOW_TEMPLATES.includes(template)) return null;
  return (
    <span className={styles.cardInfo} data-template={template}>
      <CardProduct reel={reel} style={style} template={template} />
      {template !== "classic" && <span className={styles.cardShop}>Shop now</span>}
    </span>
  );
}

function Deck({
  style,
  reels,
  device,
  interact,
}: {
  style: WidgetStyleConfig;
  reels: PreviewReel[];
  device: Device;
  interact: Interact;
}) {
  const [requested, setActive] = useState(1);
  const active = Math.max(0, Math.min(requested, reels.length - 1));
  // Same rule as the storefront block: a deck needs at least 3 cards,
  // otherwise it renders as a slider.
  const requestedMode = style.layoutMode ?? "stack";
  const mode = requestedMode === "stack" && reels.length < 3 ? "carousel" : requestedMode;
  const template = style.cardTemplate ?? "title";
  const sectionStyle = sectionStyleFor(style, device);

  if (mode === "grid" || mode === "carousel") {
    return (
      <div className={styles.section} style={sectionStyle} data-hl="section">
        <DeckHeader style={style} />
        <div className={mode === "grid" ? styles.deckGrid : styles.deckSlider} data-hl="layout">
          {reels.map((reel, i) => (
            <div key={reel.id} className={styles.deckGridCard} data-template={template} {...interact.bind(i, reel.title)}>
              <CardFace reel={reel} index={i} style={style} playing={interact.hovered === i} front />
              <CardInfo reel={reel} style={style} />
            </div>
          ))}
        </div>
      </div>
    );
  }

  const spread = device === "mobile" ? 46 : 58;
  return (
    <div className={styles.section} style={sectionStyle} data-hl="section">
      <DeckHeader style={style} />
      <div className={styles.deck} style={{ height: 300 + (INFO_HEIGHT[template] ?? 0) }} data-hl="layout">
        {reels.map((reel, i) => {
          const offset = i - active;
          const abs = Math.abs(offset);
          if (abs > 2) return null;
          return (
            <button
              type="button"
              key={reel.id}
              className={styles.deckCard}
              data-template={template}
              data-active={offset === 0 || undefined}
              // Like the storefront: a side card comes forward, the front
              // card opens the viewer.
              onClick={() => (offset === 0 ? interact.bind(i, reel.title).onClick() : setActive(i))}
              aria-label={
                offset === 0
                  ? `Preview “${reel.title}” in the video viewer`
                  : `Bring “${reel.title}” forward`
              }
              style={{
                transform: `translateX(calc(-50% + ${offset * spread}%)) scale(${1 - abs * 0.14})`,
                zIndex: 10 - abs,
                filter: abs ? `brightness(${1 - abs * 0.18})` : undefined,
              }}
            >
              <CardFace reel={reel} index={i} style={style} playing={offset === 0} front={offset === 0} />
              {/* Side cards tuck behind; only the front one shows its product. */}
              {offset === 0 && <CardInfo reel={reel} style={style} />}
            </button>
          );
        })}
      </div>
      <div className={styles.deckNav}>
        <button
          type="button"
          className={styles.deckArrow}
          aria-label="Previous video"
          onClick={() => setActive((active - 1 + reels.length) % reels.length)}
        >
          ‹
        </button>
        {reels.map((reel, i) => (
          <span key={reel.id} className={styles.deckDot} data-active={i === active || undefined} />
        ))}
        <button
          type="button"
          className={styles.deckArrow}
          aria-label="Next video"
          onClick={() => setActive((active + 1) % reels.length)}
        >
          ›
        </button>
      </div>
    </div>
  );
}

/* --------------------------------------------------------------- stories */

function Stories({ style, reels, interact }: { style: WidgetStyleConfig; reels: PreviewReel[]; interact: Interact }) {
  const ring =
    style.ringStyle === "none"
      ? "transparent"
      : style.ringStyle === "solid"
        ? "var(--pv-accent)"
        : "linear-gradient(45deg, var(--pv-accent), var(--pv-accent-2))";
  const shape = style.storyShape ?? "circle";
  const centered = style.headerAlign === "center";
  return (
    <div className={styles.section} style={style.backgroundColor ? { background: style.backgroundColor } : undefined}>
      <Heading text={style.heading} align={centered ? "center" : "start"} />
      <div className={`${styles.storyRow} ${styles[`story_${shape}`]}`} style={centered ? { justifyContent: "center" } : undefined}>
        {reels.map((reel, i) => (
          <div key={reel.id} className={styles.story} {...interact.bind(i, reel.title)}>
            <span className={styles.storyRing} style={{ background: i === reels.length - 1 && style.ringStyle !== "none" ? "#d4d4d4" : ring }}>
              <span className={styles.storyInner}>
                <Poster reel={reel} index={i} className={styles.storyPoster} playing={interact.hovered === i} />
              </span>
            </span>
            {style.showCaption && <span className={styles.storyLabel}>{reel.title}</span>}
          </div>
        ))}
      </div>
    </div>
  );
}

/* --------------------------------------------------------------- feature */

function Feature({
  style,
  reel,
  device,
  interact,
}: {
  style: WidgetStyleConfig;
  reel: PreviewReel;
  device: Device;
  interact: Interact;
}) {
  const split = style.singleLayout !== "poster";
  const video = (
    <div className={styles.featureVideo} {...interact.bind(0, reel.title)}>
      <Poster reel={reel} index={0} playing={interact.hovered === 0} />
      <span className={styles.featurePlay}>
        <PlayGlyph size={18} />
      </span>
      {style.showDuration && formatDuration(reel.durationSeconds) && (
        <span className={styles.chip}>{formatDuration(reel.durationSeconds)}</span>
      )}
    </div>
  );

  if (!split) {
    return (
      <div className={styles.section} style={{ background: "var(--pv-bg)" }}>
        <Heading text={style.heading} align="center" />
        <div className={styles.featureSolo}>{video}</div>
      </div>
    );
  }

  return (
    <div className={styles.section} style={{ background: "var(--pv-bg)" }}>
      <div className={styles.feature} data-device={device}>
        {video}
        <div className={styles.featureBody}>
          {style.heading && <h3 className={styles.featureHeading}>{style.heading}</h3>}
          <p className={styles.subdued}>{reel.title}</p>
          <div className={styles.featureProducts}>
            {reel.products.slice(0, 3).map((product) => (
              <div key={product.id} className={styles.featureProduct}>
                {style.showProductImage && <ProductThumb product={product} size={48} />}
                <span className={styles.filmProductText}>
                  <span className={styles.oneLine}>{product.title}</span>
                  {style.showPrice && <span className={styles.subdued}>{product.price}</span>}
                </span>
                <CtaButton style={style} small />
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------- pop */

const POP_POSITION: Record<string, CSSProperties> = {
  bottom_right: { right: 14, bottom: 14 },
  bottom_left: { left: 14, bottom: 14 },
  top_right: { right: 14, top: 14 },
  top_left: { left: 14, top: 14 },
};

function Pop({ style, reel, interact }: { style: WidgetStyleConfig; reel: PreviewReel; interact: Interact }) {
  const portrait = style.popShape !== "circle";
  const size = Math.round((style.triggerSize ?? 96) * 0.8);
  const position = POP_POSITION[style.position ?? "bottom_right"];
  const onLeft = (style.position ?? "bottom_right").endsWith("left");
  return (
    <div className={styles.popPage}>
      <HomeHeroMock />
      <div className={styles.popGrid}>
        {[0, 1, 2, 3].map((i) => (
          <span key={i} className={styles.mockTile} />
        ))}
      </div>
      <div className={styles.pop} style={{ ...position, flexDirection: onLeft ? "row" : "row-reverse" }}>
        <span
          {...interact.bind(0, reel.title)}
          className={styles.popPlayer}
          data-pulse={style.showPulse || undefined}
          style={{
            width: size,
            height: portrait ? Math.round(size * 16 / 9) : size,
            borderRadius: portrait ? 14 : "50%",
          }}
        >
          {/* The floating player autoplays muted on the store, so it moves here too. */}
          <Poster reel={reel} index={0} playing />
          <span className={styles.popDismiss}>×</span>
        </span>
        {style.bubbleLabel && (
          <span className={styles.popLabel}>
            <PlayGlyph size={12} />
            {style.bubbleLabel}
          </span>
        )}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------- atc */

function AtcMock({
  style,
  reel,
  device,
  interact,
}: {
  style: WidgetStyleConfig;
  reel: PreviewReel;
  device: Device;
  interact: Interact;
}) {
  const size = style.triggerSize ?? 56;
  const sub = [reel.title, style.showDuration ? formatDuration(reel.durationSeconds) : ""].filter(Boolean).join(" · ");
  return (
    <div className={styles.productMock} data-device={device}>
      <span className={styles.mockImage} />
      <div className={styles.mockLines}>
        <Skeleton w="70%" h={14} />
        <Skeleton w="30%" />
        <div className={styles.mockVariants}>
          <Skeleton w={36} h={24} r={6} />
          <Skeleton w={36} h={24} r={6} />
          <Skeleton w={36} h={24} r={6} />
        </div>
        <span className={styles.mockAtc}>Add to cart</span>
        <div className={styles.atcRow} style={{ background: "var(--pv-bg)" }} {...interact.bind(0, reel.title)}>
          <span className={styles.atcThumb} style={{ width: size, height: size }}>
            <Poster reel={reel} index={0} playing={interact.hovered === 0} />
            <span className={styles.atcPlay}>
              <PlayGlyph size={12} />
            </span>
          </span>
          <span className={styles.atcText}>
            <span className={styles.atcLabel}>{style.watchLabel || "Watch video"}</span>
            {sub && <span className={`${styles.subdued} ${styles.oneLine}`}>{sub}</span>}
          </span>
          <span className={styles.atcChevron} aria-hidden="true">›</span>
        </div>
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------- viewer */

function CtaButton({ style, small = false }: { style: WidgetStyleConfig; small?: boolean }) {
  const label = style.ctaLabel || "Add to cart";
  return (
    <span className={styles.cta} data-variant={style.ctaStyle ?? "pill"} data-small={small || undefined}>
      {label}
    </span>
  );
}

function ViewerPreview({
  reel,
  index,
  count,
  onStep,
  style,
  device,
  theme,
}: {
  reel: PreviewReel;
  index: number;
  count: number;
  onStep: (delta: number) => void;
  style: WidgetStyleConfig;
  device: Device;
  theme: BrandConfig["viewerTheme"];
}) {
  // Products always show right away in the viewer.
  const tap = false;
  const large = style.productImageSize === "large" && style.showProductImage !== false;
  // Clicking a product in the mock opens the details view, as on the store.
  const [detail, setDetail] = useState<PreviewProduct | null>(null);
  const details = style.productDetails === true;
  const shownDetail = details ? detail : null;
  return (
    <div className={styles.viewer} data-device={device} data-theme={theme} data-corners={style.popupCorners ?? "rounded"}>
      <div className={styles.viewerPlayer}>
        <Poster reel={reel} index={index} playing />
        {count > 1 && (
          <>
            <button
              type="button"
              className={styles.viewerStep}
              data-dir="prev"
              aria-label="Previous video"
              onClick={() => onStep(-1)}
            >
              ‹
            </button>
            <button
              type="button"
              className={styles.viewerStep}
              data-dir="next"
              aria-label="Next video"
              onClick={() => onStep(1)}
            >
              ›
            </button>
            <span className={styles.viewerCount}>
              {index + 1} / {count}
            </span>
          </>
        )}
        <span className={styles.viewerProgress}>
          <span style={{ width: "38%" }} />
        </span>
        {style.showTitleOverlay && <span className={styles.viewerTitle}>{reel.title}</span>}
        {style.showShare !== false && (
          <span className={`${styles.viewerMute} ${styles.viewerShare}`}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 3 7.5 7.5l1.4 1.4L11 6.8V15h2V6.8l2.1 2.1 1.4-1.4L12 3ZM5 13v6.5A1.5 1.5 0 0 0 6.5 21h11a1.5 1.5 0 0 0 1.5-1.5V13h-2v6H7v-6H5Z" /></svg>
          </span>
        )}
        <span className={styles.viewerMute}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0 0 14 8.03v7.94c1.48-.73 2.5-2.25 2.5-3.97z" /></svg>
        </span>
      </div>
      <div className={styles.viewerPanel} data-large={large || undefined}>
        {shownDetail ? (
          <DetailsPreview product={shownDetail} style={style} onBack={() => setDetail(null)} />
        ) : (
          <>
        <div className={styles.viewerPanelHead}>
          <span className={styles.viewerPanelText}>
            <span>Shop this video</span>
            {details && <span className={styles.viewerPanelSub}>Tap a product to see its details</span>}
          </span>
          {tap && <span className={styles.subdued}>{reel.products.length} ›</span>}
        </div>
        {!tap && large && (
          <div className={styles.viewerTiles}>
            {reel.products.slice(0, 4).map((product) => (
              <div key={product.id} className={styles.viewerTile}>
                <span
                  className={styles.viewerTileImage}
                  style={{ backgroundImage: product.imageUrl ? `url("${product.imageUrl}")` : undefined }}
                />
                <span className={styles.oneLine}>{product.title}</span>
                {style.showPrice && (
                  <span className={styles.priceRow}>
                    <span className={product.compareAtPrice ? styles.salePrice : styles.subdued}>{product.price}</span>
                    {product.compareAtPrice && <s className={styles.subdued}>{product.compareAtPrice}</s>}
                    {style.showSaleBadge && product.discountPercent ? (
                      <span className={styles.saleBadge}>−{product.discountPercent}%</span>
                    ) : null}
                  </span>
                )}
                <button
                  type="button"
                  className={styles.viewerTileShop}
                  data-variant={style.ctaStyle ?? "pill"}
                  aria-label={`Shop now: ${product.title}`}
                  onClick={() => details && setDetail(product)}
                >
                  Shop now
                </button>
              </div>
            ))}
          </div>
        )}
        {!tap &&
          !large &&
          reel.products.slice(0, 2).map((product) => (
            <div key={product.id} className={styles.viewerProduct}>
              {style.showProductImage && <ProductThumb product={product} size={44} />}
              <span className={styles.filmProductText}>
                {details ? (
                  <button type="button" className={styles.viewerProductLink} onClick={() => setDetail(product)}>
                    {product.title}
                  </button>
                ) : (
                  <span className={styles.oneLine}>{product.title}</span>
                )}
                {style.showPrice && (
                  <span className={styles.priceRow}>
                    <span className={product.compareAtPrice ? styles.salePrice : styles.subdued}>{product.price}</span>
                    {product.compareAtPrice && <s className={styles.subdued}>{product.compareAtPrice}</s>}
                    {style.showSaleBadge && product.discountPercent ? (
                      <span className={styles.saleBadge}>−{product.discountPercent}%</span>
                    ) : null}
                  </span>
                )}
              </span>
              {style.showQuantity && <span className={styles.qty}>− 1 +</span>}
              <CtaButton style={style} small />
            </div>
          ))}
        {!tap && style.showRecommendations !== false && device === "desktop" && (
          <div className={styles.recs}>
            <span className={styles.recsTitle}>You may also like</span>
            <span className={styles.recsRow}>
              {[0, 1, 2].map((i) => (
                <span key={i} className={styles.recTile} />
              ))}
            </span>
          </div>
        )}
          </>
        )}
      </div>
    </div>
  );
}

// The in-viewer product page: gallery, price, option buttons, add to cart
// and description, approximated with sample content.
function DetailsPreview({ product, style, onBack }: { product: PreviewProduct; style: WidgetStyleConfig; onBack: () => void }) {
  const [option, setOption] = useState(0);
  return (
    <div className={styles.details}>
      <div className={styles.detailsGallery}>
        <button type="button" className={styles.detailsBack} aria-label="Back to products" onClick={onBack}>
          ←
        </button>
        {[0, 1].map((i) => (
          <span
            key={i}
            className={styles.detailsImage}
            style={{ backgroundImage: product.imageUrl ? `url("${product.imageUrl}")` : undefined, opacity: i ? 0.7 : 1 }}
          />
        ))}
      </div>
      <div className={styles.detailsBody}>
        <span className={styles.detailsTitle}>{product.title}</span>
        {style.showPrice !== false && (
          <span className={styles.priceRow}>
            <span className={product.compareAtPrice ? styles.salePrice : undefined}>{product.price}</span>
            {product.compareAtPrice && <s className={styles.subdued}>{product.compareAtPrice}</s>}
          </span>
        )}
        <span className={styles.subdued}>Color:</span>
        <span className={styles.detailsOptions}>
          {["Black", "Maple", "Teak"].map((value, i) => (
            <button
              key={value}
              type="button"
              className={styles.detailsOption}
              aria-pressed={option === i}
              onClick={() => setOption(i)}
            >
              {value}
            </button>
          ))}
        </span>
        <span className={styles.detailsActions}>
          <CtaButton style={style} />
          <span className={styles.detailsCart} aria-hidden="true">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="8" cy="21" r="1" /><circle cx="19" cy="21" r="1" /><path d="M2.05 2.05h2l2.66 12.42a2 2 0 0 0 2 1.58h9.78a2 2 0 0 0 1.95-1.57l1.65-7.43H5.12" /></svg>
          </span>
        </span>
        {style.showDescription !== false && (
          <span className={styles.detailsDesc}>
            <span className={styles.detailsDescHead}>Description</span>
            <Skeleton w="100%" h={6} />
            <Skeleton w="92%" h={6} />
            <Skeleton w="70%" h={6} />
          </span>
        )}
        <span className={styles.detailsDesc}>
          <span className={styles.detailsDescHead}>You may also like</span>
          <span className={styles.recsRow}>
            {[0, 1, 2].map((i) => (
              <span key={i} className={styles.recTile} />
            ))}
          </span>
        </span>
      </div>
    </div>
  );
}

// The storefront's play glyph (snippets/reel-icon.liquid, reel-lightbox.js):
// a rounded triangle centred by its centre of mass on a 24px grid.
function PlayGlyph({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M8.25 6.85Q8.25 5.25 9.62 6.07L18.21 11.23Q19.5 12 18.21 12.77L9.62 17.93Q8.25 18.75 8.25 17.15Z" />
    </svg>
  );
}
