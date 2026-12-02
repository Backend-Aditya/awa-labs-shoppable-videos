// The editor's preview pane: hidden by default, toggled from the page
// header or the P key, closed by Esc, remembered across visits, and never
// stealing a keystroke meant for a text field.
import { beforeEach, describe, expect, it } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PreviewDrawer, usePreviewDrawer, usePreviewShortcuts } from "./PreviewDrawer";

function Harness() {
  const drawer = usePreviewDrawer();
  usePreviewShortcuts(drawer.open, drawer.setOpen);
  return (
    <>
      <input aria-label="Heading" />
      <button type="button" onClick={() => drawer.setOpen(!drawer.open)}>
        toggle
      </button>
      <PreviewDrawer open={drawer.open} size={drawer.size} onOpenChange={drawer.setOpen} onSizeChange={drawer.setSize}>
        <p>preview body</p>
      </PreviewDrawer>
    </>
  );
}

const pane = () => document.getElementById("widget-preview-pane");
const isOpen = () => Boolean(pane() && !pane()!.hidden);

describe("PreviewDrawer", () => {
  beforeEach(() => window.localStorage.clear());

  it("starts closed and does not mount the preview until first opened", () => {
    render(<Harness />);
    expect(pane()).toBeNull();
    expect(screen.queryByText("preview body")).toBeNull();
  });

  it("opens, then closes with Esc while keeping the preview mounted", async () => {
    render(<Harness />);
    await userEvent.click(screen.getByRole("button", { name: "toggle" }));
    expect(isOpen()).toBe(true);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(isOpen()).toBe(false);
    expect(screen.getByText("preview body", { selector: "p" })).toBeTruthy();
  });

  it("toggles with P, but not while typing in a field", () => {
    render(<Harness />);
    fireEvent.keyDown(window, { key: "p" });
    expect(isOpen()).toBe(true);
    fireEvent.keyDown(window, { key: "p" });
    expect(isOpen()).toBe(false);

    fireEvent.keyDown(screen.getByLabelText("Heading"), { key: "p" });
    expect(isOpen()).toBe(false);
  });

  it("switches between side and wide", () => {
    render(<Harness />);
    fireEvent.keyDown(window, { key: "p" });
    expect(pane()!.getAttribute("data-size")).toBe("side");
    fireEvent.click(document.querySelector('s-button[accessibilityLabel="Widen preview"], s-button[accessibilitylabel="Widen preview"]')!);
    expect(pane()!.getAttribute("data-size")).toBe("wide");
  });

  it("remembers being open for the next visit", async () => {
    const first = render(<Harness />);
    fireEvent.keyDown(window, { key: "p" });
    first.unmount();
    await act(async () => {
      render(<Harness />);
    });
    expect(isOpen()).toBe(true);
  });
});
