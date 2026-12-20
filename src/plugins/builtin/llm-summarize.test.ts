import { beforeEach, describe, expect, it, mock } from "bun:test";
import type { AnyTool, ChatStream } from "@tanstack/ai";
import * as actualAi from "@tanstack/ai";
import * as actualJinaReader from "../../lib/jina-reader";
import { createLlmClient, type TextAdapter } from "../../lib/llm";
import type { PluginContext } from "../../plugin";
import {
  capturingLogger,
  createTestContext,
  createTestItem,
} from "../../test-fixtures";
import type { FeedItem } from "../../types";

type ChatChunk = ChatStream extends AsyncIterable<infer T> ? T : never;
type ChatCall = Parameters<typeof actualAi.chat>[0];

const chatCalls: ChatCall[] = [];
const readUrlMock = mock(async (_url: string): Promise<string> => "网页正文");

function createTestAdapter(): TextAdapter {
  const original = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "test-key";
  try {
    return createLlmClient(
      {
        provider: "openai",
        models: {
          fast: "test-model",
          balanced: "test-model",
          powerful: "test-model",
        },
      },
      "test-model",
    );
  } finally {
    if (original === undefined) {
      delete process.env.OPENAI_API_KEY;
    } else {
      process.env.OPENAI_API_KEY = original;
    }
  }
}

const testAdapter = createTestAdapter();

function testContext(overrides: Partial<PluginContext> = {}): PluginContext {
  return createTestContext({ llm: () => testAdapter, ...overrides });
}

async function* successStream(options: ChatCall): AsyncIterable<ChatChunk> {
  const writeSummary = options.tools?.find(
    (tool) => tool.name === "write_summary",
  );
  if (writeSummary && "execute" in writeSummary && writeSummary.execute) {
    await writeSummary.execute({
      guid: "test-guid",
      title: "总结标题",
      description: "<p>总结</p>",
      rejected: false,
    });
  }
  yield {
    type: actualAi.EventType.TOOL_CALL_START,
    toolCallId: "write-1",
    toolCallName: "write_summary",
  };
  yield {
    type: actualAi.EventType.TOOL_CALL_RESULT,
    messageId: "message-1",
    toolCallId: "write-1",
    content: JSON.stringify({ success: true }),
    role: "tool",
  };
}

const chatMock = mock((options: ChatCall): ChatStream => {
  chatCalls.push(options);
  return successStream(options);
});

mock.module("@tanstack/ai", () => ({
  ...actualAi,
  chat: chatMock,
}));
mock.module("../../lib/jina-reader", () => ({
  ...actualJinaReader,
  readUrl: readUrlMock,
}));

const { default: plugin } = await import("./llm-summarize");

function getTool(call: ChatCall, name: string): AnyTool {
  const tool = call.tools?.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`未找到工具 ${name}`);
  return tool as AnyTool;
}

function systemPromptOf(call: ChatCall): string {
  const prompt = call.systemPrompts?.[0];
  if (typeof prompt !== "string") {
    throw new Error("测试期望字符串系统提示词");
  }
  return prompt;
}

function parseOutputSchema(tool: AnyTool, value: object): boolean {
  const schema = tool.outputSchema;
  if (
    !schema ||
    !("safeParse" in schema) ||
    typeof schema.safeParse !== "function"
  ) {
    throw new Error("测试期望 Zod outputSchema");
  }
  const result = schema.safeParse(value);
  return Boolean(result.success);
}

async function runSummarize(
  items: FeedItem[],
  context: PluginContext = testContext(),
): Promise<FeedItem[]> {
  return plugin.processItems(items, {}, context);
}

beforeEach(() => {
  chatCalls.length = 0;
  chatMock.mockClear();
  readUrlMock.mockReset();
  readUrlMock.mockImplementation(async () => "网页正文");
});

describe("llm-summarize read_url", () => {
  const contentCases = [
    { label: "empty", extra: { content: "" }, providesReadUrl: false },
    { label: "present", extra: { content: "正文" }, providesReadUrl: true },
    { label: "missing", extra: {}, providesReadUrl: true },
  ];

  for (const testCase of contentCases) {
    it(`should configure tools and prompt for extra.content ${testCase.label}`, async () => {
      const item = createTestItem({
        guid: `guid-${testCase.label}`,
        link: "https://example.com/item",
        extra: testCase.extra,
      });

      const result = await runSummarize([item]);

      expect(result[0]?.title).toBe("总结标题");
      expect(chatCalls).toHaveLength(1);
      const call = chatCalls[0];
      if (!call) throw new Error("没有捕获到 chat 调用");
      const names = call.tools?.map((tool) => tool.name) ?? [];
      expect(names).toEqual(
        testCase.providesReadUrl
          ? ["write_summary", "read_url"]
          : ["write_summary"],
      );
      expect(typeof call.agentLoopStrategy).toBe("function");

      const prompt = systemPromptOf(call);
      if (testCase.providesReadUrl) {
        expect(prompt).toContain("## 读取网页");
        expect(prompt).toContain("单条最多调用 2 次");
        expect(prompt).toContain("## 输出");
      } else {
        expect(prompt).not.toContain("read_url");
        expect(prompt).not.toContain("## 读取网页");
        expect(prompt).toContain("## 输出");
      }
    });
  }

  it("should validate both tools' actual return values with their output schemas", async () => {
    await runSummarize([
      createTestItem({
        link: "https://example.com/item",
        extra: { content: "正文" },
      }),
    ]);
    const call = chatCalls[0];
    if (!call) throw new Error("没有捕获到 chat 调用");
    const writeTool = getTool(call, "write_summary");
    const readTool = getTool(call, "read_url");

    const writeOutput = await writeTool.execute?.({
      guid: "test-guid",
      title: "总结标题",
      description: "<p>总结</p>",
      rejected: false,
    });
    expect(parseOutputSchema(writeTool, writeOutput ?? {})).toBe(true);

    const readOutput = await readTool.execute?.({
      url: "https://example.com/changelog",
    });
    expect(parseOutputSchema(readTool, readOutput ?? {})).toBe(true);
  });

  it("should return wrapped content and log only the safe target label", async () => {
    const { logger, lines } = capturingLogger();
    readUrlMock.mockResolvedValueOnce("网页正文");
    await runSummarize(
      [
        createTestItem({
          link: "https://example.com/item",
          extra: { content: "正文" },
        }),
      ],
      testContext({ logger }),
    );

    const call = chatCalls[0];
    if (!call) throw new Error("没有捕获到 chat 调用");
    const readTool = getTool(call, "read_url");

    const output = await readTool.execute?.({
      url: "https://example.com/changelog?token=secret",
    });

    expect(output).toEqual({
      content: "<webpage_content>\n网页正文\n</webpage_content>",
    });
    expect(readUrlMock).toHaveBeenCalledWith(
      "https://example.com/changelog?token=secret",
    );
    const logs = lines.join("\n");
    expect(logs).toContain("example.com/changelog");
    expect(logs).not.toContain("token=secret");
  });

  it("should resolve relative URLs against the item link", async () => {
    await runSummarize([
      createTestItem({
        link: "https://example.com/releases/v1",
        extra: { content: "正文" },
      }),
    ]);
    const call = chatCalls[0];
    if (!call) throw new Error("没有捕获到 chat 调用");

    const output = await getTool(call, "read_url").execute?.({
      url: "/changelog",
    });

    expect(output).toHaveProperty("content");
    expect(readUrlMock).toHaveBeenCalledWith("https://example.com/changelog");
  });

  const invalidUrls = ["/relative", "http://[invalid"];

  for (const invalidUrl of invalidUrls) {
    it(`should reject ${invalidUrl} without calling readUrl`, async () => {
      await runSummarize([
        createTestItem({
          link: "",
          extra: { content: "正文" },
        }),
      ]);
      const call = chatCalls[0];
      if (!call) throw new Error("没有捕获到 chat 调用");
      const readTool = getTool(call, "read_url");

      expect(await readTool.execute?.({ url: invalidUrl })).toEqual({
        error: "无效的 URL",
      });
      expect(readUrlMock).not.toHaveBeenCalled();
    });
  }

  it("should convert readUrl failures into a sanitized error result", async () => {
    const { logger, lines } = capturingLogger();
    readUrlMock.mockRejectedValueOnce(
      new Error("读取网页失败（example.com/fail）：HTTP 429"),
    );
    await runSummarize(
      [
        createTestItem({
          link: "https://example.com/item",
          extra: { content: "正文" },
        }),
      ],
      testContext({ logger }),
    );
    const call = chatCalls[0];
    if (!call) throw new Error("没有捕获到 chat 调用");

    const output = await getTool(call, "read_url").execute?.({
      url: "https://example.com/fail?token=secret",
    });

    expect(output).toEqual({
      error: "读取网页失败（example.com/fail）：HTTP 429",
    });
    const logs = lines.join("\n");
    expect(logs.match(/example\.com\/fail/g)).toHaveLength(1);
    expect(logs).toContain(
      "read_url 失败：读取网页失败（example.com/fail）：HTTP 429",
    );
    expect(logs).not.toContain("token=secret");
  });

  it("should allow two calls including failures, then reject the third", async () => {
    readUrlMock
      .mockResolvedValueOnce("第一页")
      .mockRejectedValueOnce(
        new Error("读取网页失败（example.com/fail）：HTTP 429"),
      );
    await runSummarize([
      createTestItem({
        link: "https://example.com/item",
        extra: { content: "正文" },
      }),
    ]);
    const call = chatCalls[0];
    if (!call) throw new Error("没有捕获到 chat 调用");
    const readTool = getTool(call, "read_url");

    expect(await readTool.execute?.({ url: "https://example.com/1" })).toEqual({
      content: "<webpage_content>\n第一页\n</webpage_content>",
    });
    expect(
      await readTool.execute?.({ url: "https://example.com/fail" }),
    ).toEqual({
      error: "读取网页失败（example.com/fail）：HTTP 429",
    });
    expect(await readTool.execute?.({ url: "https://example.com/3" })).toEqual({
      error: "已达 read_url 调用上限",
    });
    expect(readUrlMock).toHaveBeenCalledTimes(2);
  });

  it("should enforce the limit synchronously for parallel calls", async () => {
    let resolveFirst: (value: string) => void = () => {};
    let resolveSecond: (value: string) => void = () => {};
    readUrlMock
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            resolveSecond = resolve;
          }),
      );
    await runSummarize([
      createTestItem({
        link: "https://example.com/item",
        extra: { content: "正文" },
      }),
    ]);
    const call = chatCalls[0];
    if (!call) throw new Error("没有捕获到 chat 调用");
    const readTool = getTool(call, "read_url");

    const first = readTool.execute?.({ url: "https://example.com/1" });
    const second = readTool.execute?.({ url: "https://example.com/2" });
    const third = await readTool.execute?.({ url: "https://example.com/3" });

    expect(third).toEqual({ error: "已达 read_url 调用上限" });
    expect(readUrlMock).toHaveBeenCalledTimes(2);

    resolveFirst("一");
    resolveSecond("二");
    expect(await first).toEqual({
      content: "<webpage_content>\n一\n</webpage_content>",
    });
    expect(await second).toEqual({
      content: "<webpage_content>\n二\n</webpage_content>",
    });
  });

  it("should keep read_url call counts independent across concurrent items", async () => {
    await runSummarize([
      createTestItem({
        guid: "item-a",
        link: "https://example.com/a",
        extra: { content: "正文" },
      }),
      createTestItem({
        guid: "item-b",
        link: "https://example.com/b",
        extra: { content: "正文" },
      }),
    ]);
    expect(chatCalls).toHaveLength(2);

    const [callA, callB] = chatCalls;
    if (!callA || !callB) throw new Error("没有捕获到 chat 调用");
    const toolA = getTool(callA, "read_url");
    const toolB = getTool(callB, "read_url");

    await toolA.execute?.({ url: "https://example.com/a/1" });
    await toolA.execute?.({ url: "https://example.com/a/2" });
    expect(await toolA.execute?.({ url: "https://example.com/a/3" })).toEqual({
      error: "已达 read_url 调用上限",
    });

    const resultB = await toolB.execute?.({
      url: "https://example.com/b/1",
    });
    expect(resultB).toHaveProperty("content");
    expect(readUrlMock).toHaveBeenCalledTimes(3);
  });
});
