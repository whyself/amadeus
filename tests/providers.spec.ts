import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  computeEndpointDigest,
  createModelProvider,
  JsonlSessionStore,
  parseRetryAfterMs,
  parseSseStream,
  projectSessionMetrics,
  projectToLlmMessages,
  ProviderError,
  resolveProviderEndpoint,
  runAgentLoop,
  StreamAccumulator,
  withPreFirstChunkRetry,
} from "../src/index.ts";
import type {
  FetchLike,
  LlmStreamChunk,
  ModelStreamParams,
  SseEvent,
} from "../src/index.ts";

function sseResponse(chunks: readonly string[], status = 200, headers?: Record<string, string>): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { "content-type": "text/event-stream", ...headers },
  });
}

async function collectChunks(iterable: AsyncIterable<LlmStreamChunk>): Promise<LlmStreamChunk[]> {
  const out: LlmStreamChunk[] = [];
  for await (const chunk of iterable) {
    out.push(chunk);
  }
  return out;
}

function requestUrlOf(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function parseRequestBody(init?: RequestInit): Record<string, unknown> {
  if (typeof init?.body !== "string") {
    throw new Error("Expected string JSON request body.");
  }
  return JSON.parse(init.body) as Record<string, unknown>;
}

describe("parseSseStream & parseRetryAfterMs", () => {
  test("正确处理跨 TCP 分包的 UTF-8 中文、CRLF、注释行与多行 data", async () => {
    const encoder = new TextEncoder();
    const rawBytes = encoder.encode(
      ": keepalive\r\nevent: msg\r\ndata: 你好\r\ndata: 世界\r\n\r\ndata: [DONE]\n\n",
    );
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < rawBytes.length; i += 3) {
          controller.enqueue(rawBytes.slice(i, i + 3));
        }
        controller.close();
      },
    });

    const events: SseEvent[] = [];
    for await (const ev of parseSseStream(stream, new AbortController().signal)) {
      events.push(ev);
    }

    expect(events).toEqual([
      { event: "msg", data: "你好\n世界" },
      { event: undefined, data: "[DONE]" },
    ]);
  });

  test("parseRetryAfterMs 支持秒数与 HTTP Date", () => {
    expect(parseRetryAfterMs("2.5", 10_000)).toBe(2_500);
    const future = new Date(20_000).toUTCString();
    expect(parseRetryAfterMs(future, 15_000)).toBe(5_000);
    expect(parseRetryAfterMs("invalid", 10_000)).toBeUndefined();
  });

  test("resolveProviderEndpoint 校验 baseUrl 合法性并防重复拼接版本与端点后缀", () => {
    expect(resolveProviderEndpoint("https://proxy.example.com/", "anthropic-messages")).toBe(
      "https://proxy.example.com/v1/messages",
    );
    expect(resolveProviderEndpoint("https://proxy.example.com/v1/", "anthropic-messages")).toBe(
      "https://proxy.example.com/v1/messages",
    );
    expect(
      resolveProviderEndpoint("https://proxy.example.com/v1/messages", "anthropic-messages"),
    ).toBe("https://proxy.example.com/v1/messages");

    expect(resolveProviderEndpoint("https://proxy.example.com/v1", "openai-completions")).toBe(
      "https://proxy.example.com/v1/chat/completions",
    );
    expect(
      resolveProviderEndpoint("https://proxy.example.com/v1/chat/completions", "openai-completions"),
    ).toBe("https://proxy.example.com/v1/chat/completions");

    expect(resolveProviderEndpoint("https://proxy.example.com/v1", "openai-responses")).toBe(
      "https://proxy.example.com/v1/responses",
    );
    expect(
      resolveProviderEndpoint("https://proxy.example.com/v1/responses", "openai-responses"),
    ).toBe("https://proxy.example.com/v1/responses");

    expect(() => resolveProviderEndpoint("ftp://bad.example.com", "openai-responses")).toThrow();
    expect(() =>
      resolveProviderEndpoint("https://user:pass@proxy.example.com/v1", "anthropic-messages"),
    ).toThrow();
    expect(() =>
      resolveProviderEndpoint("https://proxy.example.com/v1?k=1", "openai-completions"),
    ).toThrow();
  });
});

describe("anthropic-messages 适配器", () => {
  test("正确编码 cache_control 与合并连续 tool_result，并防双计归一化 usage", async () => {
    let capturedUrl = "";
    let capturedBody: Record<string, unknown> = {};
    let capturedHeaders: HeadersInit | undefined;

    const mockFetch: FetchLike = (input, init) => {
      capturedUrl = requestUrlOf(input);
      capturedHeaders = init?.headers;
      capturedBody = parseRequestBody(init);
      return Promise.resolve(
        sseResponse([
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":120,"cache_read_input_tokens":800,"cache_creation_input_tokens":50,"output_tokens":1}}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"先查资料"}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"正在查询"}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_1","name":"read_doc"}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"pa"}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"th\\":\\"a.md\\"}"}}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":42}}\n\n',
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ]),
      );
    };

    const provider = createModelProvider({
      protocol: "anthropic-messages",
      baseUrl: "https://api.example.com/",
      apiKey: "sk-ant-test",
      modelId: "claude-sonnet-4-6",
      fetch: mockFetch,
    });

    const params: ModelStreamParams = {
      system: [
        { text: "core rules", cacheControl: "ephemeral" },
        { text: "session memory" },
      ],
      tools: [
        { name: "read_doc", description: "read doc", inputSchema: { type: "object" } },
      ],
      messages: [
        { role: "user", content: "start" },
        {
          role: "assistant",
          content: "",
          toolCalls: [
            { id: "c1", name: "a", argumentsJson: '{"x":1}' },
            { id: "c2", name: "b", argumentsJson: '{"y":2}' },
          ],
        },
        { role: "tool", callId: "c1", toolName: "a", content: "res1", isError: false },
        { role: "tool", callId: "c2", toolName: "b", content: "err2", isError: true },
      ],
      signal: new AbortController().signal,
    };

    const chunks = await collectChunks(provider.stream(params));

    expect(capturedUrl).toBe("https://api.example.com/v1/messages");
    expect((capturedHeaders as Record<string, string>)["x-api-key"]).toBe("sk-ant-test");
    expect(capturedBody["system"]).toEqual([
      { type: "text", text: "core rules", cache_control: { type: "ephemeral" } },
      { type: "text", text: "session memory" },
    ]);
    expect(capturedBody["messages"]).toEqual([
      { role: "user", content: [{ type: "text", text: "start" }] },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "c1", name: "a", input: { x: 1 } },
          { type: "tool_use", id: "c2", name: "b", input: { y: 2 } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "c1", content: "res1" },
          { type: "tool_result", tool_use_id: "c2", content: "err2", is_error: true },
        ],
      },
    ]);

    const acc = new StreamAccumulator();
    for (const chunk of chunks) acc.push(chunk);
    const finalized = acc.finalize();

    expect(chunks.filter((c) => c.type === "usage")).toHaveLength(1);
    expect(finalized.reasoningText).toBe("先查资料");
    expect(finalized.assistantText).toBe("正在查询");
    expect(finalized.stopReason).toBe("tool_use");
    expect(finalized.toolCalls).toEqual([
      { id: "toolu_1", name: "read_doc", argumentsJson: '{"path":"a.md"}' },
    ]);
    expect(finalized.usage).toEqual({
      uncachedInputTokens: 120,
      cacheReadTokens: 800,
      cacheWriteTokens: 50,
      outputTokens: 42,
    });
  });
});

describe("openai-completions 适配器", () => {
  test("兼容 DeepSeek reasoning_content、prompt_cache_hit_tokens 与流式 tool_calls", async () => {
    let capturedBody: Record<string, unknown> = {};
    const mockFetch: FetchLike = (_input, init) => {
      capturedBody = parseRequestBody(init);
      return Promise.resolve(
        sseResponse([
          'data: {"choices":[{"delta":{"reasoning_content":"推理步1"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"结果："}}]}\n\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_ds_1","function":{"name":"lookup","arguments":"{\\"q\\":"}}]}}]}\n\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"ts\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
          'data: {"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":35,"prompt_cache_hit_tokens":750}}\n\n',
          "data: [DONE]\n\n",
        ]),
      );
    };

    const provider = createModelProvider({
      protocol: "openai-completions",
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: "sk-ds",
      modelId: "deepseek-reasoner",
      fetch: mockFetch,
    });

    const chunks = await collectChunks(
      provider.stream({
        system: [{ text: "sys A" }, { text: "sys B" }],
        tools: [{ name: "lookup", description: "lookup", inputSchema: { type: "object" } }],
        messages: [{ role: "user", content: "hi" }],
        signal: new AbortController().signal,
      }),
    );

    expect(capturedBody["stream_options"]).toEqual({ include_usage: true });
    expect((capturedBody["messages"] as unknown[])[0]).toEqual({
      role: "system",
      content: "sys A\n\nsys B",
    });

    const acc = new StreamAccumulator();
    for (const chunk of chunks) acc.push(chunk);
    const finalized = acc.finalize();

    expect(finalized.reasoningText).toBe("推理步1");
    expect(finalized.assistantText).toBe("结果：");
    expect(finalized.toolCalls).toEqual([
      { id: "call_ds_1", name: "lookup", argumentsJson: '{"q":"ts"}' },
    ]);
    expect(finalized.stopReason).toBe("tool_use");
    expect(finalized.usage).toEqual({
      uncachedInputTokens: 250,
      cacheReadTokens: 750,
      cacheWriteTokens: 0,
      outputTokens: 35,
    });
  });

  test("上游无 finish_reason 直接关闭流时绝不伪造 stop", async () => {
    const provider = createModelProvider({
      protocol: "openai-completions",
      baseUrl: "https://api.example.com/v1",
      apiKey: "sk-x",
      modelId: "m",
      fetch: () => Promise.resolve(sseResponse(['data: {"choices":[{"delta":{"content":"半截"}}]}\n\n'])),
    });

    const chunks = await collectChunks(
      provider.stream({
        system: [],
        tools: [],
        messages: [{ role: "user", content: "hi" }],
        signal: new AbortController().signal,
      }),
    );

    expect(chunks.some((c) => c.type === "finish")).toBe(false);
  });
});

describe("openai-responses 适配器", () => {
  test("正确编码 store: false 与扁平 input，精准映射双 ID（fc_id vs call_id）与缓存 usage", async () => {
    let capturedUrl = "";
    let capturedBody: Record<string, unknown> = {};

    const mockFetch: FetchLike = (input, init) => {
      capturedUrl = requestUrlOf(input);
      capturedBody = parseRequestBody(init);
      return Promise.resolve(
        sseResponse([
          'event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","delta":"分析步骤"}\n\n',
          'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"准备调用"}\n\n',
          'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","id":"fc_999","call_id":"call_real_1","name":"get_ddl","arguments":""}}\n\n',
          'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","item_id":"fc_999","output_index":1,"delta":"{\\"course\\":"}\n\n',
          'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","item_id":"fc_999","output_index":1,"delta":"\\"OS\\"}"}\n\n',
          'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","output":[{"type":"function_call"}],"usage":{"input_tokens":2000,"output_tokens":80,"input_tokens_details":{"cached_tokens":1600}}}}\n\n',
        ]),
      );
    };

    const provider = createModelProvider({
      protocol: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-oa",
      modelId: "gpt-5",
      promptCacheKey: "amadeus-main",
      fetch: mockFetch,
    });

    const chunks = await collectChunks(
      provider.stream({
        system: [{ text: "inst 1" }, { text: "inst 2" }],
        tools: [{ name: "get_ddl", description: "ddl", inputSchema: { type: "object" } }],
        messages: [
          { role: "user", content: "check" },
          {
            role: "assistant",
            content: "calling",
            toolCalls: [{ id: "call_prev", name: "get_ddl", argumentsJson: "{}" }],
          },
          { role: "tool", callId: "call_prev", toolName: "get_ddl", content: "Friday", isError: false },
        ],
        signal: new AbortController().signal,
      }),
    );

    expect(capturedUrl).toBe("https://api.openai.com/v1/responses");
    expect(capturedBody["store"]).toBe(false);
    expect(capturedBody["instructions"]).toBe("inst 1\n\ninst 2");
    expect(capturedBody["prompt_cache_key"]).toBe("amadeus-main");
    expect(capturedBody["tools"]).toEqual([
      { type: "function", name: "get_ddl", description: "ddl", parameters: { type: "object" } },
    ]);
    expect(capturedBody["input"]).toEqual([
      { type: "message", role: "user", content: "check" },
      { type: "message", role: "assistant", content: "calling" },
      { type: "function_call", call_id: "call_prev", name: "get_ddl", arguments: "{}" },
      { type: "function_call_output", call_id: "call_prev", output: "Friday" },
    ]);

    const acc = new StreamAccumulator();
    for (const chunk of chunks) acc.push(chunk);
    const finalized = acc.finalize();

    expect(finalized.reasoningText).toBe("分析步骤");
    expect(finalized.assistantText).toBe("准备调用");
    expect(finalized.toolCalls).toEqual([
      { id: "call_real_1", name: "get_ddl", argumentsJson: '{"course":"OS"}' },
    ]);
    expect(finalized.stopReason).toBe("tool_use");
    expect(finalized.usage).toEqual({
      uncachedInputTokens: 400,
      cacheReadTokens: 1600,
      cacheWriteTokens: 0,
      outputTokens: 80,
    });
  });

  test("response.incomplete 正确映射 max_output_tokens 与 content_filter", async () => {
    const makeIncompleteProvider = (reason: string) =>
      createModelProvider({
        protocol: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-oa",
        modelId: "gpt-5",
        fetch: () =>
          Promise.resolve(
            sseResponse([
              'data: {"type":"response.output_text.delta","delta":"partial"}\n\n',
              `data: {"type":"response.incomplete","response":{"incomplete_details":{"reason":"${reason}"}}}\n\n`,
            ]),
          ),
      });

    const maxChunks = await collectChunks(
      makeIncompleteProvider("max_output_tokens").stream({
        system: [],
        tools: [],
        messages: [],
        signal: new AbortController().signal,
      }),
    );
    expect(maxChunks[maxChunks.length - 1]).toEqual({ type: "finish", stopReason: "max_tokens" });

    const filterChunks = await collectChunks(
      makeIncompleteProvider("content_filter").stream({
        system: [],
        tools: [],
        messages: [],
        signal: new AbortController().signal,
      }),
    );
    expect(filterChunks[filterChunks.length - 1]).toEqual({
      type: "finish",
      stopReason: "content_filter",
    });
  });
});

describe("首字前有限退避重试（Zero-Emission Guard）", () => {
  test("首字前遇到 429（含 Retry-After）和 529 自动重试并最终成功", async () => {
    let calls = 0;
    const sleepDelays: number[] = [];

    const mockFetch: FetchLike = () => {
      calls++;
      if (calls === 1) {
        return Promise.resolve(
          new Response("rate limited", { status: 429, headers: { "retry-after": "1" } }),
        );
      }
      if (calls === 2) {
        return Promise.resolve(new Response("overloaded", { status: 529 }));
      }
      return Promise.resolve(
        sseResponse([
          'data: {"choices":[{"delta":{"content":"recovered"},"finish_reason":"stop"}]}\n\n',
          "data: [DONE]\n\n",
        ]),
      );
    };

    const provider = createModelProvider({
      protocol: "openai-completions",
      baseUrl: "https://api.example.com/v1",
      apiKey: "sk",
      modelId: "m",
      fetch: mockFetch,
      retry: { maxRetries: 3, initialDelayMs: 200, maxDelayMs: 5_000, jitterRatio: 0 },
      retryInternals: {
        sleep: (ms) => {
          sleepDelays.push(ms);
          return Promise.resolve(true);
        },
        random: () => 0.5,
      },
    });

    const chunks = await collectChunks(
      provider.stream({
        system: [],
        tools: [],
        messages: [{ role: "user", content: "hi" }],
        signal: new AbortController().signal,
      }),
    );

    expect(calls).toBe(3);
    expect(sleepDelays).toEqual([1_000, 400]);
    expect(chunks.find((c) => c.type === "text_delta")).toEqual({
      type: "text_delta",
      text: "recovered",
    });
  });

  test("401 不可重试，且已吐出首个 delta 后中途断流绝不静默重发", async () => {
    let authCalls = 0;
    const authProvider = createModelProvider({
      protocol: "anthropic-messages",
      baseUrl: "https://api.example.com",
      apiKey: "bad",
      modelId: "claude",
      fetch: () => {
        authCalls++;
        return Promise.resolve(new Response("unauthorized", { status: 401 }));
      },
      retryInternals: { sleep: () => Promise.resolve(true) },
    });

    let authError: unknown;
    try {
      await collectChunks(
        authProvider.stream({
          system: [],
          tools: [],
          messages: [],
          signal: new AbortController().signal,
        }),
      );
    } catch (error) {
      authError = error;
    }
    expect(authError).toBeInstanceOf(ProviderError);
    expect(authCalls).toBe(1);

    let midStreamCalls = 0;
    const midStreamProvider = createModelProvider({
      protocol: "anthropic-messages",
      baseUrl: "https://api.example.com",
      apiKey: "sk",
      modelId: "claude",
      fetch: () => {
        midStreamCalls++;
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"half"}}\n\n',
              ),
            );
            controller.enqueue(
              encoder.encode(
                'data: {"type":"error","error":{"type":"overloaded_error","message":"boom"}}\n\n',
              ),
            );
            controller.close();
          },
        });
        return Promise.resolve(new Response(stream, { status: 200 }));
      },
      retryInternals: { sleep: () => Promise.resolve(true) },
    });

    const received: LlmStreamChunk[] = [];
    let caught: unknown;
    try {
      for await (const chunk of midStreamProvider.stream({
        system: [],
        tools: [],
        messages: [],
        signal: new AbortController().signal,
      })) {
        received.push(chunk);
      }
    } catch (error) {
      caught = error;
    }

    expect(midStreamCalls).toBe(1);
    expect(received).toEqual([{ type: "text_delta", text: "half" }]);
    expect(caught).toBeInstanceOf(ProviderError);
  });
});

describe("Provider + AgentLoop + JsonlSessionStore 全链路闭环", () => {
  test("OpenAI Responses 协议驱动完整两轮工具调用并落盘校验指标", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-e2e-"));
    try {
      const sessionPath = path.join(tmpDir, "session.jsonl");
      let turn = 0;
      const mockFetch: FetchLike = () => {
        turn++;
        if (turn === 1) {
          return Promise.resolve(
            sseResponse([
              'data: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","id":"fc_1","call_id":"call_ping","name":"ping","arguments":""}}\n\n',
              'data: {"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"{\\"host\\":\\"local\\"}"}\n\n',
              'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":500,"output_tokens":25,"input_tokens_details":{"cached_tokens":400}}}}\n\n',
            ]),
          );
        }
        return Promise.resolve(
          sseResponse([
            'data: {"type":"response.output_text.delta","delta":"pong received"}\n\n',
            'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":600,"output_tokens":15,"input_tokens_details":{"cached_tokens":500}}}}\n\n',
          ]),
        );
      };

      const provider = createModelProvider({
        protocol: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-e2e",
        modelId: "gpt-5",
        fetch: mockFetch,
      });

      const store = new JsonlSessionStore(sessionPath);
      await store.append({ type: "session_created", model: provider.modelId, workspace: tmpDir });
      await store.append({ type: "user_message", content: "ping local", channel: "cli" });

      await runAgentLoop({
        provider,
        getContext: async () => ({
          system: [{ text: "be concise" }],
          tools: [{ name: "ping", description: "ping", inputSchema: { type: "object" } }],
          messages: projectToLlmMessages(await store.loadAll()),
        }),
        isConcurrencySafe: () => true,
        executeTool: (_call, args) =>
          Promise.resolve({ output: `pong:${String(args["host"])}`, isError: false }),
        onEvent: () => {},
        appendTurn: async (record) => {
          await store.appendTurn(record);
        },
        guard: {
          maxIterations: 4,
          maxTotalTokens: 50_000,
          maxConsecutiveDuplicates: 2,
          turnTimeoutMs: 5_000,
        },
        signal: new AbortController().signal,
      });

      const events = await new JsonlSessionStore(sessionPath).loadAll();
      const messages = projectToLlmMessages(events);
      const metrics = projectSessionMetrics(events);

      expect(messages[messages.length - 1]).toEqual({
        role: "assistant",
        content: "pong received",
      });
      expect(metrics.turnCount).toBe(2);
      expect(metrics.toolCallCount).toBe(1);
      expect(metrics.totalUsage).toEqual({
        uncachedInputTokens: 200,
        cacheReadTokens: 900,
        cacheWriteTokens: 0,
        outputTokens: 40,
      });
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("三大协议均正确编码 user 与 tool 图片附件，且 openai-completions 不劈开连续 tool 段", async () => {
    const sampleImage = { mediaType: "image/png" as const, dataBase64: "iVBORw0KGgo=" };
    const multimodalMessages = [
      { role: "user" as const, content: "看这张图", images: [sampleImage] },
      {
        role: "assistant" as const,
        content: "",
        toolCalls: [
          { id: "t1", name: "screenshot", argumentsJson: "{}" },
          { id: "t2", name: "get_title", argumentsJson: "{}" },
        ],
      },
      {
        role: "tool" as const,
        callId: "t1",
        toolName: "screenshot",
        content: "captured",
        isError: false,
        images: [sampleImage],
      },
      {
        role: "tool" as const,
        callId: "t2",
        toolName: "get_title",
        content: "Home",
        isError: false,
      },
    ];

    let antBody: Record<string, unknown> = {};
    const antProvider = createModelProvider({
      protocol: "anthropic-messages",
      baseUrl: "https://api.example.com",
      apiKey: "k",
      modelId: "claude",
      fetch: (_input, init) => {
        antBody = parseRequestBody(init);
        return Promise.resolve(
          sseResponse([
            'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
            'data: {"type":"message_stop"}\n\n',
          ]),
        );
      },
    });
    await collectChunks(
      antProvider.stream({
        system: [],
        tools: [],
        messages: multimodalMessages,
        signal: new AbortController().signal,
      }),
    );
    expect((antBody["messages"] as unknown[])[0]).toEqual({
      role: "user",
      content: [
        { type: "text", text: "看这张图" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } },
      ],
    });
    expect((antBody["messages"] as unknown[])[2]).toEqual({
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "t1",
          content: [
            { type: "text", text: "captured" },
            {
              type: "image",
              source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
            },
          ],
        },
        { type: "tool_result", tool_use_id: "t2", content: "Home" },
      ],
    });

    let compBody: Record<string, unknown> = {};
    const compProvider = createModelProvider({
      protocol: "openai-completions",
      baseUrl: "https://api.example.com/v1",
      apiKey: "k",
      modelId: "gpt",
      fetch: (_input, init) => {
        compBody = parseRequestBody(init);
        return Promise.resolve(
          sseResponse([
            'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
            "data: [DONE]\n\n",
          ]),
        );
      },
    });
    await collectChunks(
      compProvider.stream({
        system: [],
        tools: [],
        messages: multimodalMessages,
        signal: new AbortController().signal,
      }),
    );
    const compMessages = compBody["messages"] as Array<Record<string, unknown>>;
    expect(compMessages.map((m) => m["role"])).toEqual([
      "user",
      "assistant",
      "tool",
      "tool",
      "user",
    ]);
    expect(compMessages[0]?.["content"]).toEqual([
      { type: "text", text: "看这张图" },
      { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
    ]);
    expect(compMessages[4]?.["content"]).toEqual([
      { type: "text", text: '[Image attachment from tool "screenshot" (t1)]' },
      { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
    ]);

    let respBody: Record<string, unknown> = {};
    const respProvider = createModelProvider({
      protocol: "openai-responses",
      baseUrl: "https://api.example.com/v1",
      apiKey: "k",
      modelId: "gpt-5",
      fetch: (_input, init) => {
        respBody = parseRequestBody(init);
        return Promise.resolve(
          sseResponse([
            'data: {"type":"response.completed","response":{"status":"completed"}}\n\n',
          ]),
        );
      },
    });
    await collectChunks(
      respProvider.stream({
        system: [],
        tools: [],
        messages: multimodalMessages,
        signal: new AbortController().signal,
      }),
    );
    const respInput = respBody["input"] as Array<Record<string, unknown>>;
    expect(respInput[0]).toEqual({
      type: "message",
      role: "user",
      content: [
        { type: "input_text", text: "看这张图" },
        { type: "input_image", image_url: "data:image/png;base64,iVBORw0KGgo=" },
      ],
    });
    expect(respInput[3]).toEqual({
      type: "function_call_output",
      call_id: "t1",
      output: [
        { type: "input_text", text: "captured" },
        { type: "input_image", image_url: "data:image/png;base64,iVBORw0KGgo=" },
      ],
    });
  });

  test("首包前空流触发退避重试、SSE 丢弃未终止半帧并支持 CR 行尾，且拒绝空 query/fragment URL", async () => {
    const incomplete: SseEvent[] = [];
    for await (const ev of parseSseStream(sseResponse(["data: partial"]).body!, new AbortController().signal)) {
      incomplete.push(ev);
    }
    expect(incomplete).toEqual([]);

    const crEvents: SseEvent[] = [];
    for await (const ev of parseSseStream(
      sseResponse(["event: update\rdata: ok\r\r"]).body!,
      new AbortController().signal,
    )) {
      crEvents.push(ev);
    }
    expect(crEvents).toEqual([{ event: "update", data: "ok" }]);

    expect(() => resolveProviderEndpoint("https://example.test/v1?", "openai-completions")).toThrow();
    expect(() => resolveProviderEndpoint("https://example.test/v1#", "openai-completions")).toThrow();

    let attempts = 0;
    const provider = createModelProvider({
      protocol: "openai-completions",
      baseUrl: "https://example.test/v1",
      apiKey: "mock",
      modelId: "test",
      retryInternals: { sleep: () => Promise.resolve(true) },
      fetch: () =>
        Promise.resolve(
          ++attempts === 1
            ? sseResponse([])
            : sseResponse(['data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n']),
        ),
    });
    const chunks = await collectChunks(
      provider.stream({ system: [], messages: [], tools: [], signal: new AbortController().signal }),
    );
    expect(attempts).toBe(2);
    expect(chunks).toEqual([
      { type: "text_delta", text: "ok" },
      { type: "finish", stopReason: "stop" },
    ]);

    let sleepCalls = 0;
    let rateLimitedAttempts = 0;
    const cappedProvider = createModelProvider({
      protocol: "openai-completions",
      baseUrl: "https://example.test/v1",
      apiKey: "mock",
      modelId: "test",
      retry: { maxRetries: 2, maxDelayMs: 500 },
      retryInternals: {
        sleep: () => {
          sleepCalls++;
          return Promise.resolve(true);
        },
      },
      fetch: () => {
        rateLimitedAttempts++;
        return Promise.resolve(new Response("slow down", { status: 429, headers: { "retry-after": "2" } }));
      },
    });
    let rateErr: unknown;
    try {
      await collectChunks(
        cappedProvider.stream({ system: [], messages: [], tools: [], signal: new AbortController().signal }),
      );
    } catch (error) {
      rateErr = error;
    }
    expect(rateErr).toBeInstanceOf(ProviderError);
    expect(rateLimitedAttempts).toBe(1);
    expect(sleepCalls).toBe(0);

    let defaultBody = "";
    const defaultCompletions = createModelProvider({
      protocol: "openai-completions",
      baseUrl: "https://example.test/v1",
      apiKey: "mock",
      modelId: "gpt-4o",
      fetch: (_input, init) => {
        defaultBody = typeof init?.body === "string" ? init.body : "";
        return Promise.resolve(sseResponse(['data: {"choices":[{"finish_reason":"stop"}]}\n\n']));
      },
    });
    const reasoningHistory = [
      { role: "user" as const, content: "step 1" },
      { role: "assistant" as const, content: "plain reply" },
      { role: "user" as const, content: "step 2" },
      {
        role: "assistant" as const,
        content: "",
        reasoning: "check files first",
        providerReasoning: {
          protocol: "openai-completions",
          modelId: "deepseek-reasoner",
          endpointDigest: computeEndpointDigest(
            "https://api.deepseek.com/v1",
            "openai-completions",
          ),
          blocks: [{ type: "completions_reasoning", text: "check files first" }],
        },
        toolCalls: [{ id: "c1", name: "lookup", argumentsJson: "{}" }],
      },
      { role: "tool" as const, callId: "c1", toolName: "lookup", content: "found", isError: false },
    ];
    await collectChunks(
      defaultCompletions.stream({
        system: [],
        tools: [],
        messages: reasoningHistory,
        signal: new AbortController().signal,
      }),
    );
    expect(defaultBody).not.toContain("reasoning_content");

    let deepseekBody: Record<string, unknown> = {};
    const deepseekCompletions = createModelProvider({
      protocol: "openai-completions",
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: "mock",
      modelId: "deepseek-reasoner",
      sendReasoningContent: true,
      fetch: (_input, init) => {
        const raw = typeof init?.body === "string" ? init.body : "{}";
        deepseekBody = JSON.parse(raw) as Record<string, unknown>;
        return Promise.resolve(sseResponse(['data: {"choices":[{"finish_reason":"stop"}]}\n\n']));
      },
    });
    await collectChunks(
      deepseekCompletions.stream({
        system: [],
        tools: [],
        messages: reasoningHistory,
        signal: new AbortController().signal,
      }),
    );
    const serializedMsgs = deepseekBody["messages"] as Array<Record<string, unknown>>;
    expect(serializedMsgs[1]?.["reasoning_content"]).toBe("");
    expect(serializedMsgs[3]?.["reasoning_content"]).toBe("check files first");
  });

  test("三大协议支持异步动态 apiKey 回调、重试刷新与错误透传", async () => {
    const seenSignals: AbortSignal[] = [];
    const seenAuthHeaders: string[] = [];
    let attempt = 0;

    const responsesProvider = createModelProvider({
      protocol: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      apiKey: async (signal) => {
        seenSignals.push(signal);
        return `oauth-token-${++attempt}`;
      },
      modelId: "gpt-5",
      retry: { maxRetries: 2, initialDelayMs: 10, maxDelayMs: 100, jitterRatio: 0 },
      retryInternals: { sleep: () => Promise.resolve(true) },
      fetch: (_input, init) => {
        const headers = init?.headers as Record<string, string>;
        seenAuthHeaders.push(headers["authorization"] ?? "");
        if (seenAuthHeaders.length === 1) {
          return Promise.resolve(new Response("rate limited", { status: 429 }));
        }
        return Promise.resolve(
          sseResponse([
            'data: {"type":"response.output_text.delta","delta":"ok"}\n\n',
            'data: {"type":"response.completed","response":{"status":"completed"}}\n\n',
          ]),
        );
      },
    });

    const controller = new AbortController();
    const chunks = await collectChunks(
      responsesProvider.stream({
        system: [],
        tools: [],
        messages: [{ role: "user", content: "ping" }],
        signal: controller.signal,
      }),
    );

    expect(chunks).toEqual([
      { type: "text_delta", text: "ok" },
      { type: "finish", stopReason: "stop" },
    ]);
    expect(seenSignals).toEqual([controller.signal, controller.signal]);
    expect(seenAuthHeaders).toEqual(["Bearer oauth-token-1", "Bearer oauth-token-2"]);

    let completionsAuth = "";
    const completionsProvider = createModelProvider({
      protocol: "openai-completions",
      baseUrl: "https://api.example.com/v1",
      apiKey: () => Promise.resolve("dyn-comp-key"),
      modelId: "m",
      fetch: (_input, init) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        completionsAuth = headers["authorization"] ?? "";
        return Promise.resolve(sseResponse(['data: {"choices":[{"finish_reason":"stop"}]}\n\n']));
      },
    });
    await collectChunks(
      completionsProvider.stream({
        system: [],
        tools: [],
        messages: [],
        signal: new AbortController().signal,
      }),
    );
    expect(completionsAuth).toBe("Bearer dyn-comp-key");

    let anthropicKey = "";
    const anthropicProvider = createModelProvider({
      protocol: "anthropic-messages",
      baseUrl: "https://api.example.com",
      apiKey: () => "dyn-ant-key",
      modelId: "claude",
      fetch: (_input, init) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        anthropicKey = headers["x-api-key"] ?? "";
        return Promise.resolve(
          sseResponse(['data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n']),
        );
      },
    });
    await collectChunks(
      anthropicProvider.stream({
        system: [],
        tools: [],
        messages: [],
        signal: new AbortController().signal,
      }),
    );
    expect(anthropicKey).toBe("dyn-ant-key");

    let tokenProviderCalls = 0;
    let fetchCalls = 0;
    const failingAuthProvider = createModelProvider({
      protocol: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      apiKey: () => {
        tokenProviderCalls++;
        return Promise.reject(new Error("oauth session expired"));
      },
      modelId: "gpt-5",
      retryInternals: { sleep: () => Promise.resolve(true) },
      fetch: () => {
        fetchCalls++;
        return Promise.resolve(sseResponse([]));
      },
    });

    let authErr: unknown;
    try {
      await collectChunks(
        failingAuthProvider.stream({
          system: [],
          tools: [],
          messages: [],
          signal: new AbortController().signal,
        }),
      );
    } catch (error) {
      authErr = error;
    }
    expect(authErr).toBeInstanceOf(Error);
    expect((authErr as Error).message).toBe("oauth session expired");
    expect(tokenProviderCalls).toBe(1);
    expect(fetchCalls).toBe(0);
  });
});

describe("原生服务端搜索开关（nativeWebSearch）", () => {
  test("anthropic-messages 开启 nativeWebSearch 时追加标准声明、客户端同名优先且忽略服务端搜索块", async () => {
    const capturedBodies: Record<string, unknown>[] = [];
    const mockFetch: FetchLike = (_input, init) => {
      const rawBody = typeof init?.body === "string" ? init.body : "{}";
      capturedBodies.push(JSON.parse(rawBody) as Record<string, unknown>);
      return Promise.resolve(
        sseResponse([
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":100,"cache_read_input_tokens":50,"output_tokens":0}}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"server_tool_use","id":"srv_1","name":"web_search","input":{}}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"query\\":\\"deepseek\\"}"}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"web_search_tool_result","tool_use_id":"srv_1","content":[]}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"text","text":""}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"text_delta","text":"搜索完成"}}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":12}}\n\n',
        ]),
      );
    };

    const provider = createModelProvider({
      protocol: "anthropic-messages",
      baseUrl: "http://127.0.0.1:3425",
      apiKey: "magpie",
      modelId: "qoder-cn/dfmodel",
      nativeWebSearch: true,
      fetch: mockFetch,
    });

    const acc = new StreamAccumulator();
    for await (const chunk of provider.stream({
      system: [{ text: "sys" }],
      tools: [
        {
          name: "ping",
          description: "Ping",
          inputSchema: { type: "object", properties: {} },
        },
      ],
      messages: [{ role: "user", content: "search" }],
      signal: new AbortController().signal,
    })) {
      acc.push(chunk);
    }

    const finalized = acc.finalize();
    expect(finalized.assistantText).toBe("搜索完成");
    expect(finalized.toolCalls).toHaveLength(0);
    expect(finalized.stopReason).toBe("stop");
    expect(capturedBodies[0]?.["tools"]).toEqual([
      { name: "ping", description: "Ping", input_schema: { type: "object", properties: {} } },
      { type: "web_search_20250305", name: "web_search" },
    ]);

    for await (const _chunk of provider.stream({
      system: [],
      tools: [
        {
          name: "web_search",
          description: "Custom client web search",
          inputSchema: { type: "object", properties: {} },
        },
      ],
      messages: [{ role: "user", content: "search" }],
      signal: new AbortController().signal,
    })) {
      void _chunk;
    }

    expect(capturedBodies[1]?.["tools"]).toEqual([
      {
        name: "web_search",
        description: "Custom client web search",
        input_schema: { type: "object", properties: {} },
      },
    ]);
  });

  test("openai-responses 开启 nativeWebSearch 时追加标准声明且不将 web_search_call 误判为 tool_use", async () => {
    let capturedBody: Record<string, unknown> | undefined;
    const mockFetch: FetchLike = (_input, init) => {
      const rawBody = typeof init?.body === "string" ? init.body : "{}";
      capturedBody = JSON.parse(rawBody) as Record<string, unknown>;
      return Promise.resolve(
        sseResponse([
          'data: {"type":"response.output_item.added","output_index":0,"item":{"type":"web_search_call","id":"ws_1","status":"in_progress"}}\n\n',
          'data: {"type":"response.web_search_call.completed","output_index":0,"item_id":"ws_1"}\n\n',
          'data: {"type":"response.output_text.delta","delta":"已联网获取结果"}\n\n',
          'data: {"type":"response.completed","response":{"output":[{"type":"web_search_call","id":"ws_1"},{"type":"message","role":"assistant","content":[{"type":"output_text","text":"已联网获取结果"}]}],"usage":{"input_tokens":300,"input_tokens_details":{"cached_tokens":100},"output_tokens":20}}}\n\n',
        ]),
      );
    };

    const provider = createModelProvider({
      protocol: "openai-responses",
      baseUrl: "http://127.0.0.1:3425/v1",
      apiKey: "magpie",
      modelId: "qoder-cn/dfmodel",
      nativeWebSearch: true,
      fetch: mockFetch,
    });

    const acc = new StreamAccumulator();
    for await (const chunk of provider.stream({
      system: [{ text: "sys" }],
      tools: [],
      messages: [{ role: "user", content: "search" }],
      signal: new AbortController().signal,
    })) {
      acc.push(chunk);
    }

    const finalized = acc.finalize();
    expect(finalized.assistantText).toBe("已联网获取结果");
    expect(finalized.toolCalls).toHaveLength(0);
    expect(finalized.stopReason).toBe("stop");
    expect(capturedBody?.["tools"]).toEqual([{ type: "web_search" }]);
    expect(capturedBody?.["include"]).toEqual([
      "reasoning.encrypted_content",
      "web_search_call.action.sources",
    ]);
  });

  test("anthropic-messages 解析标准与 DeepSeek 原生云端搜索/读网页 SSE 块，绝不混入本地工具且丢弃网页正文与加密块", async () => {
    const capturedBodies: Record<string, unknown>[] = [];
    let callIdx = 0;
    const mockFetch: FetchLike = (_input, init) => {
      const rawBody = typeof init?.body === "string" ? init.body : "{}";
      capturedBodies.push(JSON.parse(rawBody) as Record<string, unknown>);
      callIdx++;
      if (callIdx === 1) {
        return Promise.resolve(
          sseResponse([
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"server_tool_use","id":"srv_s1","name":"web_search","input":{}}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"query\\":\\"Bun "}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"1.4 release\\"}"}}\n\n',
            'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"web_search_tool_result","tool_use_id":"srv_s1","content":[{"type":"web_search_result","title":"Bun 1.4","url":"https://bun.sh/blog/1.4","page_age":"2 days ago","snippet":"Fast JS runtime","encrypted_content":"SECRET_CIPHER_BLOB"}]}}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"server_tool_use","id":"srv_s_empty","name":"web_search","input":{"query":"no hits"}}}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":3,"content_block":{"type":"web_search_tool_result","tool_use_id":"srv_s_empty","content":[]}}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":4,"content_block":{"type":"server_tool_use","id":"srv_f1","name":"web_fetch","input":{"url":"https://bun.sh/docs"}}}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":5,"content_block":{"type":"web_fetch_tool_result","tool_use_id":"srv_f1","content":{"type":"web_fetch_result","url":"https://bun.sh/docs","published_at":"2026-11-20","content":{"type":"document","title":"Bun Docs","source":{"type":"text","media_type":"text/plain","data":"VERY_LONG_PAGE_BODY_MUST_NOT_BE_SAVED"}}}}}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":6,"content_block":{"type":"web_search_tool_result","tool_use_id":"srv_err","content":{"type":"web_search_tool_result_error","error_code":"max_uses_exceeded"}}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":7,"delta":{"type":"text_delta","text":"综合搜索完成"}}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":30}}\n\n',
          ]),
        );
      }
      return Promise.resolve(
        sseResponse([
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"server_tool_use","id":"ds_s1","name":"deepseek_web_search","input":{"action":"search","queries":["DeepSeek R2","benchmark"]}}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"server_tool_use","id":"ds_f1","name":"deepseek_read_url","input":{"action":"open_page","url":"https://example.com/article"}}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"web_fetch_tool_result","tool_use_id":"ds_f1","content":{"type":"web_fetch_tool_result_error","error_code":"unavailable"}}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":3,"content_block":{"type":"web_search_tool_result","tool_use_id":"ds_s1","content":[{"type":"web_search_tool_result_error","error_code":"unavailable"}]}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":4,"delta":{"type":"text_delta","text":"DeepSeek 原生联网回复"}}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":20}}\n\n',
        ]),
      );
    };

    const stdProvider = createModelProvider({
      protocol: "anthropic-messages",
      baseUrl: "https://api.anthropic.com",
      apiKey: "sk-ant-test",
      modelId: "claude-sonnet-4-5",
      nativeWebSearch: true,
      nativeWebFetch: true,
      fetch: mockFetch,
    });

    const acc1 = new StreamAccumulator();
    for await (const chunk of stdProvider.stream({
      system: [{ text: "sys" }],
      tools: [],
      messages: [{ role: "user", content: "check bun" }],
      signal: new AbortController().signal,
    })) {
      acc1.push(chunk);
    }
    const turn1 = acc1.finalize();
    expect(capturedBodies[0]?.["tools"]).toEqual([
      { type: "web_search_20250305", name: "web_search" },
      { type: "web_fetch_20250910", name: "web_fetch" },
    ]);
    expect(turn1.toolCalls).toHaveLength(0);
    expect(turn1.stopReason).toBe("stop");
    expect(turn1.serverActivities).toEqual([
      {
        id: "srv_s1",
        tool: "web_search",
        phase: "completed",
        query: "Bun 1.4 release",
        resultCount: 1,
        sources: [
          {
            url: "https://bun.sh/blog/1.4",
            title: "Bun 1.4",
            pageAge: "2 days ago",
            snippet: "Fast JS runtime",
          },
        ],
      },
      {
        id: "srv_s_empty",
        tool: "web_search",
        phase: "completed",
        query: "no hits",
        resultCount: 0,
      },
      {
        id: "srv_f1",
        tool: "web_fetch",
        phase: "completed",
        url: "https://bun.sh/docs",
        sources: [
          {
            url: "https://bun.sh/docs",
            title: "Bun Docs",
            pageAge: "2026-11-20",
          },
        ],
      },
      {
        id: "srv_err",
        tool: "web_search",
        phase: "failed",
        error: "max_uses_exceeded",
      },
    ]);
    expect(JSON.stringify(turn1.serverActivities)).not.toContain("SECRET_CIPHER_BLOB");
    expect(JSON.stringify(turn1.serverActivities)).not.toContain("VERY_LONG_PAGE_BODY");

    const dsProvider = createModelProvider({
      protocol: "anthropic-messages",
      baseUrl: "http://127.0.0.1:3425",
      apiKey: "magpie",
      modelId: "deepseek-flash",
      nativeWebSearch: true,
      nativeWebFetch: true,
      nativeWebToolsDialect: "deepseek",
      fetch: mockFetch,
    });
    const acc2 = new StreamAccumulator();
    for await (const chunk of dsProvider.stream({
      system: [{ text: "sys" }],
      tools: [],
      messages: [{ role: "user", content: "ds search" }],
      signal: new AbortController().signal,
    })) {
      acc2.push(chunk);
    }
    const turn2 = acc2.finalize();
    expect(capturedBodies[1]?.["tools"]).toEqual([
      { type: "deepseek_web_search", name: "deepseek_web_search" },
      { type: "deepseek_read_url", name: "deepseek_read_url" },
    ]);
    expect(turn2.toolCalls).toHaveLength(0);
    expect(turn2.serverActivities).toEqual([
      {
        id: "ds_s1",
        tool: "web_search",
        phase: "failed",
        query: "DeepSeek R2; benchmark",
        error: "unavailable",
      },
      {
        id: "ds_f1",
        tool: "web_fetch",
        phase: "failed",
        url: "https://example.com/article",
        error: "unavailable",
      },
    ]);

    expect(() =>
      createModelProvider({
        protocol: "anthropic-messages",
        baseUrl: "https://api.anthropic.com",
        apiKey: "sk-ant-test",
        modelId: "claude-sonnet-4-5",
        nativeWebToolsDialect: "invalid" as never,
      }),
    ).toThrow(/nativeWebToolsDialect/);
  });

  test("openai-responses 按 action.type 区分 web_search 与 web_fetch，合并 include 并遵守零发射重试守卫", async () => {
    let attempts = 0;
    const mockFetch: FetchLike = () => {
      attempts++;
      return Promise.resolve(
        sseResponse([
          'data: {"type":"response.output_item.added","output_index":0,"item":{"type":"web_search_call","id":"ws_q1","status":"in_progress"}}\n\n',
          'data: {"type":"response.web_search_call.searching","output_index":0,"item_id":"ws_q1"}\n\n',
          'data: {"type":"response.web_search_call.completed","output_index":0,"item_id":"ws_q1"}\n\n',
          'data: {"type":"response.output_item.done","output_index":0,"item":{"type":"web_search_call","id":"ws_q1","status":"completed","action":{"type":"search","queries":["TypeScript 6","Bun test"],"sources":[{"url":"https://typescriptlang.org","title":"TypeScript"},{"url":"javascript:alert(1)","title":"Bad"}]}}}\n\n',
          'data: {"type":"response.output_item.added","output_index":1,"item":{"type":"web_search_call","id":"ws_p1","status":"in_progress","action":{"type":"open_page","url":"https://typescriptlang.org/docs"}}}\n\n',
          'data: {"type":"response.output_item.done","output_index":1,"item":{"type":"web_search_call","id":"ws_p1","status":"completed","action":{"type":"open_page","url":"https://typescriptlang.org/docs"}}}\n\n',
          'data: {"type":"response.output_item.done","output_index":2,"item":{"type":"web_search_call","id":"ws_fail","status":"failed","action":{"type":"search","query":"blocked"}}}\n\n',
          'data: {"type":"response.output_text.delta","delta":"OpenAI 搜索结果"}\n\n',
          'data: {"type":"response.completed","response":{"output":[{"type":"web_search_call","id":"ws_q1","status":"completed","action":{"type":"search","queries":["TypeScript 6","Bun test"],"sources":[{"url":"https://typescriptlang.org","title":"TypeScript"}]}}],"usage":{"input_tokens":120,"output_tokens":15}}}\n\n',
        ]),
      );
    };

    const provider = createModelProvider({
      protocol: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-test",
      modelId: "gpt-5",
      nativeWebSearch: true,
      fetch: mockFetch,
    });

    const acc = new StreamAccumulator();
    for await (const chunk of provider.stream({
      system: [],
      tools: [],
      messages: [{ role: "user", content: "find ts" }],
      signal: new AbortController().signal,
    })) {
      acc.push(chunk);
    }
    const turn = acc.finalize();
    expect(attempts).toBe(1);
    expect(turn.toolCalls).toHaveLength(0);
    expect(turn.stopReason).toBe("stop");
    expect(turn.serverActivities).toEqual([
      {
        id: "ws_q1",
        tool: "web_search",
        phase: "completed",
        query: "TypeScript 6; Bun test",
        sources: [{ url: "https://typescriptlang.org/", title: "TypeScript" }],
      },
      {
        id: "ws_p1",
        tool: "web_fetch",
        phase: "completed",
        url: "https://typescriptlang.org/docs",
        sources: [{ url: "https://typescriptlang.org/docs" }],
      },
      {
        id: "ws_fail",
        tool: "web_search",
        phase: "failed",
        query: "blocked",
        error: "web_search_failed",
      },
    ]);

    let retryAttempts = 0;
    const flakyAfterActivity = withPreFirstChunkRetry(
      {
        modelId: "flaky",
        async *stream() {
          retryAttempts++;
          yield {
            type: "server_tool_activity",
            activity: { id: "ws_1", tool: "web_search", phase: "started", query: "news" },
          };
          throw new ProviderError("mid-stream disconnect", {
            code: "stream_error",
            protocol: "openai-responses",
            retryable: true,
          });
        },
      },
      { maxRetries: 3, initialDelayMs: 1, maxDelayMs: 5 },
    );
    let caught: unknown;
    try {
      for await (const _chunk of flakyAfterActivity.stream({
        system: [],
        tools: [],
        messages: [],
        signal: new AbortController().signal,
      })) {
        void _chunk;
      }
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ProviderError);
    expect(retryAttempts).toBe(1);

    const dupAndIncompleteFetch: FetchLike = () =>
      Promise.resolve(
        sseResponse([
          'data: {"type":"response.web_search_call.searching","output_index":0}\n\n',
          'data: {"type":"response.incomplete","response":{"incomplete_details":{"reason":"max_output_tokens"},"output":[{"type":"web_search_call","id":"ws_late_id","status":"completed","action":{"type":"search","queries":["dedup"],"sources":[{"url":"https://dup.example.com/a"},{"url":"https://dup.example.com/a"},{"url":"https://dup.example.com/a"},{"url":"https://dup.example.com/a"},{"url":"https://dup.example.com/a"},{"url":"https://dup.example.com/a"},{"url":"https://dup.example.com/a"},{"url":"https://dup.example.com/a"},{"url":"https://dup.example.com/b","title":"Distinct B"}]}}]}}\n\n',
        ]),
      );
    const incProvider = createModelProvider({
      protocol: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-test",
      modelId: "gpt-5",
      nativeWebSearch: true,
      fetch: dupAndIncompleteFetch,
    });
    const incAcc = new StreamAccumulator();
    for await (const chunk of incProvider.stream({
      system: [],
      tools: [],
      messages: [{ role: "user", content: "dedup" }],
      signal: new AbortController().signal,
    })) {
      incAcc.push(chunk);
    }
    const incTurn = incAcc.finalize();
    expect(incTurn.serverActivities).toEqual([
      {
        id: "web_search_0",
        tool: "web_search",
        phase: "completed",
        query: "dedup",
        sources: [
          { url: "https://dup.example.com/a" },
          { url: "https://dup.example.com/b", title: "Distinct B" },
        ],
      },
    ]);
  });
});
