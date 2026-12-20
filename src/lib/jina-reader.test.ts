import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
  mock,
} from "bun:test";
import { HTTPError, type Options, TimeoutError } from "ky";

interface RequestRecord {
  url: string;
  options: Options | undefined;
  at: number;
}

const requests: RequestRecord[] = [];
let handler: (url: string, options: Options | undefined) => Promise<Response>;

const getMock = mock((url: string, options?: Options): Promise<Response> => {
  requests.push({ url, options, at: Date.now() });
  return handler(url, options);
});

mock.module("./http", () => ({
  http: { get: getMock },
}));

const { readUrl } = await import("./jina-reader");

function responseFromChunks(
  chunks: string[],
  options: { close?: boolean; onCancel?: () => void } = {},
): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      if (options.close !== false) {
        controller.close();
      }
    },
    cancel() {
      options.onCancel?.();
    },
  });
  return new Response(body);
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

async function advance(ms: number): Promise<void> {
  jest.advanceTimersByTime(ms);
  await flushMicrotasks();
}

let clock = Date.now() + 60_000;

beforeEach(() => {
  clock += 60_000;
  jest.useFakeTimers({ now: clock });
  requests.length = 0;
  getMock.mockClear();
  handler = async () => responseFromChunks(["ok"]);
});

afterEach(() => {
  jest.useRealTimers();
});

describe("readUrl", () => {
  it("should build the Jina URL and send the expected request options", async () => {
    handler = async () => responseFromChunks(["hello"]);

    const text = await readUrl(
      "https://example.com/news?a=1&token=secret#section",
    );

    expect(text).toBe("hello");
    expect(requests).toHaveLength(1);
    const request = requests[0];
    expect(request?.url).toBe(
      "https://r.jina.ai/https://example.com/news?a=1&token=secret#section",
    );
    expect(request?.options?.headers).toEqual({
      Accept: "text/plain",
      "X-Timeout": "25",
    });
    expect(request?.options?.timeout).toBe(30_000);
    expect(request?.options?.retry).toBe(0);
    expect(request?.options?.signal).toBeInstanceOf(AbortSignal);
  });

  it("should stream the response and stop at the content limit", async () => {
    let canceled = false;
    handler = async () =>
      responseFromChunks(["a".repeat(14_990), "b".repeat(30)], {
        close: false,
        onCancel: () => {
          canceled = true;
        },
      });

    const text = await readUrl("https://example.com/long");

    expect(text).toBe("a".repeat(14_990) + "b".repeat(10));
    expect(text).toHaveLength(15_000);
    expect(canceled).toBe(true);
  });

  it("should still return truncated content when body cancel fails", async () => {
    handler = async () =>
      responseFromChunks(["a".repeat(15_001)], {
        close: false,
        onCancel: () => {
          throw new Error("cancel failed");
        },
      });

    expect(await readUrl("https://example.com/long")).toBe("a".repeat(15_000));
  });

  it("should return all content on normal EOF", async () => {
    handler = async () => responseFromChunks(["hello", " world"]);

    expect(await readUrl("https://example.com/short")).toBe("hello world");
  });

  it("should space request starts by at least 3100ms", async () => {
    const first = readUrl("https://example.com/1");
    await flushMicrotasks();
    expect(requests).toHaveLength(1);

    const second = readUrl("https://example.com/2");
    await flushMicrotasks();
    expect(requests).toHaveLength(1);

    await advance(3099);
    expect(requests).toHaveLength(1);

    await advance(1);
    await Promise.all([first, second]);
    expect(requests).toHaveLength(2);
    expect((requests[1]?.at ?? 0) - (requests[0]?.at ?? 0)).toBe(3100);
  });

  it("should start the full timeout only after a queued request gets its slot", async () => {
    const first = readUrl("https://example.com/1");
    const second = readUrl("https://example.com/2");
    const third = readUrl("https://example.com/3");
    await flushMicrotasks();
    expect(requests).toHaveLength(1);

    await advance(3100);
    expect(requests).toHaveLength(2);

    await advance(3100);
    expect(requests).toHaveLength(3);

    const signal = requests[2]?.options?.signal;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal?.aborted).toBe(false);

    await advance(29_999);
    expect(signal?.aborted).toBe(false);

    await advance(1);
    expect(signal?.aborted).toBe(true);
    await Promise.all([first, second, third]);
  });

  it("should keep reserving slots after a failed request", async () => {
    let callCount = 0;
    handler = async () => {
      callCount += 1;
      if (callCount === 1) {
        throw new Error(
          "request to https://r.jina.ai/https://example.com/1?token=secret failed",
        );
      }
      return responseFromChunks(["second"]);
    };

    const first = readUrl("https://example.com/1?token=secret");
    const firstError = first.then(
      () => null,
      (error: Error) => error,
    );
    await flushMicrotasks();
    expect(requests).toHaveLength(1);

    const second = readUrl("https://example.com/2");
    await flushMicrotasks();
    expect(requests).toHaveLength(1);

    await advance(3099);
    expect(requests).toHaveLength(1);

    await advance(1);
    expect(await second).toBe("second");
    expect(requests).toHaveLength(2);
    expect((requests[1]?.at ?? 0) - (requests[0]?.at ?? 0)).toBe(3100);

    const error = await firstError;
    expect(error?.message).toBe("读取网页失败（example.com/1）：Error");
    expect(error?.message).not.toContain("token=secret");
  });

  it("should cancel the HTTP error body and sanitize without exposing the query string", async () => {
    let canceled = false;
    handler = async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("rate limited"));
        },
        cancel() {
          canceled = true;
        },
      });
      const response = new Response(body, { status: 429 });
      const request = new Request(
        "https://r.jina.ai/https://example.com/a?token=secret",
      );
      throw new HTTPError(response, request, {
        method: "GET",
        retry: {},
        prefixUrl: "",
        onDownloadProgress: undefined,
        onUploadProgress: undefined,
        context: {},
      });
    };

    const error = await readUrl("https://example.com/a?token=secret").then(
      () => null,
      (caught: Error) => caught,
    );

    expect(canceled).toBe(true);
    expect(error?.message).toBe("读取网页失败（example.com/a）：HTTP 429");
    expect(error?.message).not.toContain("secret");
  });

  it("should sanitize timeout errors without exposing the query string", async () => {
    handler = async () => {
      throw new TimeoutError(
        new Request("https://r.jina.ai/https://example.com/a?token=secret"),
      );
    };

    const error = await readUrl("https://example.com/a?token=secret").then(
      () => null,
      (caught: Error) => caught,
    );

    expect(error?.message).toBe("读取网页超时（example.com/a）");
    expect(error?.message).not.toContain("secret");
  });

  it("should reject invalid or non-http URLs without sending a request", async () => {
    const invalid = await readUrl("not a url").then(
      () => null,
      (error: Error) => error,
    );
    expect(invalid?.message).toBe("无效的 URL");

    const protocol = await readUrl("file:///etc/passwd").then(
      () => null,
      (error: Error) => error,
    );
    expect(protocol?.message).toBe("不支持的 URL 协议: file:");

    expect(requests).toHaveLength(0);
  });
});
