import { describe, expect, it } from "bun:test";
import type { ChatStream, SpecTokenUsage, TokenUsage } from "@tanstack/ai";
import { chat, EventType } from "@tanstack/ai";
import { z } from "zod";
import packageJson from "../../package.json";
import { capturingLogger } from "../test-fixtures";
import type { LlmConfig } from "./config";
import {
  createChatOptions,
  createLlmClient,
  handleStreamWithToolCall,
  MaxTokensError,
  resolveProvider,
} from "./llm";

const models = {
  fast: "model-name",
  balanced: "model-name",
  powerful: "model-name",
};

function llmConfig(overrides: Partial<LlmConfig> = {}): LlmConfig {
  return { provider: "openai", models, ...overrides };
}

/** 临时设置环境变量，结束后恢复原值 */
function withEnv(name: string, value: string | undefined, run: () => void) {
  const original = process.env[name];
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
  try {
    run();
  } finally {
    if (original === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = original;
    }
  }
}

describe("resolveProvider", () => {
  it("should throw error when API key is missing", () => {
    expect(() =>
      resolveProvider(
        { provider: "anthropic" },
        { env: {}, sessionId: "session-1" },
      ),
    ).toThrow("环境变量 ANTHROPIC_API_KEY 未设置");
  });

  it("should throw error for unsupported provider", () => {
    const config = {
      provider: "unsupported",
      models,
    } as unknown as LlmConfig;

    expect(() =>
      resolveProvider(config, { env: {}, sessionId: "session-1" }),
    ).toThrow("不支持的 LLM provider");
  });

  it("should resolve opencode-go with default endpoint and session headers", () => {
    const resolved = resolveProvider(
      { provider: "opencode-go" },
      { env: { OPENCODE_API_KEY: "test-key" }, sessionId: "session-1" },
    );

    expect(resolved).toEqual({
      protocol: "openai",
      apiKey: "test-key",
      baseURL: "https://opencode.ai/inference/go/openai/v1",
      defaultHeaders: {
        "User-Agent": `niles/${packageJson.version}`,
        "x-opencode-session": "session-1",
      },
    });
  });

  it("should let config.baseUrl override the provider default", () => {
    const resolved = resolveProvider(
      {
        provider: "opencode-go",
        baseUrl: "http://localhost:8080/v1",
      },
      { env: { OPENCODE_API_KEY: "test-key" }, sessionId: "session-1" },
    );

    expect(resolved.baseURL).toBe("http://localhost:8080/v1");
  });

  it("should resolve openai with a custom endpoint and no default headers", () => {
    const resolved = resolveProvider(
      { provider: "openai", baseUrl: "https://api.deepseek.com" },
      { env: { OPENAI_API_KEY: "test-key" }, sessionId: "session-1" },
    );

    expect(resolved).toEqual({
      protocol: "openai",
      apiKey: "test-key",
      baseURL: "https://api.deepseek.com",
      defaultHeaders: undefined,
    });
  });

  it("should not set baseURL or headers for providers without defaults", () => {
    const resolved = resolveProvider(
      { provider: "anthropic" },
      { env: { ANTHROPIC_API_KEY: "test-key" }, sessionId: "session-1" },
    );

    expect(resolved.protocol).toBe("anthropic");
    expect(resolved.baseURL).toBeUndefined();
    expect(resolved.defaultHeaders).toBeUndefined();
  });
});

/** 只校验关心的字段：其余 provider 字段不在此处断言 */
const requestBodySchema = z.object({
  max_output_tokens: z.number().optional(),
  max_tokens: z.number().optional(),
  maxOutputTokens: z.number().optional(),
  maxCompletionTokens: z.number().optional(),
  temperature: z.number().optional(),
  reasoning: z.object({ effort: z.string().optional() }).optional(),
  // 1.x 已把它移到 modelOptions；根级出现即为回归
  maxTokens: z.number().optional(),
});

interface CapturedRequest {
  url: string;
  headers: Headers;
  body: z.infer<typeof requestBodySchema>;
}

/**
 * 拦截全局 fetch，走完真实的 chat() → 适配器 → 请求构造链路，只取第一个请求。
 * fetch 故意抛错：测试只需要请求，不需要响应。
 */
async function captureRequest(
  config: LlmConfig,
  options: Parameters<typeof createChatOptions>[1],
): Promise<CapturedRequest> {
  const urls: string[] = [];
  const headers: Headers[] = [];
  const bodies: string[] = [];
  const originalFetch = globalThis.fetch;
  const envName =
    config.provider === "opencode-go" ? "OPENCODE_API_KEY" : "OPENAI_API_KEY";
  const originalKey = process.env[envName];

  async function captureFetch(
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> {
    urls.push(String(input));
    headers.push(new Headers(init?.headers));
    bodies.push(
      typeof init?.body === "string"
        ? init.body
        : input instanceof Request
          ? await input.clone().text()
          : "",
    );
    throw new Error("请求已被测试拦截");
  }
  // Bun 的 fetch 类型还带 preconnect 属性，替换时必须保留
  globalThis.fetch = Object.assign(captureFetch, {
    preconnect: originalFetch.preconnect,
  });
  process.env[envName] = "test-key";

  try {
    const adapter = createLlmClient(config, config.models.balanced);
    const stream = chat({
      adapter,
      messages: [
        { role: "user", content: [{ type: "text", content: "hello" }] },
      ],
      ...createChatOptions(config, options),
    });
    for await (const _chunk of stream) {
      // fetch 在第一个 chunk 之前就会抛错
    }
  } catch {
    // 预期的拦截错误
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) {
      delete process.env[envName];
    } else {
      process.env[envName] = originalKey;
    }
  }

  const url = urls[0];
  const header = headers[0];
  const body = bodies[0];
  if (url === undefined || header === undefined || body === undefined) {
    throw new Error("没有捕获到请求");
  }
  return {
    url,
    headers: header,
    body: requestBodySchema.parse(JSON.parse(body)),
  };
}

describe("createLlmClient", () => {
  it("should throw error when API key is missing", () => {
    withEnv("OPENCODE_API_KEY", undefined, () => {
      expect(() =>
        createLlmClient({ provider: "opencode-go", models }, models.fast),
      ).toThrow("环境变量 OPENCODE_API_KEY 未设置");
    });
  });

  it("should use the native OpenAI adapter for the default endpoint", async () => {
    const { url } = await captureRequest(llmConfig(), { maxTokens: 512 });

    expect(url).toBe("https://api.openai.com/v1/responses");
  });

  it("should use the compatible Responses adapter for custom endpoints", async () => {
    const { url, headers } = await captureRequest(
      { provider: "opencode-go", models },
      { maxTokens: 512 },
    );

    expect(url).toBe("https://opencode.ai/inference/go/openai/v1/responses");
    expect(headers.get("user-agent")).toBe(`niles/${packageJson.version}`);
    expect(headers.get("x-opencode-session")).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("chat request body", () => {
  it("should send reasoning, output limit and temperature in the right place", async () => {
    const { body } = await captureRequest(
      llmConfig({ provider: "opencode-go", reasoningEffort: "off" }),
      { maxTokens: 16384, temperature: 0.3, threadId: "thread-1" },
    );

    expect(body.reasoning?.effort).toBe("none");
    expect(body.max_output_tokens).toBe(16384);
    expect(body.temperature).toBe(0.3);
    expect(body.maxTokens).toBeUndefined();
  });

  it("should omit temperature when it is not passed", async () => {
    const { body } = await captureRequest(
      llmConfig({ baseUrl: "https://api.deepseek.com" }),
      { maxTokens: 512 },
    );

    expect(body.max_output_tokens).toBe(512);
    expect(body.temperature).toBeUndefined();
  });

  const passthroughCases: Array<
    [NonNullable<LlmConfig["reasoningEffort"]>, string]
  > = [
    ["off", "none"],
    ["max", "max"],
  ];

  for (const [reasoningEffort, effort] of passthroughCases) {
    it(`should pass reasoning level ${reasoningEffort} through for OpenCode Go`, async () => {
      const { body } = await captureRequest(
        llmConfig({ provider: "opencode-go", reasoningEffort }),
        { maxTokens: 512 },
      );

      expect(body.reasoning?.effort).toBe(effort);
    });
  }

  it("should not send reasoning to a custom OpenAI endpoint without a declaration", async () => {
    const { body } = await captureRequest(
      llmConfig({
        baseUrl: "https://example.com/v1",
        reasoningEffort: "high",
      }),
      { maxTokens: 512 },
    );

    expect(body.reasoning).toBeUndefined();
  });
});

describe("createChatOptions", () => {
  const params = { maxTokens: 1024 };

  it("should default threadId to a UUID and keep an explicit one", () => {
    expect(createChatOptions({ provider: "openai" }, params).threadId).toMatch(
      /^[0-9a-f-]{36}$/,
    );
    expect(
      createChatOptions(
        { provider: "openai" },
        { ...params, threadId: "run-1" },
      ).threadId,
    ).toBe("run-1");
  });

  const maxTokensCases: Array<
    [LlmConfig["provider"], string | undefined, string]
  > = [
    ["openai", undefined, "max_output_tokens"],
    ["openai", "https://api.deepseek.com", "max_output_tokens"],
    ["opencode-go", undefined, "max_output_tokens"],
    ["anthropic", undefined, "max_tokens"],
    ["gemini", undefined, "maxOutputTokens"],
    ["grok", undefined, "max_output_tokens"],
    ["openrouter", undefined, "maxCompletionTokens"],
  ];

  for (const [provider, baseUrl, key] of maxTokensCases) {
    it(`should map maxTokens to ${key} for ${provider}${baseUrl ? " with a custom endpoint" : ""}`, () => {
      const options = createChatOptions(
        { provider, ...(baseUrl ? { baseUrl } : {}) },
        params,
      );
      expect(options.modelOptions).toEqual({ [key]: 1024 });
    });
  }

  it("should omit temperature unless it is passed", () => {
    expect(
      createChatOptions({ provider: "openai" }, params).modelOptions,
    ).toEqual({ max_output_tokens: 1024 });
    expect(
      createChatOptions({ provider: "openai" }, { ...params, temperature: 0.3 })
        .modelOptions,
    ).toEqual({ max_output_tokens: 1024, temperature: 0.3 });
  });

  it("should inject reasoning for native OpenAI when configured", () => {
    expect(
      createChatOptions({ provider: "openai", reasoningEffort: "off" }, params)
        .reasoning,
    ).toBe("off");
  });

  it("should omit reasoning when reasoningEffort is not configured", () => {
    expect(
      createChatOptions({ provider: "openai" }, params).reasoning,
    ).toBeUndefined();
  });

  it("should ignore reasoningEffort for non-openai protocols", () => {
    expect(
      createChatOptions(
        { provider: "anthropic", reasoningEffort: "high" },
        params,
      ).reasoning,
    ).toBeUndefined();
    expect(
      createChatOptions({ provider: "gemini", reasoningEffort: "high" }, params)
        .reasoning,
    ).toBeUndefined();
  });

  it("should never put maxTokens at the root", () => {
    const options = createChatOptions({ provider: "openai" }, params);
    expect("maxTokens" in options).toBe(false);
  });
});

type ChatChunk = ChatStream extends AsyncIterable<infer T> ? T : never;

async function* streamOf(chunks: ChatChunk[]): AsyncIterable<ChatChunk> {
  for (const chunk of chunks) yield chunk;
}

function runError(message: string, code?: string): ChatChunk {
  return {
    type: EventType.RUN_ERROR,
    message,
    ...(code ? { code } : {}),
  };
}

const RESULT_TOOL_NAME = "write_result";

function toolStart(toolCallName: string, toolCallId: string): ChatChunk {
  return {
    type: EventType.TOOL_CALL_START,
    toolCallName,
    toolCallId,
  };
}

function toolResult(
  toolCallId: string,
  content: string,
  state?: "output-error",
): ChatChunk {
  return {
    type: EventType.TOOL_CALL_RESULT,
    messageId: "message-1",
    toolCallId,
    content,
    role: "tool",
    ...(state ? { metadata: { tanstack: { state } } } : {}),
  };
}

function successfulResult(toolCallId = "result-call"): [ChatChunk, ChatChunk] {
  return [
    toolStart(RESULT_TOOL_NAME, toolCallId),
    toolResult(toolCallId, JSON.stringify({ success: true })),
  ];
}

function runFinished(
  usage: Array<SpecTokenUsage> | TokenUsage,
  finishReason?: "stop" | "length",
): ChatChunk {
  return {
    type: EventType.RUN_FINISHED,
    threadId: "thread-1",
    runId: "run-1",
    usage,
    ...(finishReason ? { finishReason } : {}),
  };
}

describe("handleStreamWithToolCall", () => {
  it("should return the tool result on a successful tool call", async () => {
    const { result } = await handleStreamWithToolCall({
      stream: streamOf(successfulResult()),
      getResult: () => ({ level: 2 }),
      resultToolName: RESULT_TOOL_NAME,
    });

    expect(result).toEqual({ level: 2 });
  });

  it("should ignore intermediate tool results until the result tool succeeds", async () => {
    const { logger, lines } = capturingLogger();
    let getResultCalls = 0;
    const { result } = await handleStreamWithToolCall({
      stream: streamOf([
        toolStart("read_url", "read-call"),
        toolResult(
          "read-call",
          JSON.stringify({
            content: "<webpage_content>text</webpage_content>",
          }),
        ),
        toolStart("read_url", "read-call-2"),
        toolResult(
          "read-call-2",
          JSON.stringify({ error: "读取失败" }),
          "output-error",
        ),
        ...successfulResult(),
      ]),
      getResult: () => {
        getResultCalls += 1;
        return "summarized";
      },
      resultToolName: RESULT_TOOL_NAME,
      logger,
    });

    expect(result).toBe("summarized");
    expect(getResultCalls).toBe(1);
    expect(lines.some((line) => line.includes("工具调用失败"))).toBe(false);
  });

  it("should wait for the model to retry after a failed result tool call", async () => {
    const { result } = await handleStreamWithToolCall({
      stream: streamOf([
        toolStart(RESULT_TOOL_NAME, "result-1"),
        toolResult(
          "result-1",
          JSON.stringify({ error: "invalid level" }),
          "output-error",
        ),
        ...successfulResult("result-2"),
      ]),
      getResult: () => "retried",
      resultToolName: RESULT_TOOL_NAME,
    });

    expect(result).toBe("retried");
  });

  it("should throw when every result tool call fails", async () => {
    await expect(
      handleStreamWithToolCall({
        stream: streamOf([
          toolStart(RESULT_TOOL_NAME, "result-1"),
          toolResult(
            "result-1",
            JSON.stringify({ error: "invalid level" }),
            "output-error",
          ),
        ]),
        getResult: () => null,
        resultToolName: RESULT_TOOL_NAME,
      }),
    ).rejects.toThrow("AI 未成功调用工具");
  });

  it("should sum usage arrays", async () => {
    const { tokenStats } = await handleStreamWithToolCall({
      stream: streamOf([
        runFinished([
          { inputTokens: 10, outputTokens: 3, totalTokens: 13 },
          { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
        ]),
        ...successfulResult(),
      ]),
      getResult: () => null,
      resultToolName: RESULT_TOOL_NAME,
    });

    expect(tokenStats).toEqual({
      promptTokens: 15,
      completionTokens: 5,
      totalTokens: 20,
    });
  });

  it("should accept a single usage object", async () => {
    const { tokenStats } = await handleStreamWithToolCall({
      stream: streamOf([
        runFinished({
          promptTokens: 8,
          completionTokens: 4,
          totalTokens: 12,
        }),
        ...successfulResult(),
      ]),
      getResult: () => null,
      resultToolName: RESULT_TOOL_NAME,
    });

    expect(tokenStats).toEqual({
      promptTokens: 8,
      completionTokens: 4,
      totalTokens: 12,
    });
  });

  it("should accumulate usage across multiple model turns", async () => {
    const { tokenStats } = await handleStreamWithToolCall({
      stream: streamOf([
        runFinished([
          { inputTokens: 10, outputTokens: 3, totalTokens: 13 },
          { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
        ]),
        toolStart("read_url", "read-call"),
        toolResult("read-call", JSON.stringify({ content: "text" })),
        runFinished({
          promptTokens: 8,
          completionTokens: 4,
          totalTokens: 12,
        }),
        ...successfulResult(),
      ]),
      getResult: () => null,
      resultToolName: RESULT_TOOL_NAME,
    });

    expect(tokenStats).toEqual({
      promptTokens: 23,
      completionTokens: 9,
      totalTokens: 32,
    });
  });

  it("should treat the max_tokens code as truncation", async () => {
    await expect(
      handleStreamWithToolCall({
        stream: streamOf([runError("max output reached", "max_tokens")]),
        getResult: () => null,
        resultToolName: RESULT_TOOL_NAME,
      }),
    ).rejects.toThrow(MaxTokensError);
  });

  it("should treat a length finish reason as truncation", async () => {
    await expect(
      handleStreamWithToolCall({
        stream: streamOf([
          runFinished(
            { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
            "length",
          ),
        ]),
        getResult: () => null,
        resultToolName: RESULT_TOOL_NAME,
      }),
    ).rejects.toThrow(MaxTokensError);
  });

  it("should treat a truncated tool call as truncation", async () => {
    await expect(
      handleStreamWithToolCall({
        stream: streamOf([
          toolStart(RESULT_TOOL_NAME, "result-1"),
          toolResult(
            "result-1",
            JSON.stringify({ error: "truncated" }),
            "output-error",
          ),
          runFinished(
            { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
            "length",
          ),
        ]),
        getResult: () => null,
        resultToolName: RESULT_TOOL_NAME,
      }),
    ).rejects.toThrow(MaxTokensError);
  });

  it("should ignore a tool result that is not an object", async () => {
    const { result } = await handleStreamWithToolCall({
      stream: streamOf([
        toolStart(RESULT_TOOL_NAME, "result-1"),
        toolResult("result-1", "null"),
        ...successfulResult("result-2"),
      ]),
      getResult: () => "retried",
      resultToolName: RESULT_TOOL_NAME,
    });

    expect(result).toBe("retried");
  });

  it("should not treat unrelated errors as truncation", async () => {
    await expect(
      handleStreamWithToolCall({
        stream: streamOf([runError("rate limited", "rate_limit")]),
        getResult: () => null,
        resultToolName: RESULT_TOOL_NAME,
      }),
    ).rejects.toThrow("AI 未成功调用工具");
  });
});
