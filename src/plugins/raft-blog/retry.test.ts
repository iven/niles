import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  capturingLogger,
  createTestContext,
  createTestItem,
} from "../../test-fixtures";
import plugin from "./index";

const ARTICLE_URL = "https://raft.build/zh-cn/resources/blog/sample/";
const ARTICLE_HTML = `<!doctype html><html><head><meta name="description" content="中文摘要"></head><body><article class="blog-article-main"><a href="/zh-cn/resources/blog/">← 全部文章</a><div class="card"><header class="card-header"><h1 class="card-title">中文标题</h1></header><div class="card-content"><p>完整中文正文</p></div></div></article></body></html>`;

let originalFetch: typeof globalThis.fetch;
let fetchCalls = 0;

function htmlResponse(): Response {
  return new Response(ARTICLE_HTML, {
    status: 200,
    headers: { "Content-Type": "text/html" },
  });
}

function requestUrl(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function installFetch(handler: (url: string) => Promise<Response>): void {
  async function mockFetch(
    input: string | URL | Request,
    _init?: RequestInit,
  ): Promise<Response> {
    fetchCalls += 1;
    return handler(requestUrl(input));
  }
  // Bun 的 fetch 类型还带 preconnect 属性，替换时必须保留
  globalThis.fetch = Object.assign(mockFetch, {
    preconnect: originalFetch.preconnect,
  });
}

beforeEach(() => {
  originalFetch = globalThis.fetch;
  fetchCalls = 0;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

async function runPlugin() {
  const { logger, lines } = capturingLogger();
  const item = createTestItem({
    title: "English title",
    link: ARTICLE_URL,
    pubDate: "Mon, 09 Nov 2026 00:00:00 +0800",
    description: "English summary",
    guid: ARTICLE_URL,
    extra: { meta: "English summary" },
  });
  const [result] = await plugin.processItems(
    [item],
    {},
    createTestContext({ logger }),
  );
  return { result, lines };
}

describe("raft-blog ky 重试", () => {
  it("503 后重试成功并写入中文内容", async () => {
    let attempts = 0;
    installFetch(async () => {
      attempts += 1;
      return attempts === 1
        ? new Response("busy", { status: 503 })
        : htmlResponse();
    });

    const { result, lines } = await runPlugin();

    expect(fetchCalls).toBe(2);
    expect(result?.title).toBe("中文标题");
    expect(result?.description).toContain("完整中文正文");
    expect(result?.extra.meta).toBe("中文摘要");
    expect(lines.some((line) => line.includes("失败"))).toBe(false);
  });

  it("429 后重试成功并写入中文内容", async () => {
    let attempts = 0;
    installFetch(async () => {
      attempts += 1;
      return attempts === 1
        ? new Response("rate limited", { status: 429 })
        : htmlResponse();
    });

    const { result, lines } = await runPlugin();

    expect(fetchCalls).toBe(2);
    expect(result?.title).toBe("中文标题");
    expect(result?.description).toContain("完整中文正文");
    expect(result?.extra.meta).toBe("中文摘要");
    expect(lines.some((line) => line.includes("失败"))).toBe(false);
  });

  it("连续 3 次 503 后停止，回退英文 RSS 标题/摘要并告警", async () => {
    installFetch(async () => new Response("busy", { status: 503 }));

    const { result, lines } = await runPlugin();

    expect(fetchCalls).toBe(3);
    expect(result?.title).toBe("English title");
    expect(result?.description).toBe("English summary");
    expect(result?.extra.meta).toBe("English summary");
    expect(
      lines.filter((line) => line.includes(`抓取内容 ${ARTICLE_URL} 失败`)),
    ).toHaveLength(1);
  });

  it("404 不重试，只请求 1 次并回退英文 RSS 标题/摘要", async () => {
    installFetch(async () => new Response("not found", { status: 404 }));

    const { result, lines } = await runPlugin();

    expect(fetchCalls).toBe(1);
    expect(result?.title).toBe("English title");
    expect(result?.description).toBe("English summary");
    expect(
      lines.some((line) => line.includes(`抓取内容 ${ARTICLE_URL} 失败`)),
    ).toBe(true);
  });

  it("网络错误不重试，只请求 1 次并回退英文 RSS 标题/摘要", async () => {
    installFetch(async () => {
      throw new TypeError("network down");
    });

    const { result, lines } = await runPlugin();

    expect(fetchCalls).toBe(1);
    expect(result?.title).toBe("English title");
    expect(result?.description).toBe("English summary");
    expect(
      lines.some((line) => line.includes(`抓取内容 ${ARTICLE_URL} 失败`)),
    ).toBe(true);
  });
});
