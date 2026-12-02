import type { ReactNode } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";

import styles from "./drawer.module.css";

export type PreviewSize = "side" | "wide";

const DEFAULT_STORAGE_KEY = "awa:widget-editor:preview";

interface Stored {
  open: boolean;
  size: PreviewSize;
}

function readStored(key: string): Stored {
  try {
    const raw = JSON.parse(window.localStorage.getItem(key) ?? "null") as Partial<Stored> | null;
    return { open: raw?.open === true, size: raw?.size === "wide" ? "wide" : "side" };
  } catch {
    return { open: false, size: "side" };
  }
}

interface ViewTransition {
  finished: Promise<void>;
}
type ViewTransitionDocument = Document & { startViewTransition?: (update: () => void) => ViewTransition };

/**
 * Gives every card in the settings column its own transition name, so the
 * browser morphs each one from its old box to its new one (position and
 * size) instead of swapping the whole column. Elements marked
 * data-morph-container are descended into; their children morph instead.
 * Returns a cleanup that removes the names once the motion is over.
 */
function nameMorphTargets(): () => void {
  const root = document.querySelector<HTMLElement>("[data-morph-root]");
  if (!root) return () => {};
  const targets: HTMLElement[] = [];
  const walk = (el: HTMLElement) => {
    for (const child of Array.from(el.children)) {
      if (!(child instanceof HTMLElement) || child.hidden) continue;
      if (child.hasAttribute("data-morph-container")) walk(child);
      else targets.push(child);
    }
  };
  walk(root);
  targets.forEach((el, i) => {
    el.style.setProperty("view-transition-name", `awa-morph-${i}`);
  });
  return () => targets.forEach((el) => el.style.removeProperty("view-transition-name"));
}

/**
 * Runs a layout change as one View Transition: the browser snapshots the
 * page before and after, then morphs every card between its two boxes on
 * the compositor, so nothing re-lays-out frame by frame (no text reflow, no
 * jitter). Browsers without the API, and people who ask for reduced
 * motion, get an instant switch.
 */
function withTransition(update: () => void) {
  const doc = document as ViewTransitionDocument;
  const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  if (!doc.startViewTransition || reduced) {
    update();
    return;
  }
  const cleanup = nameMorphTargets();
  try {
    doc.startViewTransition(() => flushSync(update)).finished.finally(cleanup);
  } catch {
    cleanup();
    update();
  }
}

/**
 * Open/size state for the editor's preview pane, remembered across visits
 * so a merchant who likes the preview open keeps it open.
 */
export function usePreviewDrawer(storageKey: string = DEFAULT_STORAGE_KEY) {
  const [state, setState] = useState<Stored>({ open: false, size: "side" });
  const loaded = useRef(false);

  useEffect(() => {
    setState(readStored(storageKey));
    loaded.current = true;
  }, [storageKey]);

  useEffect(() => {
    if (!loaded.current) return;
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(state));
    } catch {
      // Private mode or storage full: the pane just won't remember.
    }
  }, [state, storageKey]);

  const setOpen = useCallback((open: boolean) => withTransition(() => setState((s) => ({ ...s, open }))), []);
  const setSize = useCallback((size: PreviewSize) => withTransition(() => setState((s) => ({ ...s, size }))), []);
  return useMemo(() => ({ open: state.open, size: state.size, setOpen, setSize }), [state, setOpen, setSize]);
}

function isTypingTarget(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.closest("[role='slider']") !== null;
}

/** P toggles the preview, Esc closes it; never while typing in a field. */
export function usePreviewShortcuts(open: boolean, setOpen: (open: boolean) => void) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "Escape" && open) {
        setOpen(false);
        return;
      }
      if ((e.key === "p" || e.key === "P") && !isTypingTarget(e.target)) {
        e.preventDefault();
        setOpen(!open);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, setOpen]);
}

/**
 * The live preview as a pane beside the settings. It sits in the page's
 * own grid (never over an input) and takes at most half the page; on small
 * windows it becomes a sheet over the settings. It mounts on first open and
 * stays mounted, so reopening is instant.
 */
export function PreviewDrawer({
  open,
  size,
  onOpenChange,
  onSizeChange,
  children,
}: {
  open: boolean;
  size: PreviewSize;
  onOpenChange: (open: boolean) => void;
  onSizeChange: (size: PreviewSize) => void;
  children: ReactNode;
}) {
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  if (!mounted) return null;

  return (
    <>
      <div className={styles.scrim} hidden={!open} onClick={() => onOpenChange(false)} aria-hidden="true" />
      <aside id="widget-preview-pane" className={styles.pane} data-size={size} hidden={!open} aria-label="Preview">
        <header className={styles.header}>
          <div className={styles.titleWrap}>
            <span className={styles.title}>Preview</span>
            <span className={styles.subtle}>Updates as you edit</span>
          </div>
          <div className={styles.actions}>
            <span className={styles.sizeToggle}>
              <s-button
                variant="tertiary"
                icon={size === "wide" ? "minimize" : "maximize"}
                accessibilityLabel={size === "wide" ? "Narrow preview" : "Widen preview"}
                onClick={() => onSizeChange(size === "wide" ? "side" : "wide")}
              />
            </span>
            <s-button variant="tertiary" icon="x" accessibilityLabel="Close preview" onClick={() => onOpenChange(false)} />
          </div>
        </header>
        <div className={styles.body}>{children}</div>
      </aside>
    </>
  );
}
