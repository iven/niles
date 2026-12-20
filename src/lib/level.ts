import { z } from "zod";

export const LEVEL = {
  EXCLUDED: -1,
  OPTIONAL: 0,
  RECOMMENDED: 1,
  CRITICAL: 2,
} as const;

export const gradedLevelSchema = z.enum(LEVEL);
export type GradedLevel = z.infer<typeof gradedLevelSchema>;

/** 分组展示顺序 */
export const LEVELS: readonly GradedLevel[] = [
  LEVEL.CRITICAL,
  LEVEL.RECOMMENDED,
  LEVEL.OPTIONAL,
  LEVEL.EXCLUDED,
];

export const LEVEL_LABELS: Record<GradedLevel, string> = {
  [LEVEL.EXCLUDED]: "排除",
  [LEVEL.OPTIONAL]: "可选",
  [LEVEL.RECOMMENDED]: "推荐",
  [LEVEL.CRITICAL]: "必看",
};

export function levelStars(level: GradedLevel | null): string {
  if (level === LEVEL.CRITICAL) return "⭐⭐ ";
  if (level === LEVEL.RECOMMENDED) return "⭐ ";
  return "";
}
