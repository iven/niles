import { isHTTPError } from "ky";
import { parseHTML } from "linkedom";
import { http } from "../../lib/http";
import { LEVEL } from "../../lib/level";
import { basePlugin, type PluginContext } from "../../plugin";
import type { FeedItem } from "../../types";

const REQUEST_INTERVAL_MS = 300;
const RETRY_LIMIT = 2;
const RETRY_DELAY_MS = 1000;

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
    if (isHTTPError(error)) {
      await error.response.body?.cancel().catch(() => {});
    }
    context.logger.warn(`抓取内容 ${url} 失败: ${error}`);
  }

  return item;
}

export default plugin;
