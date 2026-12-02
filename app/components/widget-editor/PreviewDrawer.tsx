import type { ReactNode } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import styles from "./drawer.module.css";

export type PreviewSize = "side" | "wide";

const STORAGE_KEY = "awa:widget-editor:preview";

interface Stored {
  open: boolean;
  size: PreviewSize;
}

function readStored(): Stored {
  try {
    const raw = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "null") as Partial<Stored> | null;
    return { open: raw?.open === true, size: raw?.size === "wide" ? "wide" : "side" };
  } catch {
    return { open: false, size: "side" };
  }
}

/**
 * Open/size state for the editor's preview drawer, remembered across visits
 * so a merchant who likes the preview open keeps it open.
 */
export function usePreviewDrawer() {
  const [state, setState] = useState<Stored>({ open: false, size: "side" });
  const loaded = useRef(false);

  useEffect(() => {
    setState(readStored());
    loaded.current = true;
  }, []);

  useEffect(() => {
    if (!loaded.current) return;
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
      // Private mode or storage full: the drawer just won't remember.
    }
  }, [state]);

  const setOpen = useCallback((open: boolean) => setState((s) => ({ ...s, open })), []);
  const setSize = useCallback((size: PreviewSize) => setState((s) => ({ ...s, size })), []);
  return useMemo(() => ({ open: state.open, size: state.size, setOpen, setSize }), [state, setOpen, setSize]);
}

function isTypingTarget(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.closest("[role='slider']") !== null;
}

/**
 * The live preview as a slide-over panel. On wide screens it docks beside
 * the settings (the editor reserves room for it, so it never covers an
 * input); on narrow ones it floats over them and Esc closes it. It mounts
 * on first open and stays mounted, so reopening is instant.
 */
export function PreviewDrawer({
  open,
  size,
  onOpenChange,
  onSizeChange,
  pending,
  children,
}: {
  open: boolean;
  size: PreviewSize;
  onOpenChange: (open: boolean) => void;
  onSizeChange: (size: PreviewSize) => void;
  /** Settings changed while the drawer was closed. */
  pending: boolean;
  children: ReactNode;
}) {
  const [mounted, setMounted] = useState(open);
  const panelRef = useRef<HTMLElement>(null);
  const launcherRef = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(open);

  useEffect(() => {
    if (open) setMounted(true);
  }, [open]);

  // Hand focus to the panel on open and back to the launcher on close,
  // but only when the change came from the keyboard/launcher, not on load.
  useEffect(() => {
    if (open && !wasOpen.current) panelRef.current?.focus({ preventScroll: true });
    if (!open && wasOpen.current && panelRef.current?.contains(document.activeElement)) {
      launcherRef.current?.focus({ preventScroll: true });
    }
    wasOpen.current = open;
  }, [open]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "Escape" && open) {
        onOpenChange(false);
        return;
      }
      if ((e.key === "p" || e.key === "P") && !isTypingTarget(e.target)) {
        e.preventDefault();
        onOpenChange(!open);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onOpenChange]);

  return (
    <>
      <button
        ref={launcherRef}
        type="button"
        className={styles.launcher}
        data-open={open || undefined}
        aria-expanded={open}
        aria-controls="widget-preview-drawer"
        onClick={() => onOpenChange(!open)}
      >
        <EyeIcon />
        <span>{open ? "Hide preview" : "Preview"}</span>
        {!open && pending && <span className={styles.dot} aria-label="Updated" />}
        <kbd className={styles.kbd} aria-hidden="true">
          P
        </kbd>
      </button>

      <div className={styles.scrim} data-open={open || undefined} onClick={() => onOpenChange(false)} aria-hidden="true" />

      <aside
        ref={panelRef}
        id="widget-preview-drawer"
        className={styles.panel}
        data-open={open || undefined}
        data-size={size}
        aria-label="Live preview"
        aria-hidden={!open}
        {...(open ? {} : { inert: "" })}
        tabIndex={-1}
      >
        <header className={styles.header}>
          <div className={styles.titleWrap}>
            <span className={styles.liveDot} />
            <span className={styles.title}>Live preview</span>
            <span className={styles.subtle}>Updates as you edit</span>
          </div>
          <div className={styles.actions}>
            <button
              type="button"
              className={styles.iconBtn}
              aria-label={size === "wide" ? "Narrow preview" : "Widen preview"}
              title={size === "wide" ? "Narrow preview" : "Widen preview"}
              onClick={() => onSizeChange(size === "wide" ? "side" : "wide")}
            >
              {size === "wide" ? <CollapseIcon /> : <ExpandIcon />}
            </button>
            <button
              type="button"
              className={styles.iconBtn}
              aria-label="Close preview"
              title="Close (Esc)"
              onClick={() => onOpenChange(false)}
            >
              <CloseIcon />
            </button>
          </div>
        </header>
        <div className={styles.body}>{mounted ? children : null}</div>
      </aside>
    </>
  );
}

function EyeIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
      <path d="M1.75 10S4.75 4.25 10 4.25 18.25 10 18.25 10 15.25 15.75 10 15.75 1.75 10 1.75 10Z" strokeLinejoin="round" />
      <circle cx="10" cy="10" r="2.5" />
    </svg>
  );
}

function ExpandIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
      <path d="M12 3.5h4.5V8M8 16.5H3.5V12M16.5 3.5 11.5 8.5M3.5 16.5l5-5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function CollapseIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
      <path d="M16.5 8.5H12V4M3.5 11.5H8V16M12 8.5l4.5-5M8 11.5l-4.5 5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
      <path d="m5 5 10 10M15 5 5 15" strokeLinecap="round" />
    </svg>
  );
}
