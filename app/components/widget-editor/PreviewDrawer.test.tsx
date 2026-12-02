// The editor's preview drawer: hidden by default, opened from the floating
// launcher or the P key, closed by Esc, remembered across visits, and never
// stealing a keystroke meant for a text field.
import { beforeEach, describe, expect, it } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PreviewDrawer, usePreviewDrawer } from "./PreviewDrawer";

function Harness({ pending = false }: { pending?: boolean }) {
  const drawer = usePreviewDrawer();
  return (
    <>
      <input aria-label="Heading" />
      <PreviewDrawer
        open={drawer.open}
        size={drawer.size}
        onOpenChange={drawer.setOpen}
        onSizeChange={drawer.setSize}
        pending={pending}
      >
        <p>preview body</p>
      </PreviewDrawer>
    </>
  );
}

const panel = () => document.getElementById("widget-preview-drawer")!;

describe("PreviewDrawer", () => {
  beforeEach(() => window.localStorage.clear());

  it("starts closed and does not mount the preview until first opened", () => {
    render(<Harness />);
    expect(panel().hasAttribute("data-open")).toBe(false);
    expect(screen.queryByText("preview body")).toBeNull();
  });

  it("opens from the launcher and closes with Esc, keeping the preview mounted", async () => {
    render(<Harness />);
    await userEvent.click(screen.getByRole("button", { name: /preview/i }));
    expect(panel().hasAttribute("data-open")).toBe(true);
    expect(screen.getByText("preview body")).toBeTruthy();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(panel().hasAttribute("data-open")).toBe(false);
    expect(screen.getByText("preview body")).toBeTruthy();
  });

  it("toggles with P, but not while typing in a field", async () => {
    render(<Harness />);
    fireEvent.keyDown(window, { key: "p" });
    expect(panel().hasAttribute("data-open")).toBe(true);
    fireEvent.keyDown(window, { key: "p" });
    expect(panel().hasAttribute("data-open")).toBe(false);

    const input = screen.getByLabelText("Heading");
    fireEvent.keyDown(input, { key: "p" });
    expect(panel().hasAttribute("data-open")).toBe(false);
  });

  it("switches between side and wide", async () => {
    render(<Harness />);
    fireEvent.keyDown(window, { key: "p" });
    expect(panel().getAttribute("data-size")).toBe("side");
    await userEvent.click(screen.getByRole("button", { name: "Widen preview" }));
    expect(panel().getAttribute("data-size")).toBe("wide");
  });

  it("remembers being open for the next visit", async () => {
    const first = render(<Harness />);
    fireEvent.keyDown(window, { key: "p" });
    first.unmount();
    await act(async () => {
      render(<Harness />);
    });
    expect(panel().hasAttribute("data-open")).toBe(true);
  });

  it("flags unseen changes on the launcher", () => {
    render(<Harness pending />);
    expect(screen.getByLabelText("Updated")).toBeTruthy();
  });
});
