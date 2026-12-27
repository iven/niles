import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
  mock,
} from "bun:test";
import { HTTPError } from "ky";
import { LEVEL } from "../../lib/level";
import {
  capturingLogger,
  createTestContext,
  createTestItem,
} from "../../test-fixtures";

interface RequestRecord {
  url: string;
  at: number;
}

const requests: RequestRecord[] = [];
const responses = new Map<string, () => string>();
let inFlight = 0;
let maxInFlight = 0;

/** 每个用例自己登记的响应；未登记的 URL 直接抛错，避免 mock 失效时静默通过 */
mock.module("../../lib/http", () => ({
  http: {
    get(url: string) {
      requests.push({ url, at: Date.now() });
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const respond = responses.get(url);
      if (!respond) {
        inFlight -= 1;
        throw new Error(`测试未登记的请求: ${url}`);
      }
      return {
        text: async () => {
          await Promise.resolve();
          try {
            return respond();
          } finally {
            inFlight -= 1;
          }
        },
      };
    },
  },
}));

const { default: plugin } = await import("./index");

const URL_A = "https://www.cnbeta.com.tw/articles/tech/1.htm";
const URL_B = "https://www.cnbeta.com.tw/articles/tech/2.htm";
const URL_C = "https://www.cnbeta.com.tw/articles/tech/3.htm";

function articleHtml(marker: string): string {
  return `<div class="article-summary"><span class="topic">topic</span><p>摘要 ${marker}</p></div><div class="article-content"><p>正文 ${marker}</p></div>`;
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

async function advance(ms: number): Promise<void> {
  jest.advanceTimersByTime(ms);
  await flushMicrotasks();
}

let clock = Date.now() + 60_000;

beforeEach(() => {
  clock += 60_000;
  jest.useFakeTimers({ now: clock });
  responses.clear();
  requests.length = 0;
  inFlight = 0;
  maxInFlight = 0;
});

afterEach(() => {
  jest.useRealTimers();
});

describe("cnbeta processItems", () => {
  it("提取 .article-summary（移除 .topic）与 .article-content", async () => {
    responses.set(URL_A, () => articleHtml("A"));

    const [result] = await plugin.processItems(
      [createTestItem({ link: URL_A, description: "RSS 原摘要" })],
      {},
      createTestContext(),
    );

    expect(result?.description).toBe("<p>摘要 A</p><p>正文 A</p>");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.at).toBe(clock);
  });

  it("串行抓取：同一时刻最多一个在途请求，相邻条目间隔 300ms 且保序", async () => {
    responses.set(URL_A, () => articleHtml("A"));
    responses.set(URL_B, () => articleHtml("B"));
    responses.set(URL_C, () => articleHtml("C"));

    const promise = plugin.processItems(
      [
        createTestItem({ link: URL_A, guid: "a" }),
        createTestItem({ link: URL_B, guid: "b" }),
        createTestItem({ link: URL_C, guid: "c" }),
      ],
      {},
      createTestContext(),
    );

    await flushMicrotasks();
    expect(requests.map((r) => r.url)).toEqual([URL_A]);

    await advance(299);
    expect(requests.map((r) => r.url)).toEqual([URL_A]);

    await advance(1);
    expect(requests.map((r) => r.url)).toEqual([URL_A, URL_B]);

    await advance(300);
    expect(requests.map((r) => r.url)).toEqual([URL_A, URL_B, URL_C]);

    const results = await promise;
    expect(maxInFlight).toBe(1);
    expect(requests.map((r) => r.at - clock)).toEqual([0, 300, 600]);
    expect(results.map((r) => r.guid)).toEqual(["a", "b", "c"]);
  });

  it("LEVEL.EXCLUDED 与无 link 条目不请求、不触发间隔等待、原样保序", async () => {
    responses.set(URL_A, () => articleHtml("A"));
    responses.set(URL_B, () => articleHtml("B"));
    const excluded = createTestItem({
      link: "https://www.cnbeta.com.tw/articles/tech/excluded.htm",
      level: LEVEL.EXCLUDED,
      description: "排除项摘要",
    });
    const noLink = createTestItem({
      link: undefined,
      description: "无链接摘要",
    });

    const promise = plugin.processItems(
      [
        createTestItem({ link: URL_A }),
        excluded,
        noLink,
        createTestItem({ link: URL_B }),
      ],
      {},
      createTestContext(),
    );

    await flushMicrotasks();
    expect(requests.map((r) => r.url)).toEqual([URL_A]);

    await advance(300);
    expect(requests.map((r) => r.url)).toEqual([URL_A, URL_B]);

    await advance(300);
    expect(requests.map((r) => r.url)).toEqual([URL_A, URL_B]);

    const results = await promise;
    expect(requests.map((r) => r.at - clock)).toEqual([0, 300]);
    expect(results).toHaveLength(4);
    expect(results[1]).toBe(excluded);
    expect(results[2]).toBe(noLink);
    expect(results.map((r) => r.description)).toEqual([
      "<p>摘要 A</p><p>正文 A</p>",
      "排除项摘要",
      "无链接摘要",
      "<p>摘要 B</p><p>正文 B</p>",
    ]);
  });

  it("单条失败不阻塞后续条目，失败条目保留原 description 并告警", async () => {
    const URL_BAD = "https://www.cnbeta.com.tw/articles/tech/bad.htm";
    responses.set(URL_BAD, () => {
      throw new Error("boom");
    });
    responses.set(URL_A, () => articleHtml("A"));
    const { logger, lines } = capturingLogger();
    const bad = createTestItem({ link: URL_BAD, description: "原始摘要" });
    const good = createTestItem({ link: URL_A, description: "原始摘要 A" });

    const promise = plugin.processItems(
      [bad, good],
      {},
      createTestContext({ logger }),
    );

    await flushMicrotasks();
    expect(requests.map((r) => r.url)).toEqual([URL_BAD]);

    await advance(300);
    expect(requests.map((r) => r.url)).toEqual([URL_BAD, URL_A]);

    const results = await promise;
    expect(results[0]?.description).toBe("原始摘要");
    expect(results[1]?.description).toBe("<p>摘要 A</p><p>正文 A</p>");
    expect(
      lines.some((line) => line.includes(`抓取内容 ${URL_BAD} 失败`)),
    ).toBe(true);
  });

  it("HTTPError 失败时记录响应诊断信息并释放 response body", async () => {
    const URL_BAD = "https://www.cnbeta.com.tw/articles/tech/not-found.htm";
    let canceled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("x".repeat(400)));
      },
      cancel() {
        canceled = true;
      },
    });
    const error = new HTTPError(
      new Response(body, {
        status: 404,
        headers: {
          server: "cloudflare",
          "cf-ray": "abc-NRT",
          "cf-cache-status": "DYNAMIC",
          age: "0",
          "cf-mitigated": "challenge",
          "content-type": "text/html; charset=utf-8",
          "x-other": "ignored",
        },
      }),
      new Request(URL_BAD),
      {
        method: "GET",
        retry: {},
        prefixUrl: "",
        onDownloadProgress: undefined,
        onUploadProgress: undefined,
        context: {},
      },
    );
    responses.set(URL_BAD, () => {
      throw error;
    });
    const { logger, lines } = capturingLogger();
    const pubDate = "2026-12-27T08:30:04Z";

    const [result] = await plugin.processItems(
      [
        createTestItem({
          link: URL_BAD,
          pubDate,
          description: "原始摘要",
        }),
      ],
      {},
      createTestContext({ logger }),
    );

    expect(canceled).toBe(true);
    expect(result?.description).toBe("原始摘要");
    const warning = lines.find((line) =>
      line.includes(`抓取内容 ${URL_BAD} 失败`),
    );
    expect(warning).toBeDefined();
    const payload = JSON.parse(warning?.split("diagnostics=")[1] ?? "{}") as {
      status: number;
      headers: Record<string, string>;
      body: string;
      pubDate: string;
      requestedAt: string;
    };
    expect(payload.status).toBe(404);
    expect(payload.headers).toEqual({
      server: "cloudflare",
      "cf-ray": "abc-NRT",
      "cf-cache-status": "DYNAMIC",
      age: "0",
      "cf-mitigated": "challenge",
      "content-type": "text/html; charset=utf-8",
    });
    expect(payload.body).toBe("x".repeat(300));
    expect(payload.pubDate).toBe(pubDate);
    expect(payload.requestedAt).toBe(new Date(clock).toISOString());
  });
});
