import { describe, expect, it } from "bun:test";
import { formatUrlTarget, resolveUrl } from "./url";

describe("resolveUrl", () => {
  it("should resolve absolute URLs", () => {
    expect(resolveUrl("https://example.com/a?token=secret")?.href).toBe(
      "https://example.com/a?token=secret",
    );
  });

  it("should resolve relative URLs against a base", () => {
    expect(
      resolveUrl("/changelog", "https://example.com/releases/v1")?.href,
    ).toBe("https://example.com/changelog");
    expect(resolveUrl("../v2", "https://example.com/releases/v1")?.href).toBe(
      "https://example.com/v2",
    );
  });

  it("should resolve absolute URLs even with an empty base", () => {
    expect(resolveUrl("https://example.com/a", "")?.href).toBe(
      "https://example.com/a",
    );
  });

  it("should return null for invalid or unresolved URLs", () => {
    expect(resolveUrl("/relative")).toBeNull();
    expect(resolveUrl("http://[invalid")).toBeNull();
    expect(
      resolveUrl("http://[invalid", "https://example.com/base"),
    ).toBeNull();
  });
});

describe("formatUrlTarget", () => {
  it("should keep only host and pathname", () => {
    const parsed = new URL("https://example.com:8443/a/b?token=secret#section");
    expect(formatUrlTarget(parsed)).toBe("example.com:8443/a/b");
  });
});
