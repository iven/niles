import { describe, expect, it } from "bun:test";
import { formatUrlTarget, resolveUrl } from "./url";

describe("resolveUrl", () => {
  it("should parse an absolute URL without a base", () => {
    expect(resolveUrl("https://example.com/a?x=1#top")?.href).toBe(
      "https://example.com/a?x=1#top",
    );
  });

  it("should resolve a relative URL against the base", () => {
    expect(
      resolveUrl("/changelog", "https://example.com/releases/v1")?.href,
    ).toBe("https://example.com/changelog");
    expect(resolveUrl("v2", "https://example.com/releases/v1/")?.href).toBe(
      "https://example.com/releases/v1/v2",
    );
  });

  it("should prefer an absolute URL even when the base is invalid", () => {
    expect(resolveUrl("https://example.com/a", "not a url")?.href).toBe(
      "https://example.com/a",
    );
  });

  it("should return null when the input cannot be resolved", () => {
    expect(resolveUrl("not a url")).toBeNull();
    expect(resolveUrl("http://[invalid")).toBeNull();
    expect(resolveUrl("")).toBeNull();
    expect(resolveUrl("/relative", "")).toBeNull();
    expect(resolveUrl("/relative", "not a url")).toBeNull();
  });
});

describe("formatUrlTarget", () => {
  it("should keep only host and pathname", () => {
    expect(
      formatUrlTarget(
        new URL("https://example.com:8443/news/a?token=secret#section"),
      ),
    ).toBe("example.com:8443/news/a");
  });

  it("should drop userinfo and use the root path for bare hosts", () => {
    expect(formatUrlTarget(new URL("https://user@example.com"))).toBe(
      "example.com/",
    );
  });
});
