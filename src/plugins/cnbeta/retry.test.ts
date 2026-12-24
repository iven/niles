import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  capturingLogger,
  createTestContext,
  createTestItem,
} from "../../test-fixtures";
import plugin from "./index";

const ARTICLE_URL = "https://www.cnbeta.com.tw/articles/tech/retry.htm";
const ARTICLE_HTML =
  '<div class="article-summary"><span class="topic">topic</span><p>摘要</p></div><div class="article-content"><p>完整正文</p></div>';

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
    link: ARTICLE_URL,
    description: "RSS 原摘要",
  });
  const [result] = await plugin.processItems(
    [item],
    {},
    createTestContext({ logger }),
  );
  return { result, lines };
}

describe("cnbeta ky 重试", () => {
  it("503 后重试成功并写入完整正文", async () => {
    let attempts = 0;
    installFetch(async () => {
      attempts += 1;
      return attempts === 1
        ? new Response("busy", { status: 503 })
        : htmlResponse();
    });

    const { result, lines } = await runPlugin();

    expect(fetchCalls).toBe(2);
    expect(result?.description).toBe("<p>摘要</p><p>完整正文</p>");
    expect(lines.some((line) => line.includes("失败"))).toBe(false);
  });

  it("429 后重试成功并写入完整正文", async () => {
    let attempts = 0;
    installFetch(async () => {
      attempts += 1;
      return attempts === 1
        ? new Response("rate limited", { status: 429 })
        : htmlResponse();
    });

    const { result, lines } = await runPlugin();

    expect(fetchCalls).toBe(2);
    expect(result?.description).toBe("<p>摘要</p><p>完整正文</p>");
    expect(lines.some((line) => line.includes("失败"))).toBe(false);
  });

  it("连续 3 次 503 后停止，保留原 description 并告警", async () => {
    installFetch(async () => new Response("busy", { status: 503 }));

    const { result, lines } = await runPlugin();

    expect(fetchCalls).toBe(3);
    expect(result?.description).toBe("RSS 原摘要");
    expect(
      lines.filter((line) => line.includes(`抓取内容 ${ARTICLE_URL} 失败`)),
    ).toHaveLength(1);
  });

  it("404 不重试，只请求 1 次并保留原 description", async () => {
    installFetch(async () => new Response("not found", { status: 404 }));

    const { result, lines } = await runPlugin();

    expect(fetchCalls).toBe(1);
    expect(result?.description).toBe("RSS 原摘要");
    expect(
      lines.some((line) => line.includes(`抓取内容 ${ARTICLE_URL} 失败`)),
    ).toBe(true);
  });

  it("网络错误不重试，只请求 1 次并保留原 description", async () => {
    installFetch(async () => {
      throw new TypeError("network down");
    });

    const { result, lines } = await runPlugin();

    expect(fetchCalls).toBe(1);
    expect(result?.description).toBe("RSS 原摘要");
    expect(
      lines.some((line) => line.includes(`抓取内容 ${ARTICLE_URL} 失败`)),
    ).toBe(true);
  });

  it("重试结束后再等待 300ms 才抓取下一个条目", async () => {
    const SECOND_URL = "https://www.cnbeta.com.tw/articles/tech/next.htm";
    const callTimes: Array<{ url: string; at: number }> = [];
    let firstAttempts = 0;
    installFetch(async (url) => {
      callTimes.push({ url, at: Date.now() });
      if (url === ARTICLE_URL) {
        firstAttempts += 1;
        if (firstAttempts === 1) {
          return new Response("busy", { status: 503 });
        }
      }
      return htmlResponse();
    });

    const { logger } = capturingLogger();
    await plugin.processItems(
      [
        createTestItem({ link: ARTICLE_URL, guid: "first" }),
        createTestItem({ link: SECOND_URL, guid: "second" }),
      ],
      {},
      createTestContext({ logger }),
    );

    expect(fetchCalls).toBe(3);
    const [first, retry, second] = callTimes;
    expect(first?.url).toBe(ARTICLE_URL);
    expect(retry?.url).toBe(ARTICLE_URL);
    expect(second?.url).toBe(SECOND_URL);
    if (!first || !retry || !second) {
      throw new Error("缺少请求记录");
    }
    expect(retry.at - first.at).toBeGreaterThanOrEqual(950);
    expect(second.at - retry.at).toBeGreaterThanOrEqual(300);
  });
});
