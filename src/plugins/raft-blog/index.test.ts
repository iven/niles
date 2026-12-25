import { beforeEach, describe, expect, it, mock } from "bun:test";
import { LEVEL } from "../../lib/level";
import {
  capturingLogger,
  createTestContext,
  createTestItem,
} from "../../test-fixtures";

const requests: string[] = [];
const responses = new Map<string, () => string>();

/** 每个用例自己登记响应；未登记的 URL 直接抛错，避免 mock 失效时静默通过 */
mock.module("../../lib/http", () => ({
  http: {
    get(url: string) {
      requests.push(url);
      const respond = responses.get(url);
      if (!respond) throw new Error(`测试未登记的请求: ${url}`);
      return {
        text: async () => {
          await Promise.resolve();
          return respond();
        },
      };
    },
  },
}));

const { default: plugin } = await import("./index");

const FEED_URL = "https://raft.build/resources/blog/feed.xml";
const SIDEBAR_URL = "https://raft.build/zh-cn/resources/blog/with-sidebar/";
const PLAIN_URL = "https://raft.build/zh-cn/resources/blog/without-sidebar/";
const SIDEBAR_RSS_LINK = "https://raft.build/resources/blog/with-sidebar/";
const PLAIN_RSS_LINK = "https://raft.build/resources/blog/without-sidebar/";
const PUB_DATE = "Mon, 09 Nov 2026 00:00:00 +0800";

function rssFeed(
  items: Array<{ title: string; link: string; description: string }>,
): string {
  const xmlItems = items
    .map(
      (item) =>
        `<item><title>${item.title}</title><link>${item.link}</link><guid isPermaLink="true">${item.link}</guid><pubDate>${PUB_DATE}</pubDate><description>${item.description}</description></item>`,
    )
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>Raft Blog</title><link>https://raft.build/resources/blog/</link><description>Raft Blog</description>${xmlItems}</channel></rss>`;
}

function htmlPage(body: string, metaDescription?: string): string {
  const meta = metaDescription
    ? `<meta name="description" content="${metaDescription}">`
    : "";
  return `<!doctype html><html><head>${meta}</head><body>${body}</body></html>`;
}

const SIDEBAR_ARTICLE = htmlPage(
  `<article class="sidebar-template">
    <header class="_header_1">
      <a href="/zh-cn/resources/blog/" class="_back_1">← 全部文章</a>
      <h1 class="_title_1">侧栏文章标题</h1>
      <div class="_meta_1">作者信息</div>
    </header>
    <section class="_section_1">
      <div class="_layout_1">
        <div class="_body_1">
          <p>侧栏正文第一段 <a href="/ref/doc">站内相对链接</a></p>
          <p><a href="mailto:someone@example.com">邮件链接</a></p>
          <figure><img src="/images/a.png" alt="示例图"></figure>
          <p><a href="javascript:alert(1)">脚本链接</a></p>
          <p><img src="data:image/png;base64,AAAA" alt="内联图"></p>
          <iframe src="/resources/blog/demo/embed"></iframe>
          <iframe src="javascript:alert(2)"></iframe>
        </div>
        <aside class="_sidebar_1">
          <nav aria-label="博客目录"><ol><li><a href="#s1">目录项</a></li></ol></nav>
          <p>分享按钮</p>
        </aside>
      </div>
    </section>
  </article>`,
  "侧栏文章摘要",
);

const PLAIN_ARTICLE = htmlPage(
  `<article class="blog-article-main">
    <a href="/zh-cn/resources/blog/" class="back-link">← 全部文章</a>
    <div class="card">
      <header class="card-header">
        <h1 class="card-title">无侧栏文章标题</h1>
        <div class="card-meta">作者与日期</div>
      </header>
      <div class="card-content">
        <p>无侧栏正文第一段</p>
        <aside class="editor-note"><p>编者按内容</p></aside>
        <p><a href="https://example.com/path">外部绝对链接</a></p>
      </div>
      <footer class="card-footer"><p>编辑 Wendy</p></footer>
    </div>
  </article>`,
  "无侧栏文章摘要",
);

function rssItem(link: string, title: string, summary: string) {
  return createTestItem({
    title,
    link,
    pubDate: PUB_DATE,
    description: summary,
    guid: link,
    extra: { meta: summary },
    level: null,
    reason: "未分级",
  });
}

beforeEach(() => {
  responses.clear();
  requests.length = 0;
});

describe("raft-blog collect", () => {
  it("从英文 RSS 生成条目并改写为中文文章页链接", async () => {
    responses.set(FEED_URL, () =>
      rssFeed([
        {
          title: "Sidebar article",
          link: SIDEBAR_RSS_LINK,
          description: "English summary A",
        },
        {
          title: "Plain article",
          link: PLAIN_RSS_LINK,
          description: "English summary B",
        },
      ]),
    );

    const result = await plugin.collect({}, createTestContext());

    expect(requests).toEqual([FEED_URL]);
    expect(result.title).toBeUndefined();
    expect(result.items).toEqual([
      {
        title: "Sidebar article",
        link: SIDEBAR_URL,
        pubDate: PUB_DATE,
        description: "English summary A",
        guid: SIDEBAR_URL,
        extra: { meta: "English summary A" },
        level: null,
        reason: "未分级",
      },
      {
        title: "Plain article",
        link: PLAIN_URL,
        pubDate: PUB_DATE,
        description: "English summary B",
        guid: PLAIN_URL,
        extra: { meta: "English summary B" },
        level: null,
        reason: "未分级",
      },
    ]);
  });

  it("跳过不符合站内文章链接的条目并告警", async () => {
    const { logger, lines } = capturingLogger();
    responses.set(FEED_URL, () =>
      rssFeed([
        {
          title: "Valid",
          link: SIDEBAR_RSS_LINK,
          description: "Valid summary",
        },
        {
          title: "External",
          link: "https://www.scopedb.io/blog/raft-agent-observability/",
          description: "External summary",
        },
        {
          title: "Other path",
          link: "https://raft.build/resources/blog/nested/slug/",
          description: "Other summary",
        },
        {
          title: "No trailing slash",
          link: "https://raft.build/resources/blog/missing-slash",
          description: "No slash summary",
        },
        {
          title: "Non-http scheme",
          link: "ftp://raft.build/resources/blog/ftp-slug/",
          description: "FTP summary",
        },
      ]),
    );

    const result = await plugin.collect({}, createTestContext({ logger }));

    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.link).toBe(SIDEBAR_URL);
    const warnings = lines.filter((line) =>
      line.includes("跳过不符合站内文章链接的条目"),
    );
    expect(warnings).toHaveLength(4);
    expect(warnings.some((line) => line.includes("scopedb"))).toBe(true);
    expect(warnings.some((line) => line.includes("ftp-slug"))).toBe(true);
  });

  it("dry-run 时截断为 3 条", async () => {
    responses.set(FEED_URL, () =>
      rssFeed(
        ["one", "two", "three", "four"].map((slug) => ({
          title: slug,
          link: `https://raft.build/resources/blog/${slug}/`,
          description: `${slug} summary`,
        })),
      ),
    );

    const result = await plugin.collect(
      {},
      createTestContext({ isDryRun: true }),
    );

    expect(result.items.map((item) => item.title)).toEqual([
      "one",
      "two",
      "three",
    ]);
    expect(requests).toEqual([FEED_URL]);
  });
});

describe("raft-blog processItems", () => {
  it("抓取两套模板的文章页，覆盖中文标题、正文和 meta", async () => {
    responses.set(SIDEBAR_URL, () => SIDEBAR_ARTICLE);
    responses.set(PLAIN_URL, () => PLAIN_ARTICLE);
    const sidebarItem = rssItem(
      SIDEBAR_URL,
      "Sidebar article",
      "English summary A",
    );
    const plainItem = rssItem(PLAIN_URL, "Plain article", "English summary B");

    const results = await plugin.processItems(
      [sidebarItem, plainItem],
      {},
      createTestContext(),
    );

    expect(requests).toEqual([SIDEBAR_URL, PLAIN_URL]);

    const [sidebar, plain] = results;
    expect(sidebar?.title).toBe("侧栏文章标题");
    expect(sidebar?.description).toContain("侧栏正文第一段");
    expect(sidebar?.description).toContain('href="https://raft.build/ref/doc"');
    expect(sidebar?.description).toContain("<a>邮件链接</a>");
    expect(sidebar?.description).not.toContain("mailto:");
    expect(sidebar?.description).toContain(
      'src="https://raft.build/images/a.png"',
    );
    expect(sidebar?.description).toContain(
      'src="https://raft.build/resources/blog/demo/embed"',
    );
    expect(sidebar?.description.match(/<iframe/g)).toHaveLength(1);
    expect(sidebar?.description).not.toContain("javascript:");
    expect(sidebar?.description).not.toContain("data:image");
    expect(sidebar?.description).not.toContain("<header");
    expect(sidebar?.description).not.toContain("<h1");
    expect(sidebar?.description).not.toContain("全部文章");
    expect(sidebar?.description).not.toContain("作者信息");
    expect(sidebar?.description).not.toContain("目录项");
    expect(sidebar?.description).not.toContain("分享按钮");
    expect(sidebar?.extra.meta).toBe("侧栏文章摘要");
    expect(sidebar?.pubDate).toBe(PUB_DATE);
    expect(sidebar?.link).toBe(SIDEBAR_URL);
    expect(sidebar?.guid).toBe(SIDEBAR_URL);

    expect(plain?.title).toBe("无侧栏文章标题");
    expect(plain?.description).toContain("无侧栏正文第一段");
    expect(plain?.description).toContain("编者按内容");
    expect(plain?.description).toContain("<footer");
    expect(plain?.description).toContain("编辑 Wendy");
    expect(plain?.description).toContain('href="https://example.com/path"');
    expect(plain?.description).not.toContain("<header");
    expect(plain?.description).not.toContain("<h1");
    expect(plain?.description).not.toContain("全部文章");
    expect(plain?.description).not.toContain("作者与日期");
    expect(plain?.extra.meta).toBe("无侧栏文章摘要");
    expect(plain?.pubDate).toBe(PUB_DATE);
  });

  it("页面缺少 meta description 时保留 RSS 摘要到 extra.meta", async () => {
    const articleOnly = PLAIN_ARTICLE.replace(/<meta [^>]+>/, "");
    responses.set(PLAIN_URL, () => articleOnly);
    const item = rssItem(PLAIN_URL, "Plain article", "English summary B");

    const [result] = await plugin.processItems([item], {}, createTestContext());

    expect(result?.title).toBe("无侧栏文章标题");
    expect(result?.description).toContain("无侧栏正文第一段");
    expect(result?.extra.meta).toBe("English summary B");
  });

  it("LEVEL.EXCLUDED 条目不请求、原样返回", async () => {
    responses.set(PLAIN_URL, () => PLAIN_ARTICLE);
    const excluded = {
      ...rssItem(SIDEBAR_URL, "Sidebar article", "English summary A"),
      level: LEVEL.EXCLUDED,
    };
    const normal = rssItem(PLAIN_URL, "Plain article", "English summary B");

    const results = await plugin.processItems(
      [excluded, normal],
      {},
      createTestContext(),
    );

    expect(requests).toEqual([PLAIN_URL]);
    expect(results).toHaveLength(2);
    expect(results[0]).toBe(excluded);
    expect(results[1]?.title).toBe("无侧栏文章标题");
  });

  it("请求失败或页面结构不符时保留英文 RSS 内容并告警", async () => {
    const FAIL_URL = "https://raft.build/zh-cn/resources/blog/fail/";
    const NO_ARTICLE_URL =
      "https://raft.build/zh-cn/resources/blog/no-article/";
    const EMPTY_BODY_URL =
      "https://raft.build/zh-cn/resources/blog/empty-body/";
    const NO_H1_URL = "https://raft.build/zh-cn/resources/blog/no-h1/";

    responses.set(FAIL_URL, () => {
      throw new Error("boom");
    });
    responses.set(NO_ARTICLE_URL, () =>
      htmlPage("<main><h1>页面标题</h1><p>正文</p></main>"),
    );
    responses.set(EMPTY_BODY_URL, () =>
      htmlPage(
        '<article><header class="_header_1"><h1>空正文标题</h1><p>标签</p></header></article>',
      ),
    );
    responses.set(NO_H1_URL, () =>
      htmlPage("<article><div><p>只有正文没有标题</p></div></article>"),
    );

    const items = [
      rssItem(FAIL_URL, "Fail title", "Fail summary"),
      rssItem(NO_ARTICLE_URL, "No article title", "No article summary"),
      rssItem(EMPTY_BODY_URL, "Empty title", "Empty summary"),
      rssItem(NO_H1_URL, "No h1 title", "No h1 summary"),
    ];
    const { logger, lines } = capturingLogger();

    const results = await plugin.processItems(
      items,
      {},
      createTestContext({ logger }),
    );

    expect(requests).toEqual([
      FAIL_URL,
      NO_ARTICLE_URL,
      EMPTY_BODY_URL,
      NO_H1_URL,
    ]);
    for (const [index, item] of items.entries()) {
      expect(results[index]).toBe(item);
    }
    expect(
      lines.some((line) => line.includes(`抓取内容 ${FAIL_URL} 失败`)),
    ).toBe(true);
    for (const url of [NO_ARTICLE_URL, EMPTY_BODY_URL, NO_H1_URL]) {
      expect(
        lines.some((line) =>
          line.includes(`抓取内容 ${url} 结构不符，保留 RSS 内容`),
        ),
      ).toBe(true);
    }
  });
});
