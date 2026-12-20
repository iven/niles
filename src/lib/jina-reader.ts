/**
 * Jina Reader 网页读取客户端
 */

import { isHTTPError, isTimeoutError } from "ky";
import { MAX_CONTENT_CHARS } from "./content";
import { http } from "./http";

const JINA_READER_URL = "https://r.jina.ai/";
const REQUEST_TIMEOUT_MS = 30_000;
// 给 Jina 服务端留出页面加载时间，略小于客户端总时限
const JINA_TIMEOUT_SECONDS = 25;
// 无 API key 时 Jina 限制 20 RPM；3.1s 间隔为 60s 滑动窗口留出余量
const MIN_REQUEST_INTERVAL_MS = 3100;

let nextRequestAt = 0;
let reservationChain: Promise<void> = Promise.resolve();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** 预约下一次请求时隙；只串行化开始时间，不等待下载完成 */
function reserveRequestSlot(): Promise<void> {
  const slot = reservationChain.then(async () => {
    const waitMs = Math.max(0, nextRequestAt - Date.now());
    if (waitMs > 0) {
      await sleep(waitMs);
    }
    nextRequestAt = Date.now() + MIN_REQUEST_INTERVAL_MS;
  });
  reservationChain = slot.catch(() => {});
  return slot;
}

function validateUrl(url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("无效的 URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`不支持的 URL 协议: ${parsed.protocol}`);
  }
  return parsed;
}

/** 日志和错误中使用的安全目标标签：只保留 host 与 pathname */
export function formatUrlTarget(parsed: URL): string {
  return `${parsed.host}${parsed.pathname}`;
}

function formatReadError(error: Error, parsed: URL): Error {
  const target = formatUrlTarget(parsed);
  if (isHTTPError(error)) {
    return new Error(
      `读取网页失败（${target}）：HTTP ${error.response.status}`,
    );
  }
  if (isTimeoutError(error)) {
    return new Error(`读取网页超时（${target}）`);
  }
  return new Error(`读取网页失败（${target}）：${error.name || "Error"}`);
}

async function readBody(response: Response): Promise<string> {
  if (!response.body) return "";

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      if (text.length >= MAX_CONTENT_CHARS) {
        await reader.cancel().catch(() => {});
        return text.slice(0, MAX_CONTENT_CHARS);
      }
    }
    text += decoder.decode();
    return text.slice(0, MAX_CONTENT_CHARS);
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  }
}

/**
 * 通过 Jina Reader 读取网页文本，最多返回 MAX_CONTENT_CHARS 个字符
 */
export async function readUrl(url: string): Promise<string> {
  const parsed = validateUrl(url);

  await reserveRequestSlot();

  try {
    // ky 的 timeout 只覆盖到收到响应头；AbortSignal 覆盖整个请求与流式读取
    const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const response = await http.get(`${JINA_READER_URL}${parsed.href}`, {
      headers: {
        Accept: "text/plain",
        "X-Timeout": String(JINA_TIMEOUT_SECONDS),
      },
      timeout: REQUEST_TIMEOUT_MS,
      retry: 0,
      signal,
    });
    return await readBody(response);
  } catch (error) {
    if (isHTTPError(error)) {
      await error.response.body?.cancel().catch(() => {});
    }
    const cause = error instanceof Error ? error : new Error("UnknownError");
    throw formatReadError(cause, parsed);
  }
}
