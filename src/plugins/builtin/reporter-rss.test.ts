import { describe, expect, it } from "bun:test";
import type { FeedItem } from "../../types";
import { formatItems } from "./reporter-rss";

describe("formatItems", () => {
  it("should filter out excluded items", () => {
    const items: FeedItem[] = [
      {
        title: "Item 1",
        link: "http://example.com/1",
        pubDate: "2024-01-01",
        description: "Description 1",
        guid: "guid-1",
        extra: {},
        level: 2,
        reason: "Very interesting",
      },
      {
        title: "Item 2",
        link: "http://example.com/2",
        pubDate: "2024-01-02",
        description: "Description 2",
        guid: "guid-2",
        extra: {},
        level: -1,
        reason: "Not interesting",
      },
    ];

    const result = formatItems(items);

    expect(result).toBeArrayOfSize(1);
    expect(result[0]?.title).toBe("⭐⭐ Item 1");
  });

  it("should add double stars to level 2 items", () => {
    const items: FeedItem[] = [
      {
        title: "Critical Item",
        link: "http://example.com/1",
        pubDate: "2024-01-01",
        description: "Description",
        guid: "guid-1",
        extra: {},
        level: 2,
        reason: "Must read",
      },
    ];

    const result = formatItems(items);

    expect(result[0]?.title).toBe("⭐⭐ Critical Item");
  });

  it("should add single star to level 1 items", () => {
    const items: FeedItem[] = [
      {
        title: "Recommended Item",
        link: "http://example.com/1",
        pubDate: "2024-01-01",
        description: "Description",
        guid: "guid-1",
        extra: {},
        level: 1,
        reason: "Worth reading",
      },
    ];

    const result = formatItems(items);

    expect(result[0]?.title).toBe("⭐ Recommended Item");
  });

  it("should not add stars to level 0 items", () => {
    const items: FeedItem[] = [
      {
        title: "Optional Item",
        link: "http://example.com/1",
        pubDate: "2024-01-01",
        description: "Description",
        guid: "guid-1",
        extra: {},
        level: 0,
        reason: "Maybe interesting",
      },
    ];

    const result = formatItems(items);

    expect(result[0]?.title).toBe("Optional Item");
  });

  it("should append level label and reason to description", () => {
    const cases: Array<[FeedItem["level"], string]> = [
      [2, "必看"],
      [1, "推荐"],
      [0, "可选"],
    ];

    for (const [level, label] of cases) {
      const items: FeedItem[] = [
        {
          title: "Item",
          link: "http://example.com/1",
          pubDate: "2024-01-01",
          description: "Original description",
          guid: "guid-1",
          extra: {},
          level,
          reason: "Test reason",
        },
      ];

      const result = formatItems(items);

      expect(result[0]?.description).toBe(
        `<p><small style="opacity: 0.7;">[${label}] Test reason</small></p>Original description`,
      );
    }
  });

  it("should use link as guid if guid is empty", () => {
    const items: FeedItem[] = [
      {
        title: "Item",
        link: "http://example.com/1",
        pubDate: "2024-01-01",
        description: "Description",
        guid: "",
        extra: {},
        level: 2,
        reason: "Reason",
      },
    ];

    const result = formatItems(items);

    expect(result[0]?.guid).toEqual({
      value: "http://example.com/1",
      isPermaLink: false,
    });
  });

  it("should show only reason for ungraded items", () => {
    const items: FeedItem[] = [
      {
        title: "Unknown Item",
        link: "http://example.com/1",
        pubDate: "2024-01-01",
        description: "Description",
        guid: "guid-1",
        extra: {},
        level: null,
        reason: "未分级",
      },
    ];

    const result = formatItems(items);

    expect(result[0]?.title).toBe("Unknown Item");
    expect(result[0]?.description).toBe(
      '<p><small style="opacity: 0.7;">未分级</small></p>Description',
    );
  });
});
