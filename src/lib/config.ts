/**
 * 配置读取和验证（基于 zod schema）
 */

import { z } from "zod";

const LOOPBACK_HOSTNAMES = ["localhost", "127.0.0.1", "[::1]"];

/** API key 会发往 baseUrl，除本地回环地址外只允许 https */
function isSecureEndpoint(value: string): boolean {
  try {
    const { hostname, protocol } = new URL(value);
    return protocol === "https:" || LOOPBACK_HOSTNAMES.includes(hostname);
  } catch {
    // z.url() 已校验格式；refine 在它失败后仍可能执行，这里保守拒绝
    return false;
  }
}

// 推理强度：与 @tanstack/ai 的 ReasoningLevel 完全一致
const reasoningEffortSchema = z.enum([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

// LLM 配置
export const llmConfigSchema = z.object({
  provider: z.enum([
    "anthropic",
    "openai",
    "gemini",
    "openrouter",
    "grok",
    "opencode-go",
  ]),
  baseUrl: z
    .url()
    .refine(isSecureEndpoint, {
      message: "baseUrl 必须使用 https（本地回环地址除外）",
    })
    .optional(),
  reasoningEffort: reasoningEffortSchema.optional(),
  models: z.object({
    fast: z.string(),
    balanced: z.string(),
    powerful: z.string(),
  }),
});
export type LlmConfig = z.infer<typeof llmConfigSchema>;

const pluginEntrySchema = z.union([
  z.string(),
  z.object({
    name: z.string(),
    options: z.record(z.string(), z.unknown()).optional(),
  }),
]);

// Source 配置
export const sourceConfigSchema = z.object({
  name: z.string(),
  title: z.string().optional(),
  context: z.string().optional(),
  plugins: z.array(pluginEntrySchema),
});
export type SourceConfig = z.infer<typeof sourceConfigSchema>;

// 完整配置
const configSchema = z.object({
  llm: llmConfigSchema,
  plugins: z.record(z.string(), z.record(z.string(), z.unknown())).default({}),
  sources: z.array(sourceConfigSchema),
});
type Config = z.infer<typeof configSchema>;

/**
 * 解析配置数据（纯函数，便于测试）
 */
export function parseConfig(data: unknown): Config {
  return configSchema.parse(data);
}

/**
 * 从文件加载配置
 */
export async function loadConfig(configPath: string): Promise<Config> {
  const file = Bun.file(configPath);
  const data = await file.json();
  return parseConfig(data);
}
