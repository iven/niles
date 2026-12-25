import { parseFeed } from "feedsmith";
import { isHTTPError } from "ky";
import type { HTMLElement } from "linkedom";
import { parseHTML } from "linkedom";
import { http } from "../../lib/http";
import { LEVEL } from "../../lib/level";
import { withRetry } from "../../lib/retry";
import { resolveUrl } from "../../lib/url";
import {
  applyDryRunLimit,
  basePlugin,
  type Plugin,
  type PluginContext,
} from "../../plugin";
import type { FeedItem } from "../../types";

const FEED_URL = "https://raft.build/resources/blog/feed.xml";
const SITE_ORIGIN = "https://raft.build";
const ZH_BLOG_PATH_PREFIX = "/zh-cn/resources/blog/";
const BLOG_ITEM_PATH = /^\/resources\/blog\/([^/]+)\/$/;
const RETRY_LIMIT = 2;
const RETRY_DELAY_MS = 1000;
const META_DESCRIPTION_SELECTOR = 'meta[name="description"]';

interface ExtractedArticle {
  title: string;
  contentHtml: string;
  metaDescription: string;
}

const plugin: Plugin = {
  ...basePlugin,
  async collect(_options, context: PluginContext) {
    context.logger.start("开始获取条目...");
    const xml = await withRetry(() => http.get(FEED_URL).text());
    const { format, feed } = parseFeed(xml);
    if (format !== "rss") {
      throw new Error(`raft-blog: 不支持的 feed 格式 ${format}`);
    }

    const items: FeedItem[] = [];
    for (const raw of feed.items ?? []) {
      const link = toChineseArticleUrl(raw.link);
      if (!link) {
        context.logger.warn(`跳过不符合站内文章链接的条目: ${raw.link ?? ""}`);
        continue;
      }
      const description = raw.description ?? "";
      items.push({
        title: raw.title ?? "",
        link,
        pubDate: raw.pubDate ?? "",
        description,
        guid: link,
        extra: { meta: description },
        level: null,
        reason: "未分级",
      });
    }

    const result = applyDryRunLimit(items, context);
    context.logger.success(`获取到 ${result.length} 个条目`);
    return { items: result };
  },
  async processItems(items, _options, context) {
    context.logger.start("开始抓取内容...");
    const results = await Promise.all(
      items.map((item) =>
        item.level === LEVEL.EXCLUDED ? item : processOne(item, context),
      ),
    );
    const count = results.filter(
      (item) => item.level !== LEVEL.EXCLUDED,
    ).length;
    context.logger.success(`抓取内容完成（${count} 个条目）`);
    return results;
  },
};

function toChineseArticleUrl(rawLink: string | undefined): string | null {
  const resolved = resolveHttpUrl(rawLink ?? null, FEED_URL);
  if (!resolved) return null;
  const parsed = new URL(resolved);
  if (parsed.host !== "raft.build") return null;
  const slug = BLOG_ITEM_PATH.exec(parsed.pathname)?.[1];
  if (!slug) return null;
  return `${SITE_ORIGIN}${ZH_BLOG_PATH_PREFIX}${slug}/`;
}

async function processOne(
  item: FeedItem,
  context: PluginContext,
): Promise<FeedItem> {
  const url = item.link;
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
    const article = extractArticle(html, url);
    if (!article) {
      context.logger.warn(`抓取内容 ${url} 结构不符，保留 RSS 内容`);
      return item;
    }
    return {
      ...item,
      title: article.title,
      description: article.contentHtml,
      extra: article.metaDescription
        ? { ...item.extra, meta: article.metaDescription }
        : item.extra,
    };
  } catch (error) {
    if (isHTTPError(error)) {
      await error.response.body?.cancel().catch(() => {});
    }
    context.logger.warn(`抓取内容 ${url} 失败: ${error}`);
    return item;
  }
}

function extractArticle(
  html: string,
  pageUrl: string,
): ExtractedArticle | null {
  const { document } = parseHTML(html);
  const article = document.querySelector("article");
  const title = document.querySelector("h1")?.textContent?.trim() ?? "";
  if (!article || !title) return null;

  removePageChrome(article);
  if (!article.textContent?.trim()) return null;

  absolutizeUrls(article, pageUrl);
  return {
    title,
    contentHtml: article.innerHTML,
    // 当前 14 篇中文页都有 meta[name="description"]，缺失时不兜底 og:description，保留 RSS 摘要
    metaDescription:
      document
        .querySelector(META_DESCRIPTION_SELECTOR)
        ?.getAttribute("content")
        ?.trim() ?? "",
  };
}

function removePageChrome(article: HTMLElement): void {
  for (const header of article.querySelectorAll("header")) header.remove();
  for (const heading of article.querySelectorAll("h1")) heading.remove();
  for (const link of article.querySelectorAll(":scope > a")) link.remove();
  for (const aside of article.querySelectorAll("aside")) {
    if (aside.querySelector("nav")) aside.remove();
  }
}

function absolutizeUrls(container: HTMLElement, pageUrl: string): void {
  for (const anchor of container.querySelectorAll("a[href]")) {
    const resolved = resolveHttpUrl(anchor.getAttribute("href"), pageUrl);
    if (resolved) {
      anchor.setAttribute("href", resolved);
    } else {
      anchor.removeAttribute("href");
    }
  }
  for (const element of container.querySelectorAll("img[src], iframe[src]")) {
    const resolved = resolveHttpUrl(element.getAttribute("src"), pageUrl);
    if (resolved) {
      element.setAttribute("src", resolved);
    } else {
      element.remove();
    }
  }
}

function resolveHttpUrl(value: string | null, base: string): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  const resolved = resolveUrl(trimmed, base);
  if (
    !resolved ||
    (resolved.protocol !== "http:" && resolved.protocol !== "https:")
  ) {
    return null;
  }
  return resolved.href;
}

export default plugin;
