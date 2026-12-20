/**
 * 类型定义（基于 zod schema）
 */

import { z } from "zod";
import { gradedLevelSchema } from "./lib/level";

const levelSchema = gradedLevelSchema.nullable().default(null);

export const feedItemSchema = z.object({
  title: z.string(),
  link: z.string(),
  pubDate: z.string(),
  description: z.string(),
  guid: z.string(),
  extra: z.record(z.string(), z.unknown()).default({}),
  level: levelSchema,
  reason: z.string().default("未分级"),
});

export type FeedItem = z.infer<typeof feedItemSchema>;
