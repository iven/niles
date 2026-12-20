#!/usr/bin/env bun

/**
 * 探测 LLM 端点：验证 key、模型与客户端工具调用是否可用。
 * 在正式处理前运行，失败时以非零退出码结束。
 */

import { parseArgs } from "node:util";
import { chat } from "@tanstack/ai";
import { z } from "zod";
import { loadConfig } from "../src/lib/config";
import {
  createChatOptions,
  createLlmClient,
  handleStreamWithToolCall,
} from "../src/lib/llm";
import { logger } from "../src/lib/logger";

const PROBE_SYSTEM_PROMPT = `# 任务：连通性探测

调用 ping 工具，value 传 "ok"。不要输出其他内容。`;

const pingInputSchema = z.object({
  value: z.string().min(1),
});

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      config: { type: "string", default: "config.json" },
    },
  });

  const config = await loadConfig(values.config ?? "config.json");
  const adapter = createLlmClient(config.llm, config.llm.models.fast);

  let pinged: string | undefined;
  const tool = {
    name: "ping",
    description: "返回收到的值，用于验证工具调用链路。",
    inputSchema: pingInputSchema,
    execute: async (params: z.infer<typeof pingInputSchema>) => {
      pinged = params.value;
      return { success: true };
    },
  };

  const stream = chat({
    adapter,
    systemPrompts: [PROBE_SYSTEM_PROMPT],
    messages: [
      {
        role: "user",
        content: [{ type: "text", content: "调用 ping 工具。" }],
      },
    ],
    tools: [tool],
    ...createChatOptions(config.llm, {
      maxTokens: 512,
      threadId: `probe:${crypto.randomUUID()}`,
    }),
  });

  const { result, tokenStats } = await handleStreamWithToolCall({
    stream,
    getResult: () => pinged,
    resultToolName: tool.name,
    logger,
  });

  logger.success(
    `LLM 探测通过（provider: ${config.llm.provider}，模型: ${config.llm.models.fast}），工具返回: ${result}，Token: ${tokenStats.totalTokens}`,
  );
}

main().catch((error) => {
  logger.error("LLM 探测失败：", error);
  process.exit(1);
});
