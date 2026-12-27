import { isHTTPError } from "ky";
import { parseHTML } from "linkedom";
import { http } from "../../lib/http";
import { LEVEL } from "../../lib/level";
import { basePlugin, type PluginContext } from "../../plugin";
import type { FeedItem } from "../../types";

const REQUEST_INTERVAL_MS = 300;
const RETRY_LIMIT = 2;
const RETRY_DELAY_MS = 1000;
const DIAGNOSTIC_HEADERS = [
  "server",
  "cf-ray",
  "cf-cache-status",
  "age",
  "cf-mitigated",
  "content-type",
] as const;
const DIAGNOSTIC_BODY_LIMIT = 300;
const DIAGNOSTIC_BODY_TIMEOUT_MS = 2000;

interface FetchFailureDiagnostics {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
  pubDate: string;
  requestedAt: string;
}

const plugin = {
  ...basePlugin,
  async processItems(
    items: FeedItem[],
    _options: object,
    context: PluginContext,
  ): Promise<FeedItem[]> {
    context.logger.start("开始抓取内容...");
    const results: FeedItem[] = [];
    let fetchedCount = 0;
    for (const item of items) {
      const url = item.link;
      if (item.level === LEVEL.EXCLUDED || !url) {
        results.push(item);
        continue;
      }
      if (fetchedCount > 0) {
        await sleep(REQUEST_INTERVAL_MS);
      }
      fetchedCount += 1;
      results.push(await processOne(item, url, context));
    }
    const count = results.filter(
      (item) => item.level !== LEVEL.EXCLUDED,
    ).length;
    context.logger.success(`抓取内容完成（${count} 个条目）`);
    return results;
  },
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function processOne(
  item: FeedItem,
  url: string,
  context: PluginContext,
): Promise<FeedItem> {
  const requestedAt = new Date().toISOString();
  try {
    const html = await http
      .get(url, {
        retry: {
          limit: RETRY_LIMIT,
          delay: () => RETRY_DELAY_MS,
          shouldRetry: ({ error }) =>
            isHTTPError(error) &&
            (error.response.status === 503 || error.response.status === 429),
        },
      })
      .text();
    const { document } = parseHTML(html);

    const summary = document.querySelector(".article-summary");
    const content = document.querySelector(".article-content");

    const htmlParts: string[] = [];

    if (summary) {
      const topic = summary.querySelector(".topic");
      if (topic) topic.remove();
      htmlParts.push(summary.innerHTML);
    }

    if (content) {
      htmlParts.push(content.innerHTML);
    }

    if (htmlParts.length > 0) {
      item.description = htmlParts.join("");
      context.logger.debug(`  抓取内容: ${item.title}`);
    }
  } catch (error) {
    const diagnostics: FetchFailureDiagnostics = {
      pubDate: item.pubDate,
      requestedAt,
    };
    if (isHTTPError(error)) {
      diagnostics.status = error.response.status;
      diagnostics.headers = pickDiagnosticHeaders(error.response.headers);
      diagnostics.body = await readBodyPreview(error.response);
    }
    context.logger.warn(
      `抓取内容 ${url} 失败: ${error} diagnostics=${JSON.stringify(diagnostics)}`,
    );
  }

  return item;
}

function pickDiagnosticHeaders(headers: Headers): Record<string, string> {
  const picked: Record<string, string> = {};
  for (const name of DIAGNOSTIC_HEADERS) {
    const value = headers.get(name);
    if (value !== null) {
      picked[name] = value;
    }
  }
  return picked;
}

async function readBodyPreview(response: Response): Promise<string> {
  if (!response.body) {
    return "";
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const timeout = setTimeout(() => {
    void reader.cancel().catch(() => {});
  }, DIAGNOSTIC_BODY_TIMEOUT_MS);
  let text = "";
  try {
    while (text.length < DIAGNOSTIC_BODY_LIMIT) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } catch {
    // 读取失败时保留已读到的部分
  } finally {
    clearTimeout(timeout);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return text.slice(0, DIAGNOSTIC_BODY_LIMIT);
}

export default plugin;
