/**
 * URL 解析与安全展示标签
 */

/** 解析为 URL；相对地址按 base 解析，无法解析时返回 null */
export function resolveUrl(input: string, base?: string): URL | null {
  try {
    return new URL(input);
  } catch {
    if (base === undefined) return null;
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
