import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { HostPicker } from "./HostPicker";

const radio = (name: RegExp) => screen.getByRole("radio", { name });

describe("HostPicker", () => {
  it("shows both hosts with what each is good at, Shopify recommended", () => {
    render(<HostPicker value="shopify" onChange={() => {}} filesReady />);
    expect(screen.getByRole("radiogroup", { name: "Video hosting" })).toBeInTheDocument();
    expect(radio(/Shopify Files/)).toHaveAttribute("aria-checked", "true");
    expect(radio(/Cloudflare Stream/)).toHaveAttribute("aria-checked", "false");
    expect(radio(/Shopify Files/)).toHaveTextContent("Recommended");
    expect(screen.getByText("No storage or streaming fees")).toBeInTheDocument();
    expect(screen.getByText("Animated hover previews in the app")).toBeInTheDocument();
  });

  it("picks a host by click and by arrow keys", () => {
    const onChange = vi.fn();
    render(<HostPicker value="shopify" onChange={onChange} filesReady />);
    fireEvent.click(radio(/Cloudflare Stream/));
    expect(onChange).toHaveBeenLastCalledWith("cloudflare");
    fireEvent.keyDown(radio(/Shopify Files/), { key: "ArrowRight" });
    expect(onChange).toHaveBeenLastCalledWith("cloudflare");
    // Only the checked card is a tab stop.
    expect(radio(/Shopify Files/)).toHaveAttribute("tabindex", "0");
    expect(radio(/Cloudflare Stream/)).toHaveAttribute("tabindex", "-1");
  });

  it("explains how to enable Shopify Files before the permission is approved", () => {
    render(<HostPicker value="cloudflare" onChange={() => {}} filesReady={false} />);
    expect(radio(/Shopify Files/)).toBeDisabled();
    expect(screen.getByText(/approve the Files permission/)).toBeInTheDocument();
    expect(screen.queryByText("No storage or streaming fees")).toBeNull();
  });

  it("compact: one line per host; disabled while uploading", () => {
    render(<HostPicker value="shopify" onChange={() => {}} filesReady compact disabled />);
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.getByText("Free, stored in your store")).toBeInTheDocument();
    expect(radio(/Cloudflare Stream/)).toBeDisabled();
  });
});
