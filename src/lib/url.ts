/**
 * URL 解析与安全展示辅助
 */

/**
 * 解析绝对 URL，提供 base 时也支持相对地址；解析失败返回 null
 */
export function resolveUrl(input: string, base?: string): URL | null {
  try {
    return new URL(input);
  } catch {
    if (!base) return null;
    try {
      return new URL(input, base);
    } catch {
      return null;
    }
  }
}

/** 日志和错误中使用的安全目标标签：只保留 host 与 pathname */
export function formatUrlTarget(parsed: URL): string {
  return `${parsed.host}${parsed.pathname}`;
}
