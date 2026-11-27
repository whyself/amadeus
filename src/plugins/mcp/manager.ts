import { createHash, randomBytes } from "node:crypto";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { FetchLike } from "../../providers/types.ts";
import type { ToolReturnValue } from "../../runtime/types.ts";
import {
  assertSafeHttpEndpoint,
  formatMcpError,
  isLoopbackHost,
  publicToolName,
  sanitizeMcpInstructionText,
  scrubSubprocessEnv,
  SecretRedactor,
  validateServerId,
  wrapUntrustedMcpContent,
} from "./naming.ts";
import { McpAuthRequiredError, McpOAuthController, MemoryMcpTokenStore } from "./oauth.ts";
import { adaptCallToolResult, DEFAULT_MAX_RAW_MCP_OUTPUT_CHARS } from "./result-adapter.ts";
import { MAX_CONFIG_INSTRUCTION_CHARS } from "./types.ts";
import type {
  IndexedMcpTool,
  McpManagerOptions,
  McpPromptSummary,
  McpResourceSummary,
  McpServerConfig,
  McpServerDefaultPolicy,
  McpServerStatus,
  McpServerView,
  McpTokenStore,
  McpToolAnnotations,
} from "./types.ts";

const DEFAULT_CONNECT_TIMEOUT_MS = 20_000;
const DEFAULT_TOOL_CALL_TIMEOUT_MS = 60_000;
const DEFAULT_RECONNECT_MAX_ATTEMPTS = 3;
const DEFAULT_RECONNECT_INITIAL_DELAY_MS = 1_500;
const DEFAULT_RECONNECT_MAX_DELAY_MS = 15_000;
const DEFAULT_MAX_INSTRUCTION_CHARS = 2_000;
const DEFAULT_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_TOOLS = 500;
const MAX_SINGLE_TOOL_SCHEMA_BYTES = 64 * 1024;
const CLOSE_STEP_TIMEOUT_MS = 2_000;
const DEFAULT_SEARCH_LIMIT = 100;
const MAX_SEARCH_LIMIT = 200;
const HANDSHAKE_TRANSIENT_RETRY_DELAY_MS = 300;
const MAX_LIST_PAGES = 20;
const SENSITIVE_HEADER_RE = /auth|token|key|secret|pass|cookie|credential/i;

export interface ExpectedMcpToolTarget {
  readonly serverId: string;
  readonly rawName: string;
  readonly connectionGeneration: number;
  readonly schemaDigest: string;
}

interface IndexedSearchDoc {
  readonly tool: IndexedMcpTool;
  readonly nameLower: string;
  readonly rawLower: string;
  readonly nameFreq: ReadonlyMap<string, number>;
  readonly serverFreq: ReadonlyMap<string, number>;
  readonly descFreq: ReadonlyMap<string, number>;
  readonly paramFreq: ReadonlyMap<string, number>;
  readonly docLength: number;
}

interface ManagedServerEntry {
  readonly config: McpServerConfig;
  readonly configuredInstructionsRaw: string | undefined;
  enabled: boolean;
  status: McpServerStatus;
  client: Client | null;
  transport: Transport | null;
  oauth: McpOAuthController | null;
  generation: number;
  publishedGeneration: number | null;
  listGeneration: number;
  activeConnectController: AbortController | null;
  lifecycleChain: Promise<void>;
  tools: Map<string, IndexedMcpTool>;
  prompts: McpPromptSummary[];
  resourceSupported: boolean;
  promptSupported: boolean;
  serverVersion: string | undefined;
  instructions: string | undefined;
  lastError: string | undefined;
  lastFatalError: string | undefined;
  reconnectAttempts: number;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  manualDisconnect: boolean;
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  );
}

function isUnauthorizedLike(error: unknown): boolean {
  if (isSseLimitError(error)) {
    return false;
  }
  if (error instanceof McpAuthRequiredError || error instanceof UnauthorizedError) {
    return true;
  }
  if (error instanceof StreamableHTTPError && error.code === 401) {
    return true;
  }
  if (error instanceof Error && /\b401\b|unauthorized/i.test(error.message)) {
    return true;
  }
  return false;
}

class McpSseLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpSseLimitError";
  }
}

function isSseLimitError(error: unknown): boolean {
  if (error instanceof McpSseLimitError) {
    return true;
  }
  const msg = error instanceof Error ? error.message : String(error);
  return /MCP SSE event from "[^"]+" exceeded \d+ bytes limit/i.test(msg);
}

function isTransientConnectError(error: unknown): boolean {
  if (isAbortError(error) || isUnauthorizedLike(error) || isSseLimitError(error)) {
    return false;
  }
  if (error instanceof StreamableHTTPError) {
    return error.code !== undefined && (error.code >= 500 || error.code === 429 || error.code === 408);
  }
  const msg = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  return /econnreset|econnrefused|etimedout|epipe|eai_again|enotfound|socket connection was closed unexpectedly|fetch failed|network error|connection reset|terminated/i.test(
    msg,
  );
}

function waitWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function settleWithTimeout(work: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      work.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

function tokenizeSearchText(text: string): string[] {
  const splitCamel = text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
  const rawMatches = splitCamel.toLowerCase().match(/[a-z0-9]+|[\u4e00-\u9fff]+/g);
  if (!rawMatches) return [];
  const out: string[] = [];
  for (const seg of rawMatches) {
    out.push(seg);
    if (/^[\u4e00-\u9fff]+$/.test(seg) && seg.length > 2) {
      for (let i = 0; i < seg.length - 1; i++) {
        out.push(seg.slice(i, i + 2));
      }
    }
  }
  return out;
}

function extractSchemaPropertyTokens(schema: Readonly<Record<string, unknown>>): string[] {
  const props = schema["properties"];
  if (typeof props !== "object" || props === null || Array.isArray(props)) {
    return [];
  }
  const tokens: string[] = [];
  for (const key of Object.keys(props as Record<string, unknown>)) {
    tokens.push(...tokenizeSearchText(key));
  }
  return tokens;
}

function buildTokenFreqMap(tokens: readonly string[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const token of tokens) {
    map.set(token, (map.get(token) ?? 0) + 1);
  }
  return map;
}

function countFuzzyTokenHits(freqMap: ReadonlyMap<string, number>, term: string): number {
  const exact = freqMap.get(term) ?? 0;
  if (exact > 0 || term.length < 3) return exact;
  let partial = 0;
  for (const [token, count] of freqMap) {
    if (token.startsWith(term) || (token.length >= 4 && term.startsWith(token))) {
      partial += count * 0.65;
    }
  }
  return partial;
}

function normalizeAnnotations(
  raw:
    | {
        readonly title?: string | undefined;
        readonly readOnlyHint?: boolean | undefined;
        readonly destructiveHint?: boolean | undefined;
        readonly idempotentHint?: boolean | undefined;
        readonly openWorldHint?: boolean | undefined;
      }
    | undefined,
): McpToolAnnotations | undefined {
  if (!raw) return undefined;
  const out: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  } = {};
  if (raw.title !== undefined) out.title = raw.title;
  if (raw.readOnlyHint !== undefined) out.readOnlyHint = raw.readOnlyHint;
  if (raw.destructiveHint !== undefined) out.destructiveHint = raw.destructiveHint;
  if (raw.idempotentHint !== undefined) out.idempotentHint = raw.idempotentHint;
  if (raw.openWorldHint !== undefined) out.openWorldHint = raw.openWorldHint;
  return Object.keys(out).length > 0 ? out : undefined;
}

function shouldIncludeTool(spec: McpServerConfig, rawName: string): boolean {
  if (spec.excludeTools && spec.excludeTools.includes(rawName)) {
    return false;
  }
  if (spec.includeTools && spec.includeTools.length > 0) {
    return spec.includeTools.includes(rawName);
  }
  return true;
}

function computeToolSchemaDigest(params: {
  readonly serverId: string;
  readonly rawName: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly annotations?: McpToolAnnotations;
  readonly taskRequired?: boolean;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        s: params.serverId,
        r: params.rawName,
        i: params.inputSchema,
        a: params.annotations ?? null,
        t: params.taskRequired === true,
      }),
    )
    .digest("hex")
    .slice(0, 16);
}

function truncateInstructionText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let cut = maxChars;
  const code = text.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    cut--;
  }
  return `${text.slice(0, cut)}\n...[instructions truncated at ${maxChars} chars]`;
}

function normalizeInstructionSource(
  raw: string | undefined,
  redactor: SecretRedactor,
): string | undefined {
  if (!raw) return undefined;
  const redactedRaw = redactor.redact(raw);
  const sanitized = sanitizeMcpInstructionText(redactedRaw);
  const cleaned = sanitizeMcpInstructionText(redactor.redact(sanitized));
  return cleaned.length > 0 ? cleaned : undefined;
}

function normalizeInstructionKey(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function splitInstructionParagraphs(text: string): string[] {
  const blocks: string[] = [];
  let current: string[] = [];
  let activeFenceChar: "`" | "~" | null = null;
  let activeFenceLen = 0;

  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const ch = marker[0] as "`" | "~";
      if (activeFenceChar === null) {
        activeFenceChar = ch;
        activeFenceLen = marker.length;
      } else if (ch === activeFenceChar && marker.length >= activeFenceLen && trimmed === marker) {
        activeFenceChar = null;
        activeFenceLen = 0;
      }
      current.push(line);
      continue;
    }

    if (activeFenceChar === null && trimmed.length === 0) {
      if (current.length > 0) {
        blocks.push(current.join("\n").trim());
        current = [];
      }
      continue;
    }
    current.push(line);
  }
  if (current.length > 0) {
    blocks.push(current.join("\n").trim());
  }
  return blocks.filter((b) => b.length > 0);
}

function isFenceMarkerLine(line: string): boolean {
  return /^(?:```|~~~)/.test(line.trim());
}

function filterDuplicateRemoteParagraphs(configured: string, remote: string): string {
  const configuredParagraphKeys = new Set<string>();
  const configuredLineKeys = new Set<string>();
  for (const para of splitInstructionParagraphs(configured)) {
    configuredParagraphKeys.add(normalizeInstructionKey(para));
  }
  for (const line of configured.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || isFenceMarkerLine(trimmed)) continue;
    configuredLineKeys.add(normalizeInstructionKey(trimmed));
  }

  const keptRemote: string[] = [];
  for (const para of splitInstructionParagraphs(remote)) {
    const paraKey = normalizeInstructionKey(para);
    if (configuredParagraphKeys.has(paraKey)) {
      continue;
    }
    const isSingleNonFenceLine = !para.includes("\n") && !isFenceMarkerLine(para);
    if (isSingleNonFenceLine && configuredLineKeys.has(paraKey)) {
      continue;
    }
    keptRemote.push(para);
  }
  return keptRemote.join("\n\n");
}

function combineServerInstructions(
  configuredRaw: string | undefined,
  remoteRaw: string | undefined,
  maxChars: number,
  redactor: SecretRedactor,
): string | undefined {
  const configured = normalizeInstructionSource(configuredRaw, redactor);
  const remote = normalizeInstructionSource(remoteRaw, redactor);
  if (!configured && !remote) return undefined;
  if (configured && !remote) return truncateInstructionText(configured, maxChars);
  if (!configured && remote) return truncateInstructionText(remote, maxChars);

  const dedupedRemote = filterDuplicateRemoteParagraphs(configured!, remote!);
  if (dedupedRemote.length === 0) {
    return truncateInstructionText(configured!, maxChars);
  }
  const merged = sanitizeMcpInstructionText(redactor.redact(`${configured!}\n\n${dedupedRemote}`));
  if (merged.length <= maxChars) {
    return merged;
  }
  return truncateInstructionText(merged, maxChars);
}

function capTextBounded(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let cut = maxChars;
  const code = text.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    cut--;
  }
  return `${text.slice(0, cut)}\n...[MCP output capped at ${maxChars} chars; omitted ${text.length - cut} chars]`;
}

function withSignalTimeout(timeoutMs: number, signals: readonly (AbortSignal | undefined)[]): AbortSignal {
  const active: AbortSignal[] = [AbortSignal.timeout(timeoutMs)];
  for (const sig of signals) {
    if (sig) active.push(sig);
  }
  return active.length === 1 ? active[0]! : AbortSignal.any(active);
}

const MAX_SCHEMA_REDACT_DEPTH = 16;

function redactSchemaValue(value: unknown, redactor: SecretRedactor, depth = 0): unknown {
  if (depth > MAX_SCHEMA_REDACT_DEPTH) {
    throw new Error(
      `MCP tool inputSchema exceeded maximum nesting depth (${MAX_SCHEMA_REDACT_DEPTH}).`,
    );
  }
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === "string") {
    return redactor.redact(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSchemaValue(item, redactor, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      Object.defineProperty(out, redactor.redact(key), {
        value: redactSchemaValue(val, redactor, depth + 1),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return out;
  }
  return value;
}

function createBoundedSseTransform(
  maxEventBytes: number,
  serverId: string,
): TransformStream<Uint8Array, Uint8Array> {
  let currentEventBytes = 0;
  let lineEmpty = true;
  let pendingCr = false;

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      for (let i = 0; i < chunk.byteLength; i++) {
        const b = chunk[i]!;
        if (b === 0x0a) {
          if (pendingCr) {
            pendingCr = false;
            if (!lineEmpty || currentEventBytes > 0) {
              currentEventBytes++;
            }
          } else if (lineEmpty) {
            currentEventBytes = 0;
            continue;
          } else {
            lineEmpty = true;
            currentEventBytes++;
          }
        } else if (b === 0x0d) {
          if (pendingCr || lineEmpty) {
            currentEventBytes = 0;
            lineEmpty = true;
            pendingCr = true;
            continue;
          }
          lineEmpty = true;
          pendingCr = true;
          currentEventBytes++;
        } else {
          pendingCr = false;
          lineEmpty = false;
          currentEventBytes++;
        }

        if (currentEventBytes > maxEventBytes) {
          controller.error(
            new McpSseLimitError(
              `MCP SSE event from "${serverId}" exceeded ${maxEventBytes} bytes limit.`,
            ),
          );
          return;
        }
      }
      controller.enqueue(chunk);
    },
  });
}

function createBoundedFetch(
  baseFetch: FetchLike,
  serverOrigin: string,
  allowLoopbackHttp: boolean,
  maxResponseBytes: number,
  serverId: string,
): FetchLike {
  return async (input, init) => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = assertSafeHttpEndpoint(rawUrl, {
      allowLoopbackHttp,
      label: `MCP HTTP request for "${serverId}"`,
    });
    if (parsed.origin !== serverOrigin) {
      throw new Error(
        `Blocked cross-origin MCP HTTP request for "${serverId}" to "${parsed.origin}".`,
      );
    }

    const res = await baseFetch(input, { ...init, redirect: "error" });
    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    const isSse = res.ok && contentType.includes("text/event-stream");
    if (!isSse) {
      const contentLength = res.headers.get("content-length");
      if (contentLength !== null) {
        const len = Number(contentLength);
        if (Number.isFinite(len) && len > maxResponseBytes) {
          await res.body?.cancel().catch(() => undefined);
          throw new Error(
            `MCP HTTP response from "${serverId}" exceeded ${maxResponseBytes} bytes limit.`,
          );
        }
      }
    }

    if (!res.body) {
      return res;
    }
    if (isSse) {
      const boundedStream = res.body.pipeThrough(
        createBoundedSseTransform(maxResponseBytes, serverId),
      );
      return new Response(boundedStream, {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      });
    }

    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        total += next.value.byteLength;
        if (total > maxResponseBytes) {
          await reader.cancel().catch(() => undefined);
          throw new Error(
            `MCP HTTP response from "${serverId}" exceeded ${maxResponseBytes} bytes limit.`,
          );
        }
        chunks.push(next.value);
      }
    } finally {
      reader.releaseLock();
    }

    const combined = Buffer.concat(chunks);
    return new Response(combined, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
  };
}

export class McpClientManager {
  readonly instanceId: string = randomBytes(8).toString("hex");
  private readonly servers = new Map<string, ManagedServerEntry>();
  private readonly tokenStore: McpTokenStore;
  private readonly fetchImpl: FetchLike;
  private readonly redactor: SecretRedactor;
  private readonly now: () => number;
  private readonly maxResponseBytes: number;
  private readonly maxTotalTools: number;
  private catalogVersion = 0;
  private cachedSearchVersion = -1;
  private cachedSearchDocs: readonly IndexedSearchDoc[] = [];
  private disposed = false;

  constructor(private readonly options: McpManagerOptions) {
    this.tokenStore = options.tokenStore ?? new MemoryMcpTokenStore();
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.redactor = new SecretRedactor(options.initialRedactedSecrets);
    this.now = options.now ?? (() => Date.now());
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.maxTotalTools = options.maxTotalTools ?? DEFAULT_MAX_TOTAL_TOOLS;

    const seen = new Set<string>();
    for (const spec of options.servers) {
      validateServerId(spec.id);
      if (spec.alwaysLoad === true) {
        throw new Error(
          `MCP server "${spec.id}" sets alwaysLoad: true, which is disabled until SessionHost supports versioned dynamic tool registration.`,
        );
      }
      if (seen.has(spec.id)) {
        throw new Error(`Duplicate MCP server id "${spec.id}".`);
      }
      seen.add(spec.id);

      let configuredInstructionsRaw: string | undefined;
      if (spec.instructions !== undefined) {
        if (typeof spec.instructions !== "string") {
          throw new Error(`MCP server "${spec.id}" instructions must be a string.`);
        }
        const cleaned = sanitizeMcpInstructionText(spec.instructions);
        if (cleaned.length > MAX_CONFIG_INSTRUCTION_CHARS) {
          throw new Error(
            `MCP server "${spec.id}" instructions length (${cleaned.length}) exceeds maximum (${MAX_CONFIG_INSTRUCTION_CHARS} chars).`,
          );
        }
        if (cleaned.length > 0) {
          configuredInstructionsRaw = cleaned;
        }
      }

      if (spec.transport === "streamable-http") {
        const parsedUrl = new URL(spec.url);
        const hasSensitiveHeader =
          spec.headers !== undefined &&
          Object.keys(spec.headers).some((name) => SENSITIVE_HEADER_RE.test(name));
        const requiresTransportSecurity =
          spec.auth?.type === "bearer" || spec.auth?.type === "oauth" || hasSensitiveHeader;
        assertSafeHttpEndpoint(spec.url, {
          allowLoopbackHttp: !requiresTransportSecurity || isLoopbackHost(parsedUrl.hostname),
          label: `MCP server "${spec.id}" url`,
        });

        if (spec.auth?.type === "bearer") {
          this.redactor.add(spec.auth.token);
        } else if (spec.auth?.type === "oauth") {
          this.redactor.add(spec.auth.clientSecret);
        }
        if (spec.headers) {
          for (const [headerName, headerValue] of Object.entries(spec.headers)) {
            if (SENSITIVE_HEADER_RE.test(headerName)) {
              this.redactor.add(headerValue);
            }
          }
        }
      } else if (spec.env) {
        for (const [envKey, envVal] of Object.entries(spec.env)) {
          if (SENSITIVE_HEADER_RE.test(envKey)) {
            this.redactor.add(envVal);
          }
        }
      }

      const oauth =
        spec.transport === "streamable-http" && spec.auth?.type === "oauth"
          ? new McpOAuthController({
              serverId: spec.id,
              serverUrl: spec.url,
              config: spec.auth,
              tokenStore: this.tokenStore,
              ...(options.oauthInteraction ? { interaction: options.oauthInteraction } : {}),
              fetch: this.fetchImpl,
              redactor: this.redactor,
              now: this.now,
              ...(options.sleep ? { sleep: options.sleep } : {}),
            })
          : null;

      const enabled = spec.enabled !== false;
      this.servers.set(spec.id, {
        config: spec,
        configuredInstructionsRaw,
        enabled,
        status: enabled ? "disconnected" : "disabled",
        client: null,
        transport: null,
        oauth,
        generation: 0,
        publishedGeneration: null,
        listGeneration: 0,
        activeConnectController: null,
        lifecycleChain: Promise.resolve(),
        tools: new Map(),
        prompts: [],
        resourceSupported: false,
        promptSupported: false,
        serverVersion: undefined,
        instructions: undefined,
        lastError: undefined,
        lastFatalError: undefined,
        reconnectAttempts: 0,
        reconnectTimer: null,
        manualDisconnect: false,
      });
    }
  }

  private reportError(source: string, error: unknown): void {
    try {
      const sanitized =
        error instanceof Error
          ? new Error(formatMcpError(error, this.redactor))
          : new Error(formatMcpError(error, this.redactor));
      this.options.onError?.(source, sanitized);
    } catch {
      void 0;
    }
  }

  redactText(text: string): string {
    return this.redactor.redact(text);
  }

  private bumpCatalogVersion(): void {
    this.catalogVersion++;
  }

  private enqueueLifecycle<T>(entry: ManagedServerEntry, work: () => Promise<T>): Promise<T> {
    const task = entry.lifecycleChain.then(work);
    entry.lifecycleChain = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private setStatus(entry: ManagedServerEntry, next: McpServerStatus, error?: string): void {
    const prev = entry.status;
    entry.status = next;
    if (next !== "connected") {
      entry.publishedGeneration = null;
    }
    entry.lastError = error !== undefined ? this.redactor.redact(error) : undefined;
    if (prev !== next && (prev === "connected" || next === "connected")) {
      this.bumpCatalogVersion();
    }
    if (prev === next && error === undefined) return;
    try {
      this.options.onStatusChange?.({
        serverId: entry.config.id,
        prev,
        next,
        ...(entry.lastError !== undefined ? { error: entry.lastError } : {}),
      });
    } catch (cbError) {
      this.reportError(`mcp:status:${entry.config.id}`, cbError);
    }
  }

  private toView(entry: ManagedServerEntry): McpServerView {
    return {
      id: entry.config.id,
      transport: entry.config.transport,
      enabled: entry.enabled,
      alwaysLoad: false,
      defaultPolicy: entry.config.defaultPolicy ?? "ask",
      trustReadOnlyHint: entry.config.trustReadOnlyHint === true,
      status: entry.status,
      toolCount: entry.tools.size,
      resourceSupported: entry.resourceSupported,
      promptSupported: entry.promptSupported,
      ...(entry.serverVersion !== undefined ? { serverVersion: entry.serverVersion } : {}),
      ...(entry.instructions !== undefined ? { instructions: entry.instructions } : {}),
      ...(entry.lastError !== undefined ? { lastError: entry.lastError } : {}),
    };
  }

  private isEntryPublished(entry: ManagedServerEntry): boolean {
    return (
      entry.status === "connected" &&
      entry.client !== null &&
      entry.publishedGeneration !== null &&
      entry.publishedGeneration === entry.generation
    );
  }

  getServerInstructions(serverId: string): string | undefined {
    const entry = this.servers.get(serverId);
    if (!entry || !this.isEntryPublished(entry)) return undefined;
    return entry.instructions;
  }

  getServerConfig(serverId: string): McpServerConfig | undefined {
    return this.servers.get(serverId)?.config;
  }

  getServerView(serverId: string): McpServerView | undefined {
    const entry = this.servers.get(serverId);
    return entry ? this.toView(entry) : undefined;
  }

  getServerConnectionGeneration(serverId: string): number | undefined {
    const entry = this.servers.get(serverId);
    if (!entry || !this.isEntryPublished(entry)) return undefined;
    return entry.publishedGeneration ?? undefined;
  }

  listServers(): readonly McpServerView[] {
    return [...this.servers.values()]
      .sort((a, b) => (a.config.id < b.config.id ? -1 : a.config.id > b.config.id ? 1 : 0))
      .map((entry) => this.toView(entry));
  }

  listAllTools(serverId?: string): readonly IndexedMcpTool[] {
    const out: IndexedMcpTool[] = [];
    for (const entry of this.servers.values()) {
      if (serverId !== undefined && entry.config.id !== serverId) continue;
      if (!this.isEntryPublished(entry)) continue;
      if (entry.config.defaultPolicy === "deny") continue;
      for (const tool of entry.tools.values()) {
        out.push(tool);
      }
    }
    return out.sort((a, b) =>
      a.qualifiedName < b.qualifiedName ? -1 : a.qualifiedName > b.qualifiedName ? 1 : 0,
    );
  }

  getTool(qualifiedName: string): IndexedMcpTool | undefined {
    for (const entry of this.servers.values()) {
      if (!this.isEntryPublished(entry)) continue;
      const hit = entry.tools.get(qualifiedName);
      if (hit) return hit;
    }
    return undefined;
  }

  private getSearchDocs(serverId?: string): readonly IndexedSearchDoc[] {
    if (this.cachedSearchVersion !== this.catalogVersion) {
      const allTools = this.listAllTools();
      this.cachedSearchDocs = allTools.map((tool) => {
        const nameTokens = tokenizeSearchText(tool.rawName);
        const serverTokens = tokenizeSearchText(tool.serverId);
        const descTokens = tokenizeSearchText(tool.description);
        const paramTokens = extractSchemaPropertyTokens(tool.inputSchema);
        return {
          tool,
          nameLower: tool.qualifiedName.toLowerCase(),
          rawLower: tool.rawName.toLowerCase(),
          nameFreq: buildTokenFreqMap(nameTokens),
          serverFreq: buildTokenFreqMap(serverTokens),
          descFreq: buildTokenFreqMap(descTokens),
          paramFreq: buildTokenFreqMap(paramTokens),
          docLength: nameTokens.length * 3 + descTokens.length + paramTokens.length,
        };
      });
      this.cachedSearchVersion = this.catalogVersion;
    }
    if (serverId === undefined) return this.cachedSearchDocs;
    return this.cachedSearchDocs.filter((doc) => doc.tool.serverId === serverId);
  }

  searchTools(
    query: string,
    options?: { readonly server?: string; readonly limit?: number },
  ): readonly IndexedMcpTool[] {
    const limit = Math.max(1, Math.min(options?.limit ?? DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT));
    const docs = this.getSearchDocs(options?.server);
    const trimmedRaw = query.trim();
    const trimmed = trimmedRaw.toLowerCase();
    if (trimmed.length === 0) {
      return docs.slice(0, limit).map((d) => d.tool);
    }

    const queryTerms = [...new Set(tokenizeSearchText(trimmedRaw))];
    if (queryTerms.length === 0) {
      return [];
    }

    const docCount = docs.length;
    const avgDocLength =
      docCount > 0 ? docs.reduce((sum, d) => sum + d.docLength, 0) / docCount : 1;
    const termDf = new Map<string, number>();
    for (const term of queryTerms) {
      let df = 0;
      for (const doc of docs) {
        if (
          countFuzzyTokenHits(doc.nameFreq, term) > 0 ||
          countFuzzyTokenHits(doc.serverFreq, term) > 0 ||
          countFuzzyTokenHits(doc.descFreq, term) > 0 ||
          countFuzzyTokenHits(doc.paramFreq, term) > 0
        ) {
          df++;
        }
      }
      termDf.set(term, df);
    }

    const k1 = 1.2;
    const b = 0.75;
    const scored = docs
      .map((doc) => {
        let bm25 = 0;
        let matchedTerms = 0;
        let matchedNonGenericTerms = 0;
        for (const term of queryTerms) {
          const tfName = countFuzzyTokenHits(doc.nameFreq, term);
          const tfServer = countFuzzyTokenHits(doc.serverFreq, term);
          const tfDesc = countFuzzyTokenHits(doc.descFreq, term);
          const tfParam = countFuzzyTokenHits(doc.paramFreq, term);
          const weightedTf = tfName * 4 + tfServer * 1.5 + tfDesc * 1.2 + tfParam * 0.8;
          if (weightedTf <= 0) continue;

          matchedTerms++;
          const df = termDf.get(term) ?? 1;
          if (docCount < 4 || df / docCount <= 0.35) {
            matchedNonGenericTerms++;
          }
          const idf = Math.log(1 + (docCount - df + 0.5) / (df + 0.5));
          const norm = 1 - b + b * (doc.docLength / Math.max(1, avgDocLength));
          bm25 += idf * ((weightedTf * (k1 + 1)) / (weightedTf + k1 * norm));
        }

        let exactBonus = 0;
        if (doc.nameLower === trimmed || doc.rawLower === trimmed) {
          exactBonus = 100;
        } else if (doc.rawLower.includes(trimmed) || doc.nameLower.includes(trimmed)) {
          exactBonus = 12;
        }

        const coverageBoost =
          queryTerms.length > 1 && matchedTerms > 0
            ? 1 + (matchedTerms / queryTerms.length) * 0.5
            : 1;
        const score = bm25 * coverageBoost + exactBonus;
        return {
          tool: doc.tool,
          score,
          matchedTerms,
          matchedNonGenericTerms,
          hasExactHit: exactBonus > 0,
        };
      })
      .filter((item) => item.score > 0);

    if (scored.length === 0) {
      return [];
    }

    const hasStrongSpecificHit =
      queryTerms.length > 1 &&
      scored.some((item) => item.matchedNonGenericTerms > 0 || item.hasExactHit);
    const filtered = hasStrongSpecificHit
      ? scored.filter(
          (item) =>
            item.hasExactHit ||
            item.matchedNonGenericTerms > 0 ||
            item.matchedTerms >= queryTerms.length,
        )
      : scored;

    filtered.sort((a, bItem) =>
      bItem.score !== a.score
        ? bItem.score - a.score
        : a.tool.qualifiedName < bItem.tool.qualifiedName
          ? -1
          : a.tool.qualifiedName > bItem.tool.qualifiedName
            ? 1
            : 0,
    );

    return filtered.slice(0, limit).map((item) => item.tool);
  }

  getServerPolicy(serverId: string): {
    readonly defaultPolicy: McpServerDefaultPolicy;
    readonly trustReadOnlyHint: boolean;
  } {
    const entry = this.servers.get(serverId);
    return {
      defaultPolicy: entry?.config.defaultPolicy ?? "ask",
      trustReadOnlyHint: entry?.config.trustReadOnlyHint === true,
    };
  }

  private clearReconnectTimer(entry: ManagedServerEntry): void {
    if (entry.reconnectTimer !== null) {
      clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = null;
    }
  }

  private async closeConnection(entry: ManagedServerEntry): Promise<void> {
    const client = entry.client;
    const transport = entry.transport;
    entry.client = null;
    entry.transport = null;
    entry.publishedGeneration = null;

    try {
      if (transport instanceof StreamableHTTPClientTransport) {
        await settleWithTimeout(transport.terminateSession(), CLOSE_STEP_TIMEOUT_MS);
      }
    } finally {
      if (client) {
        await settleWithTimeout(client.close(), CLOSE_STEP_TIMEOUT_MS);
      }
      if (transport) {
        await settleWithTimeout(transport.close(), CLOSE_STEP_TIMEOUT_MS);
      }
    }
  }

  private assertGlobalToolUniqueness(
    serverId: string,
    nextMap: ReadonlyMap<string, IndexedMcpTool>,
  ): void {
    for (const [otherId, otherEntry] of this.servers) {
      if (otherId === serverId || otherEntry.status !== "connected") continue;
      for (const qualifiedName of nextMap.keys()) {
        if (otherEntry.tools.has(qualifiedName)) {
          throw new Error(
            `MCP tool name collision: "${qualifiedName}" from server "${serverId}" conflicts with server "${otherId}".`,
          );
        }
      }
    }
  }

  private async discoverToolsForClient(
    entry: ManagedServerEntry,
    client: Client,
    connectionGeneration: number,
    signal: AbortSignal,
  ): Promise<Map<string, IndexedMcpTool>> {
    const caps = client.getServerCapabilities();
    if (!caps?.tools) {
      return new Map();
    }

    const nextMap = new Map<string, IndexedMcpTool>();
    let cursor: string | undefined;
    let reachedEnd = false;

    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const response = await client.listTools(
        cursor !== undefined ? { cursor } : undefined,
        { signal },
      );
      for (const tool of response.tools) {
        if (!shouldIncludeTool(entry.config, tool.name)) {
          continue;
        }
        if (nextMap.size >= this.maxTotalTools) {
          throw new Error(
            `MCP server "${entry.config.id}" exceeded maximum tool limit (${this.maxTotalTools}).`,
          );
        }
        const qualifiedName = publicToolName(entry.config.id, tool.name);
        if (nextMap.has(qualifiedName)) {
          throw new Error(
            `MCP server "${entry.config.id}" returned duplicate tool "${tool.name}" (${qualifiedName}).`,
          );
        }
        const rawSchemaJson = JSON.stringify(tool.inputSchema);
        if (Buffer.byteLength(rawSchemaJson, "utf8") > MAX_SINGLE_TOOL_SCHEMA_BYTES) {
          throw new Error(
            `MCP tool "${qualifiedName}" inputSchema exceeded ${MAX_SINGLE_TOOL_SCHEMA_BYTES} bytes limit.`,
          );
        }
        const sanitizedSchema = redactSchemaValue(tool.inputSchema, this.redactor) as Readonly<
          Record<string, unknown>
        >;
        const annotations = normalizeAnnotations(tool.annotations);
        const taskRequired = tool.execution?.taskSupport === "required";
        const schemaDigest = computeToolSchemaDigest({
          serverId: entry.config.id,
          rawName: tool.name,
          inputSchema: sanitizedSchema,
          ...(annotations ? { annotations } : {}),
          taskRequired,
        });
        nextMap.set(qualifiedName, {
          qualifiedName,
          serverId: entry.config.id,
          rawName: tool.name,
          description: this.redactor.redact(tool.description ?? ""),
          inputSchema: sanitizedSchema,
          schemaDigest,
          connectionGeneration,
          ...(annotations ? { annotations } : {}),
          ...(taskRequired ? { taskRequired: true } : {}),
        });
      }
      if (!response.nextCursor) {
        reachedEnd = true;
        break;
      }
      cursor = response.nextCursor;
    }

    if (!reachedEnd) {
      throw new Error(
        `MCP server "${entry.config.id}" tools/list pagination exceeded ${MAX_LIST_PAGES} pages.`,
      );
    }

    this.assertGlobalToolUniqueness(entry.config.id, nextMap);
    return nextMap;
  }

  private scheduleReconnect(entry: ManagedServerEntry): void {
    if (this.disposed || !entry.enabled || entry.manualDisconnect) return;
    if (entry.status === "auth_required") return;
    const reconnectCfg = entry.config.reconnect;
    if (reconnectCfg?.enabled === false) return;

    const maxAttempts = reconnectCfg?.maxAttempts ?? DEFAULT_RECONNECT_MAX_ATTEMPTS;
    if (entry.reconnectAttempts >= maxAttempts) {
      return;
    }

    this.clearReconnectTimer(entry);
    const initialDelay = reconnectCfg?.initialDelayMs ?? DEFAULT_RECONNECT_INITIAL_DELAY_MS;
    const maxDelay = reconnectCfg?.maxDelayMs ?? DEFAULT_RECONNECT_MAX_DELAY_MS;
    const delay = Math.min(maxDelay, initialDelay * 2 ** entry.reconnectAttempts);
    entry.reconnectAttempts++;

    const gen = entry.generation;
    entry.reconnectTimer = setTimeout(() => {
      entry.reconnectTimer = null;
      if (this.disposed || !entry.enabled || entry.generation !== gen) return;
      void this.connectServer(entry.config.id).catch((err) => {
        this.reportError(`mcp:reconnect:${entry.config.id}`, err);
      });
    }, delay);
  }

  private createTransport(entry: ManagedServerEntry): Transport {
    const spec = entry.config;
    const baseHeaders: Record<string, string> = {};
    let activeFetch: FetchLike = this.fetchImpl;
    const env =
      spec.transport === "stdio"
        ? scrubSubprocessEnv(this.options.parentEnv ?? {}, spec.env)
        : {};

    if (spec.transport === "streamable-http") {
      const parsedUrl = new URL(spec.url);
      const allowLoopbackHttp =
        parsedUrl.protocol === "http:" && isLoopbackHost(parsedUrl.hostname);
      if (spec.headers) {
        for (const [k, v] of Object.entries(spec.headers)) {
          baseHeaders[k] = v;
        }
      }
      if (spec.auth?.type === "bearer") {
        baseHeaders["Authorization"] = `Bearer ${spec.auth.token}`;
      } else if (entry.oauth) {
        activeFetch = entry.oauth.createAuthorizedFetch();
      }
      activeFetch = createBoundedFetch(
        activeFetch,
        parsedUrl.origin,
        allowLoopbackHttp,
        this.maxResponseBytes,
        spec.id,
      );
    }

    if (this.options.transportFactory) {
      return this.options.transportFactory(spec, {
        fetch: activeFetch,
        headers: baseHeaders,
        env,
      });
    }

    if (spec.transport === "stdio") {
      return new StdioClientTransport({
        command: spec.command,
        ...(spec.args ? { args: [...spec.args] } : {}),
        env,
        ...(spec.cwd !== undefined ? { cwd: spec.cwd } : {}),
        stderr: "pipe",
      });
    }

    return new StreamableHTTPClientTransport(new URL(spec.url), {
      requestInit: { headers: baseHeaders },
      fetch: activeFetch,
    });
  }

  async start(signal?: AbortSignal): Promise<readonly McpServerView[]> {
    if (this.disposed) {
      throw new Error("McpClientManager has been disposed.");
    }
    const targets = [...this.servers.values()].filter((entry) => entry.enabled);
    await Promise.all(
      targets.map((entry) =>
        this.connectServer(entry.config.id, signal).catch((error) => {
          this.reportError(`mcp:start:${entry.config.id}`, error);
          return this.toView(entry);
        }),
      ),
    );
    return this.listServers();
  }

  connectServer(serverId: string, signal?: AbortSignal): Promise<McpServerView> {
    if (this.disposed) {
      return Promise.reject(new Error("McpClientManager has been disposed."));
    }
    const entry = this.servers.get(serverId);
    if (!entry) {
      return Promise.reject(new Error(`Unknown MCP server "${serverId}".`));
    }
    if (!entry.enabled) {
      return Promise.resolve(this.toView(entry));
    }

    const gen = ++entry.generation;
    if (entry.publishedGeneration !== null) {
      entry.publishedGeneration = null;
      this.bumpCatalogVersion();
    }
    entry.activeConnectController?.abort();
    const genController = new AbortController();
    entry.activeConnectController = genController;
    this.clearReconnectTimer(entry);
    entry.manualDisconnect = false;

    return this.enqueueLifecycle(entry, async (): Promise<McpServerView> => {
      if (this.disposed || entry.generation !== gen || !entry.enabled) {
        return this.toView(entry);
      }

      await this.closeConnection(entry);
      if (this.disposed || entry.generation !== gen || !entry.enabled) {
        return this.toView(entry);
      }

      this.setStatus(entry, "connecting");

      const connectTimeout = entry.config.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
      const connectSignal = withSignalTimeout(connectTimeout, [signal, genController.signal]);

      if (entry.oauth) {
        try {
          await entry.oauth.getAccessToken({ signal: connectSignal });
        } catch (authError) {
          if (entry.generation !== gen || this.disposed) {
            return this.toView(entry);
          }
          const detail = formatMcpError(authError, this.redactor);
          if (authError instanceof McpAuthRequiredError) {
            this.setStatus(entry, "auth_required", detail);
            return this.toView(entry);
          }
          this.setStatus(entry, "error", detail);
          return this.toView(entry);
        }
      }

      const maxHandshakeAttempts = entry.config.transport === "streamable-http" ? 2 : 1;
      const sleepFn = this.options.sleep ?? waitWithSignal;
      let lastConnectError: unknown;
      let lastStderrLines: string[] = [];

      for (let attempt = 1; attempt <= maxHandshakeAttempts; attempt++) {
        if (entry.generation !== gen || this.disposed) {
          return this.toView(entry);
        }

        const transport = this.createTransport(entry);
        const client = new Client(
          { name: "amadeus", version: "0.1.0" },
          {
            capabilities: {},
            listChanged: {
              tools: {
                autoRefresh: false,
                debounceMs: 100,
                onChanged: (error) => {
                  if (this.disposed || entry.generation !== gen || entry.client !== client) return;
                  if (error) {
                    this.reportError(`mcp:list_changed:${serverId}`, error);
                    return;
                  }
                  void this.refreshTools(serverId).catch((refreshErr) => {
                    this.reportError(`mcp:refresh_tools:${serverId}`, refreshErr);
                  });
                },
              },
            },
          },
        );

        const stderrLines: string[] = [];
        let handshakeCompleted = false;
        let fatalTransportError: Error | null = null;
        entry.lastFatalError = undefined;
        if (transport instanceof StdioClientTransport && transport.stderr) {
          transport.stderr.on("data", (chunk: Uint8Array | string) => {
            const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
            const trimmed = this.redactor.redact(text).trim();
            if (trimmed.length > 0) {
              stderrLines.push(trimmed);
              if (stderrLines.length > 20) stderrLines.shift();
            }
          });
        }

        transport.onclose = () => {
          if (this.disposed || entry.generation !== gen) return;
          if (entry.lastFatalError !== undefined) {
            return;
          }
          if (entry.status === "connected") {
            entry.publishedGeneration = null;
            entry.tools.clear();
            entry.prompts = [];
            entry.instructions = undefined;
            this.bumpCatalogVersion();
            this.setStatus(entry, "disconnected", "Connection closed.");
            this.options.onToolsChanged?.(serverId);
            this.scheduleReconnect(entry);
          }
        };

        transport.onerror = (transportError) => {
          if (this.disposed || entry.generation !== gen) return;
          const msg = formatMcpError(transportError, this.redactor);
          if (isSseLimitError(transportError)) {
            fatalTransportError = new McpSseLimitError(msg);
            entry.lastFatalError = msg;
            if (handshakeCompleted) {
              entry.publishedGeneration = null;
              entry.tools.clear();
              entry.prompts = [];
              entry.instructions = undefined;
              this.bumpCatalogVersion();
              this.setStatus(entry, "error", msg);
              this.options.onToolsChanged?.(serverId);
              this.reportError(`mcp:transport:${serverId}`, fatalTransportError);
            }
            void transport.close().catch(() => undefined);
            return;
          }
          if (isUnauthorizedLike(transportError)) {
            this.setStatus(entry, "auth_required", msg);
            return;
          }
          if (!handshakeCompleted) {
            return;
          }
          this.reportError(`mcp:transport:${serverId}`, new Error(msg));
        };

        entry.client = client;
        entry.transport = transport;

        try {
          await client.connect(transport, { signal: connectSignal });
          if (entry.generation !== gen || this.disposed) {
            await this.closeConnection(entry);
            return this.toView(entry);
          }

          const discoveredTools = await this.discoverToolsForClient(
            entry,
            client,
            gen,
            connectSignal,
          );

          if (entry.generation !== gen || this.disposed) {
            await this.closeConnection(entry);
            return this.toView(entry);
          }

          const serverInfo = client.getServerVersion();
          const caps = client.getServerCapabilities();
          entry.tools = discoveredTools;
          entry.prompts = [];
          entry.resourceSupported = caps?.resources !== undefined;
          entry.promptSupported = caps?.prompts !== undefined;
          entry.serverVersion = serverInfo
            ? this.redactor.redact(`${serverInfo.name}@${serverInfo.version}`)
            : undefined;
          entry.instructions = combineServerInstructions(
            entry.configuredInstructionsRaw,
            client.getInstructions(),
            this.options.maxInstructionChars ?? DEFAULT_MAX_INSTRUCTION_CHARS,
            this.redactor,
          );
          entry.reconnectAttempts = 0;
          entry.listGeneration++;
          entry.publishedGeneration = gen;
          handshakeCompleted = true;
          this.bumpCatalogVersion();

          this.setStatus(entry, "connected");
          this.options.onToolsChanged?.(serverId);
          return this.toView(entry);
        } catch (error) {
          lastConnectError = fatalTransportError ?? error;
          lastStderrLines = stderrLines;
          if (entry.generation !== gen || this.disposed) {
            await this.closeConnection(entry);
            return this.toView(entry);
          }
          await this.closeConnection(entry);
          if (
            attempt < maxHandshakeAttempts &&
            !connectSignal.aborted &&
            isTransientConnectError(error)
          ) {
            try {
              await sleepFn(HANDSHAKE_TRANSIENT_RETRY_DELAY_MS, connectSignal);
            } catch (sleepError) {
              lastConnectError = sleepError;
              break;
            }
            continue;
          }
          break;
        }
      }

      if (entry.generation !== gen || this.disposed) {
        return this.toView(entry);
      }
      entry.tools.clear();
      entry.prompts = [];
      entry.instructions = undefined;
      this.bumpCatalogVersion();
      const baseDetail = formatMcpError(lastConnectError, this.redactor);
      const stderrTail =
        lastStderrLines.length > 0 ? ` | stderr: ${lastStderrLines.slice(-3).join(" / ")}` : "";
      const fullDetail = `${baseDetail}${stderrTail}`;
      if (isUnauthorizedLike(lastConnectError)) {
        this.setStatus(entry, "auth_required", fullDetail);
      } else if (isAbortError(lastConnectError) && signal?.aborted) {
        this.setStatus(entry, "disconnected", "Connection aborted.");
      } else {
        this.setStatus(entry, "error", fullDetail);
        this.scheduleReconnect(entry);
      }
      return this.toView(entry);
    });
  }

  async refreshTools(serverId: string, signal?: AbortSignal): Promise<readonly IndexedMcpTool[]> {
    const entry = this.servers.get(serverId);
    if (!entry || !this.isEntryPublished(entry) || !entry.client || entry.publishedGeneration === null) {
      return [];
    }
    const gen = entry.publishedGeneration;
    const listGen = ++entry.listGeneration;
    const client = entry.client;
    const timeoutMs = entry.config.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    const nextTools = await this.discoverToolsForClient(
      entry,
      client,
      gen,
      withSignalTimeout(timeoutMs, [signal]),
    );
    if (
      this.disposed ||
      entry.generation !== gen ||
      entry.publishedGeneration !== gen ||
      entry.listGeneration !== listGen ||
      entry.client !== client
    ) {
      return this.listAllTools(serverId);
    }
    entry.tools = nextTools;
    this.bumpCatalogVersion();
    this.options.onToolsChanged?.(serverId);
    return this.listAllTools(serverId);
  }

  disconnectServer(serverId: string): Promise<McpServerView> {
    const entry = this.servers.get(serverId);
    if (!entry) {
      return Promise.reject(new Error(`Unknown MCP server "${serverId}".`));
    }
    entry.manualDisconnect = true;
    const gen = ++entry.generation;
    if (entry.publishedGeneration !== null) {
      entry.publishedGeneration = null;
      this.bumpCatalogVersion();
    }
    entry.activeConnectController?.abort();
    entry.activeConnectController = null;
    this.clearReconnectTimer(entry);

    return this.enqueueLifecycle(entry, async (): Promise<McpServerView> => {
      if (this.disposed || entry.generation !== gen) {
        return this.toView(entry);
      }
      await this.closeConnection(entry);
      if (this.disposed || entry.generation !== gen) {
        return this.toView(entry);
      }
      entry.tools.clear();
      entry.prompts = [];
      entry.resourceSupported = false;
      entry.promptSupported = false;
      entry.instructions = undefined;
      this.bumpCatalogVersion();
      this.setStatus(entry, entry.enabled ? "disconnected" : "disabled");
      this.options.onToolsChanged?.(serverId);
      return this.toView(entry);
    });
  }

  reconnectServer(serverId: string, signal?: AbortSignal): Promise<McpServerView> {
    const entry = this.servers.get(serverId);
    if (!entry) {
      return Promise.reject(new Error(`Unknown MCP server "${serverId}".`));
    }
    entry.reconnectAttempts = 0;
    if (!entry.enabled) {
      entry.enabled = true;
    }
    return this.connectServer(serverId, signal);
  }

  setServerEnabled(
    serverId: string,
    enabled: boolean,
    signal?: AbortSignal,
  ): Promise<McpServerView> {
    const entry = this.servers.get(serverId);
    if (!entry) {
      return Promise.reject(new Error(`Unknown MCP server "${serverId}".`));
    }
    entry.enabled = enabled;
    if (!enabled) {
      return this.disconnectServer(serverId);
    }
    entry.reconnectAttempts = 0;
    return this.connectServer(serverId, signal);
  }

  async loginServer(serverId: string, signal?: AbortSignal): Promise<McpServerView> {
    const entry = this.servers.get(serverId);
    if (!entry) {
      throw new Error(`Unknown MCP server "${serverId}".`);
    }
    if (!entry.oauth) {
      throw new Error(`MCP server "${serverId}" is not configured for OAuth authentication.`);
    }
    await entry.oauth.login(signal);
    if (this.disposed) {
      return this.toView(entry);
    }
    if (!entry.enabled) {
      return this.toView(entry);
    }
    entry.reconnectAttempts = 0;
    return this.connectServer(serverId, signal);
  }

  async logoutServer(serverId: string): Promise<McpServerView> {
    const entry = this.servers.get(serverId);
    if (!entry) {
      throw new Error(`Unknown MCP server "${serverId}".`);
    }
    if (!entry.oauth) {
      throw new Error(`MCP server "${serverId}" is not configured for OAuth authentication.`);
    }
    await entry.oauth.logout();
    await this.disconnectServer(serverId);
    if (entry.enabled && !this.disposed) {
      this.setStatus(
        entry,
        "auth_required",
        `Logged out of "${serverId}". Run "/mcp login ${serverId}" to authenticate again.`,
      );
    }
    return this.toView(entry);
  }

  async callTool(
    qualifiedName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    expectedTarget?: ExpectedMcpToolTarget,
  ): Promise<ToolReturnValue> {
    const tool = this.getTool(qualifiedName);
    if (!tool) {
      throw new Error(
        `Unknown or unavailable MCP tool "${qualifiedName}". Call mcp_tool_search to inspect active tools.`,
      );
    }
    if (expectedTarget !== undefined) {
      if (
        tool.serverId !== expectedTarget.serverId ||
        tool.rawName !== expectedTarget.rawName ||
        tool.connectionGeneration !== expectedTarget.connectionGeneration ||
        tool.schemaDigest !== expectedTarget.schemaDigest
      ) {
        throw new Error(
          `MCP tool "${qualifiedName}" changed or reconnected after authorization; retry to re-authorize against the latest schema.`,
        );
      }
    }
    if (tool.taskRequired) {
      throw new Error(
        `MCP tool "${qualifiedName}" requires task-based execution, which is not supported.`,
      );
    }
    const entry = this.servers.get(tool.serverId);
    if (
      !entry ||
      !this.isEntryPublished(entry) ||
      !entry.client ||
      entry.publishedGeneration !== tool.connectionGeneration
    ) {
      throw new Error(`MCP server "${tool.serverId}" is not connected.`);
    }
    if (
      expectedTarget !== undefined &&
      entry.publishedGeneration !== expectedTarget.connectionGeneration
    ) {
      throw new Error(
        `MCP tool "${qualifiedName}" changed or reconnected after authorization; retry to re-authorize against the latest schema.`,
      );
    }

    const client = entry.client;
    const callGen = entry.publishedGeneration;
    const timeoutMs = entry.config.toolCallTimeoutMs ?? DEFAULT_TOOL_CALL_TIMEOUT_MS;
    const callSignal = withSignalTimeout(timeoutMs, [signal]);

    try {
      const rawResult = await client.callTool(
        { name: tool.rawName, arguments: args },
        undefined,
        { signal: callSignal, timeout: timeoutMs },
      );
      return adaptCallToolResult(rawResult, {
        toolName: qualifiedName,
        redactor: this.redactor,
        ...(this.options.maxImageBytes !== undefined
          ? { maxImageBytes: this.options.maxImageBytes }
          : {}),
        ...(this.options.maxRawOutputChars !== undefined
          ? { maxRawOutputChars: this.options.maxRawOutputChars }
          : {}),
      });
    } catch (error) {
      if (entry.generation === callGen && entry.lastFatalError !== undefined) {
        throw new Error(entry.lastFatalError);
      }
      if (isUnauthorizedLike(error)) {
        const msg = formatMcpError(error, this.redactor);
        if (entry.generation === callGen && !this.disposed) {
          this.setStatus(entry, "auth_required", msg);
        }
        throw new Error(
          `MCP server "${tool.serverId}" authorization expired. Run "/mcp login ${tool.serverId}".`,
        );
      }
      throw new Error(formatMcpError(error, this.redactor));
    }
  }

  async listResources(
    serverId: string,
    cursor?: string,
    signal?: AbortSignal,
    expectedGeneration?: number,
  ): Promise<{ readonly resources: readonly McpResourceSummary[]; readonly nextCursor?: string }> {
    const entry = this.servers.get(serverId);
    if (!entry) {
      throw new Error(`Unknown MCP server "${serverId}".`);
    }
    if (!this.isEntryPublished(entry) || !entry.client || entry.publishedGeneration === null) {
      throw new Error(`MCP server "${serverId}" is not connected (status: ${entry.status}).`);
    }
    if (expectedGeneration !== undefined && entry.publishedGeneration !== expectedGeneration) {
      throw new Error(
        `MCP server "${serverId}" reconnected after authorization; retry to re-authorize.`,
      );
    }
    if (!entry.resourceSupported) {
      return { resources: [] };
    }
    const client = entry.client;
    const callGen = entry.publishedGeneration;
    const timeoutMs = entry.config.toolCallTimeoutMs ?? DEFAULT_TOOL_CALL_TIMEOUT_MS;
    try {
      const response = await client.listResources(
        cursor !== undefined ? { cursor } : undefined,
        { signal: withSignalTimeout(timeoutMs, [signal]) },
      );
      return {
        resources: response.resources.map((item) => ({
          serverId,
          uri: this.redactor.redact(item.uri),
          name: this.redactor.redact(item.name),
          ...(item.description !== undefined
            ? { description: this.redactor.redact(item.description) }
            : {}),
          ...(item.mimeType !== undefined
            ? { mimeType: this.redactor.redact(item.mimeType) }
            : {}),
        })),
        ...(response.nextCursor !== undefined
          ? { nextCursor: this.redactor.redact(response.nextCursor) }
          : {}),
      };
    } catch (error) {
      if (entry.generation === callGen && entry.lastFatalError !== undefined) {
        throw new Error(entry.lastFatalError);
      }
      if (isUnauthorizedLike(error) && entry.generation === callGen && !this.disposed) {
        this.setStatus(entry, "auth_required", formatMcpError(error, this.redactor));
      }
      throw new Error(formatMcpError(error, this.redactor));
    }
  }

  async readResource(
    serverId: string,
    uri: string,
    signal?: AbortSignal,
    expectedGeneration?: number,
  ): Promise<string> {
    const entry = this.servers.get(serverId);
    if (!entry) {
      throw new Error(`Unknown MCP server "${serverId}".`);
    }
    if (!this.isEntryPublished(entry) || !entry.client || entry.publishedGeneration === null) {
      throw new Error(`MCP server "${serverId}" is not connected (status: ${entry.status}).`);
    }
    if (expectedGeneration !== undefined && entry.publishedGeneration !== expectedGeneration) {
      throw new Error(
        `MCP server "${serverId}" reconnected after authorization; retry to re-authorize.`,
      );
    }
    const client = entry.client;
    const callGen = entry.publishedGeneration;
    const timeoutMs = entry.config.toolCallTimeoutMs ?? DEFAULT_TOOL_CALL_TIMEOUT_MS;
    const maxChars = this.options.maxRawOutputChars ?? DEFAULT_MAX_RAW_MCP_OUTPUT_CHARS;
    try {
      const response = await client.readResource(
        { uri },
        { signal: withSignalTimeout(timeoutMs, [signal]) },
      );
      const parts: string[] = [];
      let totalChars = 0;
      let omitted = 0;
      for (const content of response.contents) {
        const piece =
          "text" in content && typeof content.text === "string"
            ? `[resource ${content.uri}]\n${content.text}`
            : `[binary resource omitted: ${content.uri} (${content.mimeType ?? "application/octet-stream"})]`;
        const clean = this.redactor.redact(piece);
        if (totalChars >= maxChars) {
          omitted += clean.length;
          continue;
        }
        const remaining = maxChars - totalChars;
        if (clean.length <= remaining) {
          parts.push(clean);
          totalChars += clean.length;
        } else {
          parts.push(capTextBounded(clean, remaining));
          omitted += clean.length - remaining;
          totalChars = maxChars;
        }
      }
      let body =
        parts.length > 0 ? parts.join("\n\n") : `(resource "${this.redactor.redact(uri)}" returned no content)`;
      if (omitted > 0) {
        body = `${body}\n...[resource content truncated; omitted ${omitted} chars]`;
      }
      return wrapUntrustedMcpContent(`mcp:${serverId}:resource`, body);
    } catch (error) {
      if (entry.generation === callGen && entry.lastFatalError !== undefined) {
        throw new Error(entry.lastFatalError);
      }
      if (isUnauthorizedLike(error) && entry.generation === callGen && !this.disposed) {
        this.setStatus(entry, "auth_required", formatMcpError(error, this.redactor));
      }
      throw new Error(formatMcpError(error, this.redactor));
    }
  }

  listPrompts(serverId?: string): readonly McpPromptSummary[] {
    const out: McpPromptSummary[] = [];
    for (const entry of this.servers.values()) {
      if (serverId !== undefined && entry.config.id !== serverId) continue;
      if (!this.isEntryPublished(entry)) continue;
      out.push(...entry.prompts);
    }
    return out;
  }

  async getPrompt(
    serverId: string,
    promptName: string,
    args?: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ): Promise<string> {
    const entry = this.servers.get(serverId);
    if (!entry) {
      throw new Error(`Unknown MCP server "${serverId}".`);
    }
    if (!this.isEntryPublished(entry) || !entry.client) {
      throw new Error(`MCP server "${serverId}" is not connected.`);
    }
    const client = entry.client;
    const timeoutMs = entry.config.toolCallTimeoutMs ?? DEFAULT_TOOL_CALL_TIMEOUT_MS;
    const response = await client.getPrompt(
      {
        name: promptName,
        ...(args ? { arguments: { ...args } } : {}),
      },
      { signal: withSignalTimeout(timeoutMs, [signal]) },
    );
    const lines: string[] = [];
    for (const message of response.messages) {
      if (message.content.type === "text") {
        lines.push(message.content.text);
      } else if (message.content.type === "resource" && "text" in message.content.resource) {
        lines.push(message.content.resource.text);
      }
    }
    return wrapUntrustedMcpContent(
      `mcp:${serverId}:prompt`,
      this.redactor.redact(lines.join("\n\n")),
    );
  }

  formatTurnMetaSummary(): readonly string[] {
    const views = this.listServers();
    if (views.length === 0) return [];
    const parts = views.map((view) => {
      if (view.status === "connected") {
        if (view.defaultPolicy === "deny") {
          return `${view.id} (connected, denied_by_policy)`;
        }
        return `${view.id} (connected, ${view.toolCount} tools${view.resourceSupported ? ", resources" : ""})`;
      }
      return `${view.id} (${view.status})`;
    });
    return [`mcp_servers: ${parts.join("; ")}`];
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const entries = [...this.servers.values()];
    for (const entry of entries) {
      entry.generation++;
      entry.publishedGeneration = null;
      entry.manualDisconnect = true;
      entry.activeConnectController?.abort();
      entry.activeConnectController = null;
      this.clearReconnectTimer(entry);
    }
    this.bumpCatalogVersion();
    await Promise.allSettled(entries.map((entry) => this.closeConnection(entry)));
    for (const entry of entries) {
      entry.tools.clear();
      entry.prompts = [];
      entry.instructions = undefined;
    }
    this.bumpCatalogVersion();
  }
}
