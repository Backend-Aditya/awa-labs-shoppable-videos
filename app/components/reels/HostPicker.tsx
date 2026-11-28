// "Where should this video live?" Two cards, Shopify Files (default) and
// Cloudflare Stream, each with what it's good at. Used by the upload,
// import and replace dialogs.
import { HOST_INFO } from "../../models/video-hosting";
import type { VideoHost } from "../../models/video-hosting";
import { handleRovingKeys } from "../widget-editor/controls";
import styles from "./reels.module.css";

const ORDER: VideoHost[] = ["shopify", "cloudflare"];

export function HostPicker({
  value,
  onChange,
  filesReady,
  disabled = false,
  compact = false,
}: {
  value: VideoHost;
  onChange: (host: VideoHost) => void;
  // The store approved the app's Files permission.
  filesReady: boolean;
  disabled?: boolean;
  // One line per option, for the smaller dialogs.
  compact?: boolean;
}) {
  const available = (host: VideoHost) => host === "cloudflare" || filesReady;
  return (
    <div className={styles.hostPicker}>
      <span className={styles.fieldLabel} id="host-picker-label">
        Video hosting
      </span>
      <div /* eslint-disable-line jsx-a11y/interactive-supports-focus -- roving tabindex: the checked card is the tab stop */
        role="radiogroup"
        aria-labelledby="host-picker-label"
        className={styles.hostOptions}
        data-compact={compact || undefined}
        onKeyDown={(e) => handleRovingKeys(e, ORDER.filter(available), value, onChange)}
      >
        {ORDER.map((host) => {
          const info = HOST_INFO[host];
          const checked = value === host;
          const unavailable = !available(host);
          return (
            <button
              key={host}
              type="button"
              role="radio"
              aria-checked={checked}
              tabIndex={checked ? 0 : -1}
              disabled={disabled || unavailable}
              className={styles.hostOption}
              data-host={host}
              onClick={() => onChange(host)}
            >
              <span className={styles.hostHead}>
                <span className={styles.hostRadio} aria-hidden="true" />
                <span className={styles.hostName}>{info.name}</span>
                {host === "shopify" && <span className={styles.hostBadge}>Recommended</span>}
              </span>
              <span className={styles.hostTagline}>
                {unavailable ? "Reopen the app and approve the Files permission to use this." : info.tagline}
              </span>
              {!compact && !unavailable && (
                <ul className={styles.hostFeatures}>
                  {info.features.map((feature) => (
                    <li key={feature}>{feature}</li>
                  ))}
                </ul>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}
