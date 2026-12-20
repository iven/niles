/**
 * LLM client 初始化和流式响应处理
 */

import type {
  ChatStream,
  chat,
  ModelReasoning,
  ReasoningLevel,
} from "@tanstack/ai";
import { clampReasoningLevel, fromSpecTokenUsage } from "@tanstack/ai";
import type { AnthropicChatModel } from "@tanstack/ai-anthropic";
import { createAnthropicChat } from "@tanstack/ai-anthropic";
import type { GeminiTextModel } from "@tanstack/ai-gemini";
import { createGeminiChat } from "@tanstack/ai-gemini";
import type { GrokChatModel } from "@tanstack/ai-grok";
import { createGrokText } from "@tanstack/ai-grok";
import type { OpenAIChatModel } from "@tanstack/ai-openai";
import { createOpenaiChat } from "@tanstack/ai-openai";
import { openaiCompatibleText } from "@tanstack/ai-openai/compatible";
import { createOpenRouterText } from "@tanstack/ai-openrouter";
import type { ConsolaInstance } from "consola";
import packageJson from "../../package.json";
import type { LlmConfig } from "./config";
import { logger as rootLogger } from "./logger";

// @tanstack/ai-openrouter 没有导出 OpenRouterTextModels 类型，从函数参数提取
type OpenRouterModel = Parameters<typeof createOpenRouterText>[0];

export type TextAdapter = ReturnType<
  | typeof createAnthropicChat
  | typeof createOpenaiChat
  | typeof createCompatibleAdapter
  | typeof createGeminiChat
  | typeof createOpenRouterText
  | typeof createGrokText
>;

/** 适配器客户端支持 defaultHeaders 的协议；其余协议不能声明请求头 */
const HEADER_CAPABLE_PROTOCOLS = ["anthropic", "openai", "grok"] as const;
type HeaderCapableProtocol = (typeof HEADER_CAPABLE_PROTOCOLS)[number];
type Protocol = HeaderCapableProtocol | "gemini" | "openrouter";

/** 兼容适配器接受的 reasoning 声明（false 表示模型不支持思考） */
type CompatibleReasoning = Exclude<ModelReasoning, false>;

/**
 * DeepSeek 的 Responses API 只接受 none/low/high/max（官方 Thinking Mode 文档），
 * 其余档位收敛到最近的官方值
 */
const DEEPSEEK_REASONING = {
  levels: {
    off: "none",
    minimal: "low",
    low: "low",
    medium: "high",
    high: "high",
    xhigh: "high",
    max: "max",
  },
  budget: false,
} as const satisfies CompatibleReasoning;

/** 没有公开取值文档的兼容网关：按同名档位透传，off 用 none 关闭思考 */
const PASSTHROUGH_REASONING = {
  levels: {
    off: "none",
    minimal: "minimal",
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: "xhigh",
    max: "max",
  },
  budget: false,
} as const satisfies CompatibleReasoning;

interface ProviderDefinitionBase {
  /** 提供 API key 的环境变量名 */
  apiKeyEnv: string;
  /** provider 的默认端点，config.baseUrl 优先 */
  defaultBaseUrl?: string;
  /**
   * OpenAI 兼容端点接受的 reasoning 声明；未声明则不向适配器传 reasoning 选项。
   * 原生 OpenAI 端点不需要它，适配器按模型元数据决定。
   */
  compatibleReasoning?: CompatibleReasoning;
}

interface HeaderCapableProviderDefinition extends ProviderDefinitionBase {
  protocol: HeaderCapableProtocol;
  /** 原样附加到每次请求的静态请求头 */
  staticHeaders?: Record<string, string>;
  /** 需要每会话唯一值的请求头名，值由调用方传入的 sessionId 填充 */
  sessionHeader?: string;
}

interface PlainProviderDefinition extends ProviderDefinitionBase {
  protocol: Exclude<Protocol, HeaderCapableProtocol>;
}

type ProviderDefinition =
  | HeaderCapableProviderDefinition
  | PlainProviderDefinition;

/** 只有适配器客户端支持 defaultHeaders 的协议才能声明请求头 */
function isHeaderCapable(
  definition: ProviderDefinition,
): definition is HeaderCapableProviderDefinition {
  return (HEADER_CAPABLE_PROTOCOLS as readonly string[]).includes(
    definition.protocol,
  );
}

const PROVIDERS: Record<LlmConfig["provider"], ProviderDefinition> = {
  anthropic: { protocol: "anthropic", apiKeyEnv: "ANTHROPIC_API_KEY" },
  openai: {
    protocol: "openai",
    apiKeyEnv: "OPENAI_API_KEY",
    // 自定义 OpenAI 兼容端点（DeepSeek）使用其官方映射表
    compatibleReasoning: DEEPSEEK_REASONING,
  },
  gemini: { protocol: "gemini", apiKeyEnv: "GEMINI_API_KEY" },
  openrouter: { protocol: "openrouter", apiKeyEnv: "OPENROUTER_API_KEY" },
  grok: { protocol: "grok", apiKeyEnv: "GROK_API_KEY" },
  // OpenCode Go 订阅：OpenAI 兼容端点，Console 会把非原生 Responses 的模型翻译成 Responses 格式
  "opencode-go": {
    protocol: "openai",
    apiKeyEnv: "OPENCODE_API_KEY",
    defaultBaseUrl: "https://opencode.ai/inference/go/openai/v1",
    staticHeaders: { "User-Agent": `niles/${packageJson.version}` },
    sessionHeader: "x-opencode-session",
    compatibleReasoning: PASSTHROUGH_REASONING,
  },
} satisfies Record<LlmConfig["provider"], ProviderDefinition>;

function providerDefinition(
  provider: LlmConfig["provider"],
): ProviderDefinition {
  const definition = PROVIDERS[provider];
  if (!definition) {
    throw new Error(`不支持的 LLM provider: ${provider}`);
  }
  return definition;
}

/** 最终生效的端点：config.baseUrl 优先，否则 provider 默认值 */
function effectiveBaseUrl(
  config: Pick<LlmConfig, "baseUrl">,
  definition: ProviderDefinition,
): string | undefined {
  return config.baseUrl ?? definition.defaultBaseUrl;
}

type ResolvedProvider =
  | {
      protocol: HeaderCapableProtocol;
      apiKey: string;
      baseURL: string | undefined;
      defaultHeaders: Record<string, string> | undefined;
    }
  | {
      protocol: "gemini" | "openrouter";
      apiKey: string;
      baseURL: string | undefined;
      defaultHeaders: undefined;
    };

interface ResolveProviderOptions {
  env: Record<string, string | undefined>;
  /** 本次调用的会话标识，用于 OpenCode Go 的路由与提示缓存 */
  sessionId: string;
}

/**
 * 根据配置解析出适配器需要的接入参数，不读环境变量、不生成随机值，便于测试
 */
export function resolveProvider(
  config: Pick<LlmConfig, "provider" | "baseUrl">,
  options: ResolveProviderOptions,
): ResolvedProvider {
  const definition = providerDefinition(config.provider);
  const apiKey = options.env[definition.apiKeyEnv];
  if (!apiKey) {
    throw new Error(`环境变量 ${definition.apiKeyEnv} 未设置`);
  }
  const baseURL = effectiveBaseUrl(config, definition);

  if (!isHeaderCapable(definition)) {
    return {
      protocol: definition.protocol,
      apiKey,
      baseURL,
      defaultHeaders: undefined,
    };
  }

  const defaultHeaders: Record<string, string> = {
    ...definition.staticHeaders,
  };
  if (definition.sessionHeader) {
    defaultHeaders[definition.sessionHeader] = options.sessionId;
  }

  return {
    protocol: definition.protocol,
    apiKey,
    baseURL,
    defaultHeaders:
      Object.keys(defaultHeaders).length > 0 ? defaultHeaders : undefined,
  };
}

/** 适配器形态：决定输出上限的键名与 reasoning 能力，创建适配器与构造参数共用 */
type AdapterForm =
  | "openai-responses"
  | "compatible-responses"
  | "anthropic"
  | "gemini"
  | "grok"
  | "openrouter";

/** 各 provider 在 modelOptions 里接收的输出上限键名 */
type MaxTokensKey =
  | "max_output_tokens"
  | "max_tokens"
  | "maxOutputTokens"
  | "maxCompletionTokens";

interface AdapterCapabilities {
  /** 构造该形态的 modelOptions（输出上限键名、可选 temperature） */
  modelOptions: (maxTokens: number, temperature?: number) => ModelOptions;
  /** 只有 OpenAI 形态接收根级 reasoning，其余协议忽略并告警 */
  supportsReasoning: boolean;
}

const ADAPTER_CAPABILITIES: Record<AdapterForm, AdapterCapabilities> = {
  "openai-responses": {
    modelOptions: modelOptionsFor("max_output_tokens"),
    supportsReasoning: true,
  },
  "compatible-responses": {
    modelOptions: modelOptionsFor("max_output_tokens"),
    supportsReasoning: true,
  },
  anthropic: {
    modelOptions: modelOptionsFor("max_tokens"),
    supportsReasoning: false,
  },
  gemini: {
    modelOptions: modelOptionsFor("maxOutputTokens"),
    supportsReasoning: false,
  },
  grok: {
    modelOptions: modelOptionsFor("max_output_tokens"),
    supportsReasoning: false,
  },
  openrouter: {
    modelOptions: modelOptionsFor("maxCompletionTokens"),
    supportsReasoning: false,
  },
};

/**
 * 适配器形态与（compatible 形态下的）端点：判定只做一次，
 * createLlmClient 与 createChatOptions 都用它的结果
 */
type AdapterSelection =
  | { form: "openai-responses" }
  | {
      form: "compatible-responses";
      baseURL: string;
      reasoning?: CompatibleReasoning;
    }
  | { form: "anthropic" }
  | { form: "gemini" }
  | { form: "grok" }
  | { form: "openrouter" };

function selectAdapter(
  provider: LlmConfig["provider"],
  baseURL: string | undefined,
): AdapterSelection {
  const definition = providerDefinition(provider);
  switch (definition.protocol) {
    case "openai": {
      // 官方 OpenAI 端点用原生适配器，自定义端点走 OpenAI 兼容适配器
      if (baseURL === undefined) return { form: "openai-responses" };
      const { compatibleReasoning } = definition;
      return {
        form: "compatible-responses",
        baseURL,
        ...(compatibleReasoning ? { reasoning: compatibleReasoning } : {}),
      };
    }
    case "anthropic":
      return { form: "anthropic" };
    case "gemini":
      return { form: "gemini" };
    case "grok":
      return { form: "grok" };
    case "openrouter":
      return { form: "openrouter" };
  }
}

/** 各形态的 modelOptions：上限键互斥，temperature 可叠加 */
type ModelOptions =
  | { max_output_tokens?: number; temperature?: number }
  | { max_tokens?: number; temperature?: number }
  | { maxOutputTokens?: number; temperature?: number }
  | { maxCompletionTokens?: number; temperature?: number };

/** 按键名构造 modelOptions，键名只在能力表里出现一次 */
function modelOptionsFor<K extends MaxTokensKey>(
  key: K,
): (maxTokens: number, temperature?: number) => ModelOptions {
  return (maxTokens, temperature) => ({
    [key]: maxTokens,
    ...(temperature === undefined ? {} : { temperature }),
  });
}

type ChatOptionsBase = Parameters<typeof chat>[0];

export type ChatOptions = Pick<ChatOptionsBase, "threadId" | "reasoning"> & {
  modelOptions?: ModelOptions;
};

/** 大多数调用的输出上限；probe 这类小请求可显式传更小的值 */
const DEFAULT_MAX_TOKENS = 16384;

// 非 OpenAI 协议下每次调用都会走到这里；同一个配置对象只告警一次，
// 不同配置（包括测试里新建的）互不影响
const reasoningIgnoredWarned = new WeakSet<object>();

export interface ChatOptionsParams {
  maxTokens?: number;
  temperature?: number;
  /** 缺省为随机 UUID；批量任务没有跨轮会话，稳定 id 只用于关联日志 */
  threadId?: string;
}

/**
 * 构造 chat() 的公共参数：threadId、根级 reasoning 与按适配器形态映射的 modelOptions
 */
export function createChatOptions(
  config: Pick<LlmConfig, "provider" | "baseUrl" | "reasoningEffort">,
  params: ChatOptionsParams,
): ChatOptions {
  const definition = providerDefinition(config.provider);
  const selection = selectAdapter(
    config.provider,
    effectiveBaseUrl(config, definition),
  );
  const capabilities = ADAPTER_CAPABILITIES[selection.form];

  const modelOptions = capabilities.modelOptions(
    params.maxTokens ?? DEFAULT_MAX_TOKENS,
    params.temperature,
  );

  const chatOptions: ChatOptions = {
    threadId: params.threadId ?? crypto.randomUUID(),
    modelOptions,
  };

  const { reasoningEffort } = config;
  if (!reasoningEffort) return chatOptions;

  if (!capabilities.supportsReasoning) {
    if (!reasoningIgnoredWarned.has(config)) {
      rootLogger.warn(
        `reasoningEffort 仅适用于 OpenAI 协议，当前协议 ${definition.protocol} 忽略该配置`,
      );
      reasoningIgnoredWarned.add(config);
    }
    return chatOptions;
  }

  const reasoning: ReasoningLevel =
    selection.form === "compatible-responses" && selection.reasoning
      ? clampReasoningLevel(selection.reasoning, reasoningEffort)
      : reasoningEffort;
  chatOptions.reasoning = reasoning;
  return chatOptions;
}

interface CompatibleAdapterOptions {
  baseURL: string;
  apiKey: string;
  reasoning?: CompatibleReasoning;
  defaultHeaders?: Record<string, string>;
}

/** 自定义 OpenAI 兼容端点：固定走 Responses API，并声明 reasoning 等级映射 */
function createCompatibleAdapter(
  model: string,
  options: CompatibleAdapterOptions,
) {
  const { baseURL, apiKey, reasoning, defaultHeaders } = options;
  return openaiCompatibleText(model, {
    baseURL,
    apiKey,
    api: "responses",
    ...(reasoning ? { reasoning } : {}),
    ...(defaultHeaders ? { defaultHeaders } : {}),
  });
}

export function createLlmClient(config: LlmConfig, model: string): TextAdapter {
  const resolved = resolveProvider(config, {
    env: process.env,
    sessionId: crypto.randomUUID(),
  });
  const { apiKey, baseURL, defaultHeaders } = resolved;
  const selection = selectAdapter(config.provider, baseURL);

  switch (selection.form) {
    case "openai-responses":
      return createOpenaiChat(model as OpenAIChatModel, apiKey, {
        ...(defaultHeaders ? { defaultHeaders } : {}),
      });

    case "compatible-responses":
      return createCompatibleAdapter(model, {
        baseURL: selection.baseURL,
        apiKey,
        reasoning: selection.reasoning,
        ...(defaultHeaders ? { defaultHeaders } : {}),
      });

    case "anthropic":
      return createAnthropicChat(model as AnthropicChatModel, apiKey, {
        ...(baseURL ? { baseURL } : {}),
        ...(defaultHeaders ? { defaultHeaders } : {}),
      });

    case "gemini":
      return createGeminiChat(
        model as GeminiTextModel,
        apiKey,
        baseURL ? { baseURL } : undefined,
      );

    case "openrouter":
      return createOpenRouterText(
        model as OpenRouterModel,
        apiKey,
        baseURL
          ? // @ts-expect-error - OpenRouter SDK 类型定义使用 serverURL,但实际支持 baseURL
            { baseURL }
          : undefined,
      );

    case "grok":
      return createGrokText(model as GrokChatModel, apiKey, {
        ...(baseURL ? { baseURL } : {}),
        ...(defaultHeaders ? { defaultHeaders } : {}),
      });
  }
}

export class MaxTokensError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MaxTokensError";
  }
}

interface StreamHandlerOptions<T> {
  stream: ChatStream;
  getResult: () => T;
  logger?: ConsolaInstance;
}

interface TokenStats {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

interface StreamResult<T> {
  result: T;
  tokenStats: TokenStats;
}

interface ToolResult {
  success?: boolean;
  error?: string;
}

/** 工具结果由我们自己的工具返回 JSON；解析失败或不是对象时视为无结构化信息 */
function parseToolResult(content: string): ToolResult {
  try {
    const parsed: ToolResult | null = JSON.parse(content);
    if (typeof parsed !== "object" || parsed === null) return {};
    return parsed;
  } catch {
    return {};
  }
}

/**
 * 处理流式响应，输出 AI 文本并返回工具调用结果和 Token 使用信息
 */
export async function handleStreamWithToolCall<T>(
  options: StreamHandlerOptions<T>,
): Promise<StreamResult<T>> {
  const { stream, getResult, logger = rootLogger } = options;

  let fullText = "";
  let textOutputted = false;
  let tokenStats: TokenStats = {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
  };

  let maxTokensReached = false;

  for await (const chunk of stream) {
    if (chunk.type === "RUN_ERROR") {
      // Anthropic 用 RUN_ERROR 的 max_tokens 表示触达输出上限
      if (chunk.code === "max_tokens") {
        maxTokensReached = true;
      }
      logger.error(
        `API 错误: ${chunk.message}${chunk.code ? `（${chunk.code}）` : ""}`,
      );
    }

    if (chunk.type === "RUN_FINISHED") {
      // OpenAI Responses（含兼容端点）截断时以 finishReason "length" 正常结束
      const finishReason =
        chunk.finishReason ?? chunk.metadata?.tanstack?.finishReason;
      if (finishReason === "length") {
        maxTokensReached = true;
      }
    }

    if (chunk.type === "TEXT_MESSAGE_CONTENT" && chunk.delta) {
      fullText += chunk.delta;
    }

    if (chunk.type === "TOOL_CALL_RESULT") {
      // 第一次工具调用时输出 AI 的文本（strip 空白，用引用格式）
      if (!textOutputted && fullText.trim()) {
        for (const line of fullText.trim().split("\n")) {
          logger.log(`│ ${line}`);
        }
        textOutputted = true;
      }

      const content =
        typeof chunk.content === "string"
          ? chunk.content
          : JSON.stringify(chunk.content);
      const result = parseToolResult(content);
      const failed = chunk.metadata?.tanstack?.state === "output-error";
      if (failed || result.error) {
        logger.warn(
          `工具调用失败: ${result.error ?? content}，等待 AI 重试...`,
        );
        continue;
      }
      if (result.success) {
        return { result: getResult(), tokenStats };
      }
    }

    // 收集 token 使用信息：AG-UI 规范是数组，in-process 消费者可能拿到单个对象
    if ("usage" in chunk && chunk.usage) {
      const usage = Array.isArray(chunk.usage)
        ? fromSpecTokenUsage(chunk.usage)
        : "promptTokens" in chunk.usage
          ? chunk.usage
          : undefined;
      if (usage) {
        tokenStats = {
          promptTokens: usage.promptTokens,
          completionTokens: usage.completionTokens,
          totalTokens: usage.totalTokens,
        };
      }
    }
  }

  if (maxTokensReached) {
    throw new MaxTokensError(
      `AI 输出达到 max_tokens 上限，未成功调用工具，返回内容：${fullText.trim()}`,
    );
  }

  throw new Error(`AI 未成功调用工具，返回内容：${fullText.trim()}`);
}
