import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { assembleModelRuntime } from "../scripts/model-assembly.ts";
import type { LlmStreamChunk, ModelProvider, ModelStreamParams } from "../src/core/types.ts";
import { createSessionHost } from "../src/host/session-host.ts";
import type {
  ActiveModelSnapshot,
  HostEvent,
  HostPlugin,
  ModelResolver,
  SessionHostConfig,
} from "../src/host/types.ts";
import { createAnthropicProvider } from "../src/providers/anthropic.ts";
import {
  buildModelsConfigFromEnv,
  createDelegatingModelProvider,
  loadModelsConfig,
  ModelProfileRegistry,
  parseModelsConfigYaml,
} from "../src/providers/models-config.ts";
import { createOpenAiCompletionsProvider } from "../src/providers/openai-completions.ts";
import { createOpenAiResponsesProvider } from "../src/providers/openai-responses.ts";
import type { FetchLike } from "../src/providers/types.ts";
import { computeEndpointDigest } from "../src/providers/types.ts";
import { evaluatePathAccess } from "../src/runtime/path-policy.ts";
import { reconstructRequestAt } from "../src/session/projector.ts";

function makeSseResponse(lines: readonly string[], status = 200): Response {
  const encoder = new TextEncoder();
  const payload = `${lines.join("\n\n")}\n\n`;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(payload));
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { "content-type": "text/event-stream" },
  });
}

function parseRequestBodyJson(init?: RequestInit): Record<string, unknown> {
  const raw = typeof init?.body === "string" ? init.body : "{}";
  return JSON.parse(raw) as Record<string, unknown>;
}

async function expectRejectsMessage(
  promise: Promise<unknown>,
  expectedSubstring?: string,
): Promise<string> {
  try {
    await promise;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (expectedSubstring !== undefined) {
      expect(msg).toContain(expectedSubstring);
    }
    return msg;
  }
  throw new Error("Expected promise to reject, but it resolved.");
}

async function createTempWorkspace(): Promise<{
  readonly root: string;
  readonly workspaceDir: string;
  readonly sessionDir: string;
  readonly cleanup: () => Promise<void>;
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), "amadeus-model-switch-"));
  const workspaceDir = path.join(root, "workspace");
  const sessionDir = path.join(root, "session");
  return {
    root,
    workspaceDir,
    sessionDir,
    cleanup: async () => {
      await rm(root, { recursive: true, force: true });
    },
  };
}

function makeHostConfig(
  dirs: { readonly workspaceDir: string; readonly sessionDir: string },
  provider: ModelProvider,
  overrides?: Partial<SessionHostConfig>,
): SessionHostConfig {
  return {
    sessionId: "main",
    sessionDir: dirs.sessionDir,
    workspaceDir: dirs.workspaceDir,
    provider,
    prefixProvider: () => [{ text: "test system" }],
    permissionPolicy: { mode: "default", deny: [], ask: [], allow: [] },
    contextPressure: { contextWindow: 128_000, maxOutputTokens: 4_096 },
    loopGuard: { maxTotalTokens: 512_000, maxConsecutiveDuplicates: 3 },
    ...overrides,
  };
}

function createScriptedProvider(
  modelId: string,
  replies: readonly string[],
  options?: {
    readonly protocol?: "anthropic-messages" | "openai-completions" | "openai-responses";
    readonly endpointDigest?: string;
    readonly delayMs?: number;
    readonly onCall?: (params: ModelStreamParams) => void;
    readonly responseUsage?: { readonly inputTokens: number; readonly outputTokens: number };
  },
): ModelProvider {
  let index = 0;
  return {
    modelId,
    ...(options?.protocol !== undefined ? { protocol: options.protocol } : {}),
    ...(options?.endpointDigest !== undefined ? { endpointDigest: options.endpointDigest } : {}),
    async *stream(params: ModelStreamParams): AsyncGenerator<LlmStreamChunk> {
      options?.onCall?.(params);
      if (options?.delayMs && options.delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      }
      const reply = replies[Math.min(index, replies.length - 1)] ?? `reply-from-${modelId}`;
      index++;
      yield { type: "text_delta", text: reply };
      yield {
        type: "usage",
        usage: {
          uncachedInputTokens: options?.responseUsage?.inputTokens ?? 20,
          outputTokens: options?.responseUsage?.outputTokens ?? 8,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
      };
      yield { type: "finish", stopReason: "stop" };
    },
  };
}

describe("声明式模型配置解析、延迟密钥与安全保护", () => {
  test("models.yaml 解析、延迟环境引用、脱敏摘要与 reload 失败保旧目录", async () => {
    const dirs = await createTempWorkspace();
    try {
      const yamlPath = path.join(dirs.root, "models.yaml");
      const secretA = "sk-ant-super-secret-value-111111";
      const secretB = "sk-oai-super-secret-value-222222";
      await writeFile(
        yamlPath,
        [
          "default: claude-main",
          "profiles:",
          "  - id: claude-main",
          "    label: Claude Sonnet",
          "    protocol: anthropic-messages",
          "    baseUrl: https://api.anthropic.com",
          "    apiKey: ${env:TEST_ANTHROPIC_KEY}",
          "    modelId: claude-sonnet-4-5",
          "    contextWindow: 200000",
          "    maxOutputTokens: 16384",
          "    anthropicThinkingMode: budget",
          "    supportedEfforts: [off, low, high]",
          "    defaultEffort: low",
          "    thinkingBudgets:",
          "      low: 2048",
          "      high: 8192",
          "  - id: openai-deep",
          "    label: GPT-5",
          "    protocol: openai-responses",
          "    baseUrl: https://api.openai.com/v1",
          "    apiKey: ${env:TEST_OPENAI_KEY}",
          "    modelId: gpt-5",
          "    contextWindow: 256000",
          "    maxOutputTokens: 16384",
          "    supportedEfforts: [low, medium, high, xhigh]",
          "    defaultEffort: medium",
          "    nativeWebSearch: true",
        ].join("\n"),
        "utf8",
      );

      const env: Record<string, string | undefined> = {
        TEST_ANTHROPIC_KEY: secretA,
      };
      const parsed = await loadModelsConfig({ configPath: yamlPath, env });
      expect(parsed.source).toBe("file");
      expect(parsed.defaultProfileId).toBe("claude-main");
      expect(parsed.profiles).toHaveLength(2);

      const registry = new ModelProfileRegistry({
        config: parsed,
        env,
        reload: () => loadModelsConfig({ configPath: yamlPath, env }),
      });

      const summaries = registry.listProfiles();
      expect(summaries).toHaveLength(2);
      expect(summaries[0]?.apiKeyConfigured).toBe(true);
      expect(summaries[1]?.apiKeyConfigured).toBe(false);
      expect(summaries[1]?.missingEnvVars).toEqual(["TEST_OPENAI_KEY"]);
      expect(JSON.stringify(summaries)).not.toContain(secretA);

      const resolvedA = registry.resolveProfile("claude-main", "high");
      expect(resolvedA.reasoningEffort).toBe("high");
      expect(resolvedA.provider.protocol).toBe("anthropic-messages");
      expect(resolvedA.provider.endpointDigest).toBe(
        computeEndpointDigest("https://api.anthropic.com", "anthropic-messages"),
      );

      expect(() => registry.resolveProfile("openai-deep")).toThrow("TEST_OPENAI_KEY");
      expect(() => registry.resolveProfile("claude-main", "xhigh")).toThrow();

      env.TEST_OPENAI_KEY = secretB;
      const resolvedB = registry.resolveProfile("openai-deep", "xhigh");
      expect(resolvedB.reasoningEffort).toBe("xhigh");
      expect(resolvedB.profile.nativeWebSearch).toBe(true);

      await writeFile(yamlPath, "default: missing-id\nprofiles: []\n", "utf8");
      await expectRejectsMessage(registry.reloadFromDisk());
      expect(registry.listProfiles()).toHaveLength(2);
      expect(registry.getDefaultProfileId()).toBe("claude-main");
    } finally {
      await dirs.cleanup();
    }
  });

  test("未知键、非法预算、保留头冲突、非回环明文 HTTP 均被拒绝且报错不泄露原 URL/密钥", () => {
    expect(() =>
      parseModelsConfigYaml(
        [
          "default: bad",
          "profiles:",
          "  - id: bad",
          "    protocol: openai-responses",
          "    baseUrl: https://api.openai.com/v1",
          "    apiKey: sk-secret-1",
          "    modelId: gpt-5",
          "    contextWindow: 128000",
          "    maxOutputTokens: 4096",
          "    unknownField: true",
        ].join("\n"),
      ),
    ).toThrow("unknownField");

    expect(() =>
      parseModelsConfigYaml(
        [
          "default: bad",
          "profiles:",
          "  - id: bad",
          "    protocol: openai-responses",
          "    baseUrl: https://api.openai.com/v1",
          "    apiKey: sk-secret-1",
          "    modelId: gpt-5",
          "    contextWindow: 4096",
          "    maxOutputTokens: 4096",
        ].join("\n"),
      ),
    ).toThrow();

    expect(() =>
      parseModelsConfigYaml(
        [
          "default: bad",
          "profiles:",
          "  - id: bad",
          "    protocol: openai-responses",
          "    baseUrl: https://api.openai.com/v1",
          "    apiKey: sk-secret-1",
          "    modelId: gpt-5",
          "    contextWindow: 128000",
          "    maxOutputTokens: 4096",
          "    headers:",
          "      Authorization: Bearer leaked",
        ].join("\n"),
      ),
    ).toThrow();

    let caughtMessage = "";
    try {
      parseModelsConfigYaml(
        [
          "default: bad",
          "profiles:",
          "  - id: bad",
          "    protocol: openai-responses",
          "    baseUrl: http://user:secret-token-xyz@remote.example.com/v1?api_key=sk-raw",
          "    apiKey: sk-secret-1",
          "    modelId: gpt-5",
          "    contextWindow: 128000",
          "    maxOutputTokens: 4096",
        ].join("\n"),
      );
    } catch (err) {
      caughtMessage = err instanceof Error ? err.message : String(err);
    }
    expect(caughtMessage.length).toBeGreaterThan(0);
    expect(caughtMessage).not.toContain("secret-token-xyz");
    expect(caughtMessage).not.toContain("sk-raw");

    const allowedHttp = parseModelsConfigYaml(
      [
        "default: local-lan",
        "profiles:",
        "  - id: local-lan",
        "    protocol: openai-completions",
        "    baseUrl: http://192.168.1.50:8000/v1",
        "    allowInsecureHttp: true",
        "    apiKey: sk-local",
        "    modelId: qwen",
        "    contextWindow: 64000",
        "    maxOutputTokens: 4096",
      ].join("\n"),
    );
    expect(allowedHttp.profiles[0]?.allowInsecureHttp).toBe(true);
  });

  test("无 models.yaml 时无缝回退 .env 且自动纳入 AMADEUS_REASONING_EFFORT 与方言", async () => {
    const dirs = await createTempWorkspace();
    try {
      const missingPath = path.join(dirs.root, "does-not-exist.yaml");
      const env = {
        AMADEUS_PROTOCOL: "openai-responses",
        AMADEUS_BASE_URL: "https://api.openai.com/v1",
        AMADEUS_API_KEY: "sk-env-key",
        AMADEUS_MODEL: "gpt-5-mini",
        AMADEUS_CONTEXT_WINDOW: "128000",
        AMADEUS_MAX_OUTPUT_TOKENS: "8192",
        AMADEUS_REASONING_EFFORT: "high",
      };
      const loaded = await loadModelsConfig({ configPath: missingPath, env });
      expect(loaded.source).toBe("env");
      expect(loaded.profiles).toHaveLength(1);
      expect(loaded.profiles[0]?.defaultEffort).toBe("high");
      expect(loaded.profiles[0]?.supportedEfforts).toContain("high");

      const envDirect = buildModelsConfigFromEnv({
        AMADEUS_PROTOCOL: "openai-completions",
        AMADEUS_BASE_URL: "https://api.deepseek.com/v1",
        AMADEUS_API_KEY: "sk-ds",
        AMADEUS_MODEL: "deepseek-reasoner",
        AMADEUS_REASONING_DIALECT: "deepseek",
        AMADEUS_REASONING_EFFORT: "on",
      });
      expect(envDirect.profiles[0]?.reasoningDialect).toBe("deepseek");
      expect(envDirect.profiles[0]?.supportedEfforts).toEqual(["off", "on"]);
    } finally {
      await dirs.cleanup();
    }
  });

  test("PathPolicy 默认硬拒绝 models.yaml / models.yaml.* 及自定义 extraDenyPaths", async () => {
    const dirs = await createTempWorkspace();
    try {
      const defaultPath = path.join(dirs.workspaceDir, "models.yaml");
      const backupPath = path.join(dirs.workspaceDir, "models.yaml.bak");
      const tildeBackupPath = path.join(dirs.workspaceDir, "models.yaml~");
      const dashBackupPath = path.join(dirs.workspaceDir, "models.yaml-old");
      const upperPath = path.join(dirs.workspaceDir, "MODELS.YAML");
      const customPath = path.join(dirs.workspaceDir, "custom-models.yml");

      expect(evaluatePathAccess(defaultPath, "read", { allowedRoots: [dirs.workspaceDir] }).decision).toBe("deny");
      expect(evaluatePathAccess(backupPath, "write", { allowedRoots: [dirs.workspaceDir] }).decision).toBe("deny");
      expect(evaluatePathAccess(tildeBackupPath, "read", { allowedRoots: [dirs.workspaceDir] }).decision).toBe("deny");
      expect(evaluatePathAccess(dashBackupPath, "read", { allowedRoots: [dirs.workspaceDir] }).decision).toBe("deny");
      expect(evaluatePathAccess(upperPath, "read", { allowedRoots: [dirs.workspaceDir] }).decision).toBe("deny");
      expect(
        evaluatePathAccess(customPath, "read", {
          allowedRoots: [dirs.workspaceDir],
          extraDenyPaths: [customPath],
        }).decision,
      ).toBe("deny");
    } finally {
      await dirs.cleanup();
    }
  });
});

describe("三协议能力驱动 ReasoningEffort 映射、重定向防护与同源不透明推理块", () => {
  test("Anthropic Messages：budget/adaptive 映射、构造校验、同源回传与跨源跳过、错误脱敏", async () => {
    expect(() =>
      createAnthropicProvider({
        protocol: "anthropic-messages",
        baseUrl: "https://api.anthropic.com",
        apiKey: "sk-ant-bad",
        modelId: "claude-sonnet-4-5",
        maxOutputTokens: 2048,
        reasoningEffort: "high",
        thinkingMode: "budget",
        thinkingBudgets: { high: 4096 },
      }),
    ).toThrow("maxOutputTokens");

    expect(() =>
      createAnthropicProvider({
        protocol: "anthropic-messages",
        baseUrl: "https://api.anthropic.com",
        apiKey: "sk-ant-bad",
        modelId: "claude-sonnet-4-5",
        maxOutputTokens: 16384,
        temperature: 0.7,
        reasoningEffort: "high",
        thinkingMode: "budget",
      }),
    ).toThrow("temperature");

    const capturedBodies: Array<Record<string, unknown>> = [];
    const mockFetch: FetchLike = async (_url, init) => {
      capturedBodies.push(parseRequestBodyJson(init));
      return makeSseResponse([
        'data: {"type":"message_start","message":{"usage":{"input_tokens":10,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}',
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"step-1"}}',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig-abc-123"}}',
        'data: {"type":"content_block_stop","index":0}',
        'data: {"type":"content_block_start","index":1,"content_block":{"type":"redacted_thinking","data":"enc-redacted-xyz"}}',
        'data: {"type":"content_block_stop","index":1}',
        'data: {"type":"content_block_start","index":2,"content_block":{"type":"text","text":""}}',
        'data: {"type":"content_block_delta","index":2,"delta":{"type":"text_delta","text":"done"}}',
        'data: {"type":"content_block_stop","index":2}',
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}',
      ]);
    };

    const digest = computeEndpointDigest("https://api.anthropic.com", "anthropic-messages");
    const provider = createAnthropicProvider({
      protocol: "anthropic-messages",
      baseUrl: "https://api.anthropic.com",
      apiKey: "sk-ant-live-secret-999",
      modelId: "claude-opus-4-6",
      maxOutputTokens: 16384,
      thinkingMode: "adaptive",
      reasoningEffort: "high",
      fetch: mockFetch,
    });

    const signal = new AbortController().signal;
    const chunks: LlmStreamChunk[] = [];
    for await (const ch of provider.stream({
      signal,
      system: [{ text: "sys" }],
      messages: [
        { role: "user", content: "q1" },
        {
          role: "assistant",
          content: "",
          reasoning: "same-origin",
          providerReasoning: {
            protocol: "anthropic-messages",
            modelId: "claude-opus-4-6",
            endpointDigest: digest,
            blocks: [
              { type: "thinking", thinking: "prev-t", signature: "prev-sig" },
              { type: "redacted_thinking", data: "prev-redacted" },
            ],
          },
          toolCalls: [{ id: "tc1", name: "read_file", argumentsJson: '{"path":"a.txt"}' }],
        },
        { role: "tool", callId: "tc1", toolName: "read_file", content: "ok", isError: false },
        {
          role: "assistant",
          content: "",
          providerReasoning: {
            protocol: "anthropic-messages",
            modelId: "different-model",
            endpointDigest: digest,
            blocks: [{ type: "thinking", thinking: "foreign", signature: "bad-sig" }],
          },
          toolCalls: [{ id: "tc2", name: "read_file", argumentsJson: '{"path":"b.txt"}' }],
        },
        { role: "tool", callId: "tc2", toolName: "read_file", content: "ok2", isError: false },
      ],
      tools: [],
    })) {
      chunks.push(ch);
    }

    const reqBody = capturedBodies[0]!;
    expect(reqBody.thinking).toEqual({ type: "adaptive" });
    expect(reqBody.output_config).toEqual({ effort: "high" });

    const reqMessages = reqBody.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    const sameOriginAssistant = reqMessages[1]!.content;
    expect(sameOriginAssistant[0]).toEqual({
      type: "thinking",
      thinking: "prev-t",
      signature: "prev-sig",
    });
    expect(sameOriginAssistant[1]).toEqual({
      type: "redacted_thinking",
      data: "prev-redacted",
    });

    const foreignAssistant = reqMessages[3]!.content;
    expect(foreignAssistant.some((b) => b.type === "thinking")).toBe(false);

    const opaqueChunks = chunks.filter((c) => c.type === "reasoning_opaque");
    expect(opaqueChunks).toHaveLength(2);

    const secretFailFetch: FetchLike = async () =>
      new Response("upstream rejected sk-ant-live-secret-999", { status: 401 });
    const failProvider = createAnthropicProvider({
      protocol: "anthropic-messages",
      baseUrl: "https://api.anthropic.com",
      apiKey: "sk-ant-live-secret-999",
      modelId: "claude-opus-4-6",
      fetch: secretFailFetch,
    });
    const errText = await expectRejectsMessage(
      (async () => {
        for await (const _ of failProvider.stream({
          signal,
          system: [],
          messages: [{ role: "user", content: "hi" }],
          tools: [],
        })) {
          void _;
        }
      })(),
      "[REDACTED]",
    );
    expect(errText).not.toContain("sk-ant-live-secret-999");
  });

  test("OpenAI Completions：openai/deepseek 方言、DeepSeek sendReasoningContent 约束与跨源重定向拦截", async () => {
    expect(() =>
      createOpenAiCompletionsProvider({
        protocol: "openai-completions",
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: "sk-ds-1",
        modelId: "deepseek-chat",
        reasoningDialect: "deepseek",
        reasoningEffort: "on",
        sendReasoningContent: false,
      }),
    ).toThrow("sendReasoningContent");

    const bodies: Array<Record<string, unknown>> = [];
    const okFetch: FetchLike = async (_url, init) => {
      bodies.push(parseRequestBodyJson(init));
      return makeSseResponse([
        'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}',
        "data: [DONE]",
      ]);
    };

    const signal = new AbortController().signal;
    const dsProvider = createOpenAiCompletionsProvider({
      protocol: "openai-completions",
      baseUrl: "https://api.deepseek.com/v1",
      apiKey: "sk-ds-1",
      modelId: "deepseek-chat",
      reasoningDialect: "deepseek",
      reasoningEffort: "on",
      fetch: okFetch,
    });
    for await (const _ of dsProvider.stream({
      signal,
      system: [],
      messages: [{ role: "user", content: "hi" }],
      tools: [],
    })) {
      void _;
    }
    expect(bodies[0]?.thinking).toEqual({ type: "enabled" });

    const oaiProvider = createOpenAiCompletionsProvider({
      protocol: "openai-completions",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-oai-1",
      modelId: "o3-mini",
      reasoningDialect: "openai",
      reasoningEffort: "high",
      maxTokensField: "max_completion_tokens",
      maxOutputTokens: 8192,
      fetch: okFetch,
    });
    for await (const _ of oaiProvider.stream({
      signal,
      system: [],
      messages: [{ role: "user", content: "hi" }],
      tools: [],
    })) {
      void _;
    }
    expect(bodies[1]?.reasoning_effort).toBe("high");
    expect(bodies[1]?.max_completion_tokens).toBe(8192);
    expect(bodies[1]?.max_tokens).toBeUndefined();

    const redirectFetch: FetchLike = async () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://evil.example.com/steal" },
      });
    const redirProvider = createOpenAiCompletionsProvider({
      protocol: "openai-completions",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-oai-secret",
      modelId: "gpt-4o",
      fetch: redirectFetch,
    });
    await expectRejectsMessage(
      (async () => {
        for await (const _ of redirProvider.stream({
          signal,
          system: [],
          messages: [{ role: "user", content: "hi" }],
          tools: [],
        })) {
          void _;
        }
      })(),
      "cross-origin",
    );
  });

  test("OpenAI Responses：reasoning + include 加密内容捕获与同源回传", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const mockFetch: FetchLike = async (_url, init) => {
      bodies.push(parseRequestBodyJson(init));
      return makeSseResponse([
        'data: {"type":"response.output_item.done","item":{"id":"rs_1","type":"reasoning","encrypted_content":"enc_blob_123","summary":[{"type":"summary_text","text":"plan"}]}}',
        'data: {"type":"response.output_text.delta","delta":"hello"}',
        'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":12,"output_tokens":4}}}',
      ]);
    };

    const digest = computeEndpointDigest("https://api.openai.com/v1", "openai-responses");
    const provider = createOpenAiResponsesProvider({
      protocol: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-oai-resp",
      modelId: "gpt-5",
      reasoningEffort: "high",
      reasoningSummary: "auto",
      fetch: mockFetch,
    });

    const signal = new AbortController().signal;
    const chunks: LlmStreamChunk[] = [];
    for await (const ch of provider.stream({
      signal,
      system: [],
      messages: [
        { role: "user", content: "go" },
        {
          role: "assistant",
          content: "",
          providerReasoning: {
            protocol: "openai-responses",
            modelId: "gpt-5",
            endpointDigest: digest,
            blocks: [
              { id: "rs_prev", type: "reasoning", encrypted_content: "enc_prev" },
            ],
          },
          toolCalls: [{ id: "call_1", name: "read_file", argumentsJson: "{}" }],
        },
        { role: "tool", callId: "call_1", toolName: "read_file", content: "res", isError: false },
      ],
      tools: [],
    })) {
      chunks.push(ch);
    }

    expect(bodies[0]?.reasoning).toEqual({ effort: "high", summary: "auto" });
    expect(bodies[0]?.include).toEqual(["reasoning.encrypted_content"]);
    const input = bodies[0]?.input as Array<Record<string, unknown>>;
    expect(input.some((item) => item.type === "reasoning" && item.encrypted_content === "enc_prev")).toBe(
      true,
    );
    expect(chunks.some((c) => c.type === "reasoning_opaque")).toBe(true);
  });
});

describe("SessionHost 运行期热切换、同槽原子回滚、审计与缩窗放行门禁", () => {
  test("非可信通道拦截、回合边界排队生效、/effort 按最新档案求值与 request_header(change) 审计", async () => {
    const dirs = await createTempWorkspace();
    try {
      const calls: string[] = [];
      const providerA = createScriptedProvider("model-a", ["reply-a1", "reply-a2"], {
        protocol: "openai-responses",
        endpointDigest: "dig-a",
        delayMs: 40,
        onCall: () => calls.push("model-a"),
      });
      const providerB = createScriptedProvider("model-b", ["reply-b1", "reply-b2"], {
        protocol: "anthropic-messages",
        endpointDigest: "dig-b",
        onCall: () => calls.push("model-b"),
      });

      const snapshotA: ActiveModelSnapshot = {
        profileId: "prof-a",
        label: "Model A",
        modelId: "model-a",
        protocol: "openai-responses",
        endpointDigest: "dig-a",
        reasoningEffort: "low",
        supportedEfforts: ["low", "high"],
        contextWindow: 128_000,
        maxOutputTokens: 4_096,
        nativeWebSearch: false,
      };
      const snapshotB = (effort: "low" | "medium" | "high" = "medium"): ActiveModelSnapshot => ({
        profileId: "prof-b",
        label: "Model B",
        modelId: "model-b",
        protocol: "anthropic-messages",
        endpointDigest: "dig-b",
        reasoningEffort: effort,
        supportedEfforts: ["low", "medium", "high"],
        contextWindow: 200_000,
        maxOutputTokens: 8_192,
        nativeWebSearch: false,
      });

      const resolver: ModelResolver = {
        listProfiles: () => [
          {
            id: "prof-a",
            label: "Model A",
            protocol: "openai-responses",
            modelId: "model-a",
            endpointDigest: "dig-a",
            contextWindow: 128_000,
            maxOutputTokens: 4_096,
            defaultEffort: "low",
            supportedEfforts: ["low", "high"],
            nativeWebSearch: false,
            apiKeyConfigured: true,
            missingEnvVars: [],
          },
          {
            id: "prof-b",
            label: "Model B",
            protocol: "anthropic-messages",
            modelId: "model-b",
            endpointDigest: "dig-b",
            contextWindow: 200_000,
            maxOutputTokens: 8_192,
            defaultEffort: "medium",
            supportedEfforts: ["low", "medium", "high"],
            nativeWebSearch: false,
            apiKeyConfigured: true,
            missingEnvVars: [],
          },
        ],
        resolve: (profileId, effort) => {
          if (profileId === "prof-a") {
            const eff = effort ?? "low";
            if (eff !== "low" && eff !== "high") throw new Error("unsupported effort");
            return {
              activeModel: { ...snapshotA, reasoningEffort: eff },
              provider: providerA,
              contextPressure: { contextWindow: 128_000, maxOutputTokens: 4_096 },
            };
          }
          if (profileId === "prof-b") {
            const eff = effort ?? "medium";
            if (eff !== "low" && eff !== "medium" && eff !== "high") {
              throw new Error("unsupported effort");
            }
            return {
              activeModel: snapshotB(eff),
              provider: providerB,
              contextPressure: { contextWindow: 200_000, maxOutputTokens: 8_192 },
            };
          }
          throw new Error(`Unknown profile ${profileId}`);
        },
      };

      const host = createSessionHost(
        makeHostConfig(dirs, providerA, {
          initialModel: snapshotA,
          modelResolver: resolver,
        }),
      );
      const events: HostEvent[] = [];
      host.subscribe((ev) => events.push(ev));

      await host.start();

      await expectRejectsMessage(
        host.switchModel("prof-b", undefined, { channel: "telegram" }),
        "not allowed to call switchModel",
      );
      const untrustedCmd = await host.runCommand("model", "prof-b", { channel: "telegram" });
      expect(untrustedCmd.ok).toBe(false);

      const firstTurnDone = new Promise<void>((resolve) => {
        const sub = host.subscribe((ev) => {
          if (ev.type === "turn_finished") {
            sub.unsubscribe();
            resolve();
          }
        });
      });

      await host.sendMessage({ text: "turn 1", channel: "cli" });
      const switchPromise = host.switchModel("prof-b", "low");
      const effortPromise = host.setReasoningEffort("high");

      await firstTurnDone;
      const switchRes = await switchPromise;
      const effortRes = await effortPromise;

      expect(switchRes.next.profileId).toBe("prof-b");
      expect(switchRes.next.reasoningEffort).toBe("low");
      expect(effortRes.next.profileId).toBe("prof-b");
      expect(effortRes.next.reasoningEffort).toBe("high");
      expect(calls).toEqual(["model-a"]);

      const secondTurnDone = new Promise<void>((resolve) => {
        const sub = host.subscribe((ev) => {
          if (ev.type === "turn_finished") {
            sub.unsubscribe();
            resolve();
          }
        });
      });
      await host.sendMessage({ text: "turn 2", channel: "cli" });
      await secondTurnDone;

      expect(calls).toEqual(["model-a", "model-b"]);
      expect(events.filter((e) => e.type === "model_changed")).toHaveLength(2);

      const history = await host.getHistory();
      const headers = history.filter((e) => e.type === "request_header");
      expect(headers).toHaveLength(2);
      expect(headers[0]?.type === "request_header" && headers[0].reason).toBe("initial");
      expect(headers[1]?.type === "request_header" && headers[1].reason).toBe("change");
      expect(headers[1]?.type === "request_header" && headers[1].header.profileId).toBe("prof-b");
      expect(headers[1]?.type === "request_header" && headers[1].header.reasoningEffort).toBe("high");

      const lastAssistant = [...history].reverse().find((e) => e.type === "assistant_message");
      expect(lastAssistant).toBeDefined();
      const reconstructed = reconstructRequestAt(history, lastAssistant!.seq);
      expect(reconstructed.profileId).toBe("prof-b");
      expect(reconstructed.protocol).toBe("anthropic-messages");
      expect(reconstructed.reasoningEffort).toBe("high");

      await host.stop();
    } finally {
      await dirs.cleanup();
    }
  });

  test("插件协同替换失败时整笔拒绝并原子回滚，保留旧模型与旧插件", async () => {
    const dirs = await createTempWorkspace();
    try {
      const providerA = createScriptedProvider("model-a", ["ok"]);
      const providerB = createScriptedProvider("model-b", ["ok"]);
      let oldPluginActivations = 0;
      let commitHookFired = false;

      const oldPlugin: HostPlugin = {
        name: "sidecar-web",
        setup(api) {
          oldPluginActivations++;
          api.registerCommand({
            name: "sidecar",
            description: "sidecar check",
            mode: "control",
            execute: () => ({ kind: "reply", ok: true, output: "old-sidecar" }),
          });
        },
      };

      const brokenPlugin: HostPlugin = {
        name: "sidecar-web",
        setup() {
          throw new Error("boom during plugin activate");
        },
      };

      const snapshotA: ActiveModelSnapshot = {
        profileId: "prof-a",
        label: "Model A",
        modelId: "model-a",
        supportedEfforts: [],
        contextWindow: 128_000,
        maxOutputTokens: 4_096,
        nativeWebSearch: false,
      };
      const snapshotB: ActiveModelSnapshot = {
        profileId: "prof-b",
        label: "Model B",
        modelId: "model-b",
        supportedEfforts: [],
        contextWindow: 128_000,
        maxOutputTokens: 4_096,
        nativeWebSearch: true,
      };

      const host = createSessionHost(
        makeHostConfig(dirs, providerA, {
          initialModel: snapshotA,
          plugins: [oldPlugin],
          modelResolver: {
            listProfiles: () => [],
            resolve: () => ({
              activeModel: snapshotB,
              provider: providerB,
              contextPressure: { contextWindow: 128_000, maxOutputTokens: 4_096 },
            }),
          },
          onReconcileModelSwitch: (_params, api) => {
            api.replacePlugin("sidecar-web", brokenPlugin);
            api.onCommit(() => {
              commitHookFired = true;
            });
          },
        }),
      );

      await host.start();
      expect(oldPluginActivations).toBe(1);

      await expectRejectsMessage(host.switchModel("prof-b"), "boom during plugin activate");
      expect(host.getState().activeModel.profileId).toBe("prof-a");
      expect(commitHookFired).toBe(false);
      expect(oldPluginActivations).toBe(2);

      const cmdRes = await host.runCommand("sidecar");
      expect(cmdRes.ok).toBe(true);
      expect(cmdRes.output).toBe("old-sidecar");

      await host.stop();
    } finally {
      await dirs.cleanup();
    }
  });

  test("大窗口切小窗口超预算时 Fail-Closed 拒绝发送且保留历史", async () => {
    const dirs = await createTempWorkspace();
    try {
      let smallModelCalled = false;
      const bigProvider = createScriptedProvider("big-model", ["A".repeat(90_000)], {
        responseUsage: { inputTokens: 200, outputTokens: 22_000 },
      });
      const smallProvider = createScriptedProvider("small-model", ["should-not-run"], {
        onCall: () => {
          smallModelCalled = true;
        },
      });

      const bigSnapshot: ActiveModelSnapshot = {
        profileId: "big",
        label: "Big",
        modelId: "big-model",
        supportedEfforts: [],
        contextWindow: 200_000,
        maxOutputTokens: 4_096,
        nativeWebSearch: false,
      };
      const smallSnapshot: ActiveModelSnapshot = {
        profileId: "small",
        label: "Small",
        modelId: "small-model",
        supportedEfforts: [],
        contextWindow: 24_000,
        maxOutputTokens: 4_096,
        nativeWebSearch: false,
      };

      const host = createSessionHost(
        makeHostConfig(dirs, bigProvider, {
          initialModel: bigSnapshot,
          contextPressure: { contextWindow: 200_000, maxOutputTokens: 4_096 },
          modelResolver: {
            listProfiles: () => [],
            resolve: () => ({
              activeModel: smallSnapshot,
              provider: smallProvider,
              contextPressure: {
                contextWindow: 24_000,
                maxOutputTokens: 4_096,
                outputReserveBuffer: 2_000,
              },
            }),
          },
        }),
      );

      await host.start();
      const firstDone = new Promise<void>((resolve) => {
        const sub = host.subscribe((ev) => {
          if (ev.type === "turn_finished") {
            sub.unsubscribe();
            resolve();
          }
        });
      });
      await host.sendMessage({ text: "fill context", channel: "cli" });
      await firstDone;

      await host.switchModel("small");

      const secondOutcome = new Promise<{ outcome: string; error?: string }>((resolve) => {
        const sub = host.subscribe((ev) => {
          if (ev.type === "turn_finished") {
            sub.unsubscribe();
            resolve({
              outcome: ev.outcome,
              ...(ev.error !== undefined ? { error: ev.error } : {}),
            });
          }
        });
      });
      await host.sendMessage({ text: "hello on tiny window", channel: "cli" });
      const res = await secondOutcome;

      expect(res.outcome).toBe("failed");
      expect(res.error).toContain("/compact");
      expect(smallModelCalled).toBe(false);

      const history = await host.getHistory();
      expect(history.some((e) => e.type === "assistant_message")).toBe(true);
      expect(
        history.some((e) => e.type === "user_message" && e.content === "hello on tiny window"),
      ).toBe(false);
      await host.stop();

      const coldHost = createSessionHost(
        makeHostConfig(dirs, smallProvider, {
          initialModel: smallSnapshot,
          contextPressure: {
            contextWindow: 24_000,
            maxOutputTokens: 4_096,
            outputReserveBuffer: 2_000,
          },
        }),
      );
      await coldHost.start();
      const coldOutcome = new Promise<{ outcome: string; error?: string }>((resolve) => {
        const sub = coldHost.subscribe((ev) => {
          if (ev.type === "turn_finished") {
            sub.unsubscribe();
            resolve({
              outcome: ev.outcome,
              ...(ev.error !== undefined ? { error: ev.error } : {}),
            });
          }
        });
      });
      await coldHost.sendMessage({ text: "after cold restart tiny window", channel: "cli" });
      const coldRes = await coldOutcome;
      expect(coldRes.outcome).toBe("failed");
      expect(coldRes.error).toContain("/compact");
      expect(smallModelCalled).toBe(false);
      await coldHost.stop();
    } finally {
      await dirs.cleanup();
    }
  });

  test("安全回归：短密钥与 SSE 错误码脱敏、Completions 异源推理不外传、插件在途命令替换自身防死锁与禁用期 ds-web-tools 重绑", async () => {
    const dirs = await createTempWorkspace();
    try {
      const shortKey = "k9!";
      const escapedHeaderSecret = 'hdr"with\\slash';
      const signal = new AbortController().signal;
      const leakFetch: FetchLike = async () =>
        makeSseResponse([
          `data: {"type":"error","error":{"type":"secret_${shortKey}_type","message":"bad key ${shortKey}"}}`,
        ]);
      const antShort = createAnthropicProvider({
        protocol: "anthropic-messages",
        baseUrl: "https://api.anthropic.com",
        apiKey: shortKey,
        headers: { "X-Custom-Auth": escapedHeaderSecret },
        modelId: "claude-sonnet-4-5",
        fetch: leakFetch,
      });
      const antErr = await expectRejectsMessage(
        (async () => {
          for await (const _ of antShort.stream({
            signal,
            system: [],
            messages: [{ role: "user", content: "hi" }],
            tools: [],
          })) {
            void _;
          }
        })(),
        "[REDACTED]",
      );
      expect(antErr).not.toContain(shortKey);

      const jsonEscapeProvider = createAnthropicProvider({
        protocol: "anthropic-messages",
        baseUrl: "https://api.anthropic.com",
        apiKey: shortKey,
        headers: { "X-Custom-Auth": escapedHeaderSecret },
        modelId: "claude-sonnet-4-5",
        fetch: async () =>
          new Response(JSON.stringify({ error: { message: `rejected ${escapedHeaderSecret}` } }), {
            status: 401,
          }),
      });
      const jsonEscapeErr = await expectRejectsMessage(
        (async () => {
          for await (const _ of jsonEscapeProvider.stream({
            signal,
            system: [],
            messages: [{ role: "user", content: "hi" }],
            tools: [],
          })) {
            void _;
          }
        })(),
        "[REDACTED]",
      );
      expect(jsonEscapeErr).not.toContain("hdr");
      expect(jsonEscapeErr).not.toContain("slash");

      const capturedCompBodies: Array<Record<string, unknown>> = [];
      const compProvider = createOpenAiCompletionsProvider({
        protocol: "openai-completions",
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: "sk-ds-same",
        modelId: "deepseek-reasoner",
        sendReasoningContent: true,
        fetch: async (_url, init) => {
          capturedCompBodies.push(parseRequestBodyJson(init));
          return makeSseResponse([
            'data: {"choices":[{"delta":{"reasoning_content":"native-ds-r","content":"ok"},"finish_reason":"stop"}]}',
            "data: [DONE]",
          ]);
        },
      });
      const compChunks: LlmStreamChunk[] = [];
      for await (const ch of compProvider.stream({
        signal,
        system: [],
        messages: [
          { role: "user", content: "hi" },
          {
            role: "assistant",
            content: "prev",
            reasoning: "FOREIGN_SECRET_REASONING",
            providerReasoning: {
              protocol: "anthropic-messages",
              modelId: "claude-opus-4-6",
              endpointDigest: "other-digest",
              blocks: [{ type: "thinking", thinking: "foreign", signature: "sig" }],
            },
          },
          {
            role: "assistant",
            content: "legacy-no-origin",
            reasoning: "LEGACY_UNATTRIBUTED_REASONING",
          },
          { role: "user", content: "next" },
        ],
        tools: [],
      })) {
        compChunks.push(ch);
      }
      const compMsgs = capturedCompBodies[0]?.messages as Array<Record<string, unknown>>;
      expect(compMsgs[1]?.reasoning_content).toBe("");
      expect(compMsgs[2]?.reasoning_content).toBe("");
      expect(compChunks.some((c) => c.type === "reasoning_opaque")).toBe(true);

      const respDefaultBodies: Array<Record<string, unknown>> = [];
      const respDefaultProvider = createOpenAiResponsesProvider({
        protocol: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-oai-def",
        modelId: "gpt-5",
        fetch: async (_url, init) => {
          respDefaultBodies.push(parseRequestBodyJson(init));
          return makeSseResponse([
            'data: {"type":"response.output_text.delta","delta":"ok"}',
            'data: {"type":"response.completed","response":{"status":"completed"}}',
          ]);
        },
      });
      for await (const _ of respDefaultProvider.stream({
        signal,
        system: [],
        messages: [{ role: "user", content: "hi" }],
        tools: [],
      })) {
        void _;
      }
      expect(respDefaultBodies[0]?.include).toEqual(["reasoning.encrypted_content"]);

      const providerA = createScriptedProvider("m-a", ["ok"]);
      const providerB = createScriptedProvider("m-b", ["ok"]);
      const selfSwitchPlugin: HostPlugin = {
        name: "self-switcher",
        setup(api) {
          api.registerCommand({
            name: "selfswitch",
            description: "trigger model switch inside plugin command",
            mode: "control",
            execute: async (_args, ctx) => {
              await ctx.switchModel("prof-b");
              return { kind: "reply", ok: true, output: "done" };
            },
          });
        },
      };
      const deadlockHost = createSessionHost(
        makeHostConfig(dirs, providerA, {
          plugins: [selfSwitchPlugin],
          modelResolver: {
            listProfiles: () => [],
            resolve: () => ({
              activeModel: {
                profileId: "prof-b",
                label: "B",
                modelId: "m-b",
                supportedEfforts: [],
                contextWindow: 128_000,
                maxOutputTokens: 4_096,
                nativeWebSearch: true,
              },
              provider: providerB,
              contextPressure: { contextWindow: 128_000, maxOutputTokens: 4_096 },
            }),
          },
          onReconcileModelSwitch: (_p, api) => {
            api.replacePlugin("self-switcher", selfSwitchPlugin);
          },
        }),
      );
      await deadlockHost.start();
      const selfRes = await deadlockHost.runCommand("selfswitch");
      expect(selfRes.ok).toBe(false);
      expect(selfRes.output).toContain("in-flight command");
      await deadlockHost.stop();

      const yamlPath = path.join(dirs.root, "models-disabled-ds.yaml");
      await writeFile(
        yamlPath,
        [
          "default: no-native",
          "profiles:",
          "  - id: no-native",
          "    protocol: openai-responses",
          "    baseUrl: https://api.openai.com/v1",
          "    apiKey: sk-1",
          "    modelId: gpt-5-a",
          "    contextWindow: 128000",
          "    maxOutputTokens: 4096",
          "    nativeWebSearch: false",
          "  - id: with-native",
          "    protocol: openai-responses",
          "    baseUrl: https://api.openai.com/v1",
          "    apiKey: sk-2",
          "    modelId: gpt-5-b",
          "    contextWindow: 128000",
          "    maxOutputTokens: 4096",
          "    nativeWebSearch: true",
        ].join("\n"),
        "utf8",
      );
      const rt = await assembleModelRuntime({
        configPath: yamlPath,
        dsWeb: { enabled: true, apiKey: "ds-k", conflictPolicy: "yield_to_native" },
      });
      const dsHost = createSessionHost(
        makeHostConfig(dirs, rt.initialProvider, {
          sessionDir: path.join(dirs.root, "session-ds"),
          initialModel: rt.initialModel,
          modelResolver: rt.modelResolver,
          onReconcileModelSwitch: rt.onReconcileModelSwitch,
          plugins: [rt.dsWebBundle.plugin],
          disabledPlugins: ["ds-web-tools"],
        }),
      );
      await dsHost.start();
      await dsHost.switchModel("with-native");
      await dsHost.setPluginEnabled("ds-web-tools", true);
      expect(dsHost.getState().tools.some((t) => t.name === "ds_web_search")).toBe(false);
      await dsHost.stop();
    } finally {
      await dirs.cleanup();
    }
  });
});

describe("装配层协同：Mind 代理跟随/固定覆写、ds-web-tools 避让重绑与偏好回退", () => {
  test("createDelegatingModelProvider 跟随活跃提供方，assembleModelRuntime 正确处理偏好恢复、Mind 代理与 ds-web-tools 协同", async () => {
    const dirs = await createTempWorkspace();
    try {
      const yamlPath = path.join(dirs.root, "models.yaml");
      await writeFile(
        yamlPath,
        [
          "default: alpha",
          "profiles:",
          "  - id: alpha",
          "    label: Alpha",
          "    protocol: openai-responses",
          "    baseUrl: https://api.openai.com/v1",
          "    apiKey: sk-alpha",
          "    modelId: gpt-5-alpha",
          "    contextWindow: 128000",
          "    maxOutputTokens: 4096",
          "    supportedEfforts: [low, high]",
          "    defaultEffort: low",
          "    nativeWebSearch: false",
          "  - id: beta",
          "    label: Beta Native",
          "    protocol: openai-responses",
          "    baseUrl: https://api.openai.com/v1",
          "    apiKey: sk-beta",
          "    modelId: gpt-5-beta",
          "    contextWindow: 200000",
          "    maxOutputTokens: 8192",
          "    supportedEfforts: [medium, high]",
          "    defaultEffort: medium",
          "    nativeWebSearch: true",
        ].join("\n"),
        "utf8",
      );

      let currentProvider = createScriptedProvider("p1", ["r1"]);
      const delegate = createDelegatingModelProvider(() => currentProvider);
      expect(delegate.modelId).toBe("p1");
      currentProvider = createScriptedProvider("p2", ["r2"]);
      expect(delegate.modelId).toBe("p2");

      const runtimeFallback = await assembleModelRuntime({
        configPath: yamlPath,
        preferredProfileId: "removed-profile",
        preferredEffort: "xhigh",
        dsWeb: {
          enabled: true,
          apiKey: "ds-key",
          conflictPolicy: "yield_to_native",
        },
      });
      expect(runtimeFallback.initialModel.profileId).toBe("alpha");
      expect(runtimeFallback.initialModel.reasoningEffort).toBe("low");
      expect(runtimeFallback.mindModelProvider.modelId).toBe("gpt-5-alpha");

      const host = createSessionHost(
        makeHostConfig(dirs, runtimeFallback.initialProvider, {
          initialModel: runtimeFallback.initialModel,
          modelResolver: runtimeFallback.modelResolver,
          onReconcileModelSwitch: runtimeFallback.onReconcileModelSwitch,
          plugins: [runtimeFallback.dsWebBundle.plugin],
        }),
      );
      await host.start();
      expect(host.getState().tools.some((t) => t.name === "ds_web_search")).toBe(true);

      await host.switchModel("beta", "high");
      expect(host.getState().activeModel.profileId).toBe("beta");
      expect(host.getState().activeModel.reasoningEffort).toBe("high");
      expect(host.getState().tools.some((t) => t.name === "ds_web_search")).toBe(false);
      expect(runtimeFallback.mindModelProvider.modelId).toBe("gpt-5-beta");

      await host.switchModel("alpha");
      expect(host.getState().tools.some((t) => t.name === "ds_web_search")).toBe(true);
      expect(runtimeFallback.mindModelProvider.modelId).toBe("gpt-5-alpha");
      await host.stop();

      const runtimeFixedMind = await assembleModelRuntime({
        configPath: yamlPath,
        preferredProfileId: "beta",
        preferredEffort: "high",
        mindFixedProfileId: "alpha",
        dsWeb: {
          enabled: false,
          apiKey: "",
          conflictPolicy: "yield_to_native",
        },
      });
      expect(runtimeFixedMind.initialModel.profileId).toBe("beta");
      expect(runtimeFixedMind.initialModel.reasoningEffort).toBe("high");
      expect(runtimeFixedMind.mindModelProvider.modelId).toBe("gpt-5-alpha");
    } finally {
      await dirs.cleanup();
    }
  });

  test("models.yaml 校验 nativeWebFetch 与 nativeWebToolsDialect 并在切换时协同避让 ds_web_fetch", async () => {
    const dirs = await createTempWorkspace();
    try {
      expect(() =>
        parseModelsConfigYaml(
          [
            "profiles:",
            "  - id: bad-dialect",
            "    protocol: anthropic-messages",
            "    baseUrl: https://api.anthropic.com",
            "    apiKey: sk-test",
            "    modelId: claude-sonnet-4-5",
            "    contextWindow: 200000",
            "    maxOutputTokens: 4096",
            "    nativeWebToolsDialect: unknown",
          ].join("\n"),
        ),
      ).toThrow(/nativeWebToolsDialect/);

      expect(() =>
        parseModelsConfigYaml(
          [
            "profiles:",
            "  - id: bad-fetch-proto",
            "    protocol: openai-responses",
            "    baseUrl: https://api.openai.com/v1",
            "    apiKey: sk-test",
            "    modelId: gpt-5",
            "    contextWindow: 200000",
            "    maxOutputTokens: 4096",
            "    nativeWebFetch: true",
          ].join("\n"),
        ),
      ).toThrow(/nativeWebFetch/);

      const yamlPath = path.join(dirs.root, "models-ds-native.yaml");
      await writeFile(
        yamlPath,
        [
          "default: plain",
          "profiles:",
          "  - id: plain",
          "    protocol: anthropic-messages",
          "    baseUrl: https://api.anthropic.com",
          "    apiKey: sk-plain",
          "    modelId: claude-plain",
          "    contextWindow: 200000",
          "    maxOutputTokens: 4096",
          "  - id: ds-native",
          "    protocol: anthropic-messages",
          "    baseUrl: http://127.0.0.1:3425",
          "    apiKey: sk-ds",
          "    modelId: deepseek-flash",
          "    contextWindow: 128000",
          "    maxOutputTokens: 4096",
          "    nativeWebSearch: true",
          "    nativeWebFetch: true",
          "    nativeWebToolsDialect: deepseek",
        ].join("\n"),
        "utf8",
      );

      const runtime = await assembleModelRuntime({
        configPath: yamlPath,
        dsWeb: {
          enabled: true,
          apiKey: "ds-key",
          conflictPolicy: "yield_to_native",
        },
      });
      const host = createSessionHost(
        makeHostConfig(dirs, runtime.initialProvider, {
          initialModel: runtime.initialModel,
          modelResolver: runtime.modelResolver,
          onReconcileModelSwitch: runtime.onReconcileModelSwitch,
          plugins: [runtime.dsWebBundle.plugin],
        }),
      );
      await host.start();
      expect(host.getState().tools.some((t) => t.name === "ds_web_search")).toBe(true);
      expect(host.getState().tools.some((t) => t.name === "ds_web_fetch")).toBe(true);

      await host.switchModel("ds-native");
      expect(host.getState().activeModel.nativeWebSearch).toBe(true);
      expect(host.getState().activeModel.nativeWebFetch).toBe(true);
      expect(host.getState().tools.some((t) => t.name === "ds_web_search")).toBe(false);
      expect(host.getState().tools.some((t) => t.name === "ds_web_fetch")).toBe(false);

      await host.switchModel("plain");
      expect(host.getState().tools.some((t) => t.name === "ds_web_search")).toBe(true);
      expect(host.getState().tools.some((t) => t.name === "ds_web_fetch")).toBe(true);
      await host.stop();
    } finally {
      await dirs.cleanup();
    }
  });
});
