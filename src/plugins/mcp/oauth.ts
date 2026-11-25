import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import type { FetchLike } from "../../providers/types.ts";
import {
  assertSafeHttpEndpoint,
  isLoopbackHost,
  isLoopbackIpLiteral,
  normalizeUrlOriginAndPath,
} from "./naming.ts";
import type { SecretRedactor } from "./naming.ts";
import type {
  McpHttpAuthOAuth,
  McpOAuthInteraction,
  McpTokenStore,
  StoredOAuthBinding,
  StoredOAuthClientRegistration,
  StoredOAuthTokens,
  StoredServerAuthRecord,
} from "./types.ts";

const REFRESH_SKEW_MS = 60_000;
const DEFAULT_CALLBACK_HOST = "127.0.0.1";
const DEFAULT_CALLBACK_PATH = "/oauth/callback";
const DEFAULT_AUTH_TIMEOUT_MS = 300_000;
const REFRESH_REQUEST_TIMEOUT_MS = 30_000;
const MAX_DEVICE_WAIT_SEC = 1_800;
const MAX_OAUTH_RESPONSE_BYTES = 256 * 1024;
const FILE_LOCK_TIMEOUT_MS = 5_000;
const SUPPORTED_DCR_AUTH_METHODS = new Set(["none", "client_secret_post"]);

export interface ProtectedResourceMetadata {
  readonly resource?: string;
  readonly authorization_servers?: readonly string[];
  readonly scopes_supported?: readonly string[];
}

export interface AuthorizationServerMetadata {
  readonly issuer?: string;
  readonly authorization_endpoint?: string;
  readonly token_endpoint?: string;
  readonly registration_endpoint?: string;
  readonly device_authorization_endpoint?: string;
  readonly grant_types_supported?: readonly string[];
  readonly code_challenge_methods_supported?: readonly string[];
  readonly scopes_supported?: readonly string[];
  readonly authorization_response_iss_parameter_supported?: boolean;
}

export interface DiscoveredOAuthMetadata {
  readonly resourceUrl: string;
  readonly protectedResource?: ProtectedResourceMetadata;
  readonly authorizationServerUrl: string;
  readonly authorizationServer: AuthorizationServerMetadata;
}

export class McpAuthRequiredError extends Error {
  constructor(
    readonly serverId: string,
    message: string,
  ) {
    super(message);
    this.name = "McpAuthRequiredError";
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isErrnoCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { readonly code?: unknown }).code === code
  );
}

function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes)
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/g, "");
}

export function createPkcePair(): {
  readonly codeVerifier: string;
  readonly codeChallenge: string;
} {
  const codeVerifier = toBase64Url(randomBytes(32));
  const digest = createHash("sha256").update(codeVerifier).digest();
  return {
    codeVerifier,
    codeChallenge: toBase64Url(digest),
  };
}

export function parseResourceMetadataHeader(wwwAuthenticate: string | null): string | null {
  if (!wwwAuthenticate) return null;
  const match = /resource_metadata="([^"]+)"/i.exec(wwwAuthenticate);
  return match?.[1]?.trim() || null;
}

function buildProtectedResourceCandidates(
  resourceUrl: string,
  explicitMetadataUrl?: string | null,
): string[] {
  const candidates: string[] = [];
  if (explicitMetadataUrl) {
    candidates.push(explicitMetadataUrl);
  }
  const parsed = new URL(resourceUrl);
  const cleanPath = parsed.pathname.replace(/^\/+/, "");
  if (cleanPath.length > 0) {
    candidates.push(`${parsed.origin}/.well-known/oauth-protected-resource/${cleanPath}`);
  }
  candidates.push(`${parsed.origin}/.well-known/oauth-protected-resource`);
  return [...new Set(candidates)];
}

export function buildAuthorizationServerMetadataCandidates(authServerUrl: string): string[] {
  const parsed = new URL(authServerUrl);
  const trimmedPath = parsed.pathname.replace(/\/+$/, "");
  const hasPath = trimmedPath.length > 0 && trimmedPath !== "/";
  if (!hasPath) {
    return [
      `${parsed.origin}/.well-known/oauth-authorization-server`,
      `${parsed.origin}/.well-known/openid-configuration`,
    ];
  }
  return [
    `${parsed.origin}/.well-known/oauth-authorization-server${trimmedPath}`,
    `${parsed.origin}${trimmedPath}/.well-known/oauth-authorization-server`,
    `${parsed.origin}${trimmedPath}/.well-known/openid-configuration`,
    `${parsed.origin}/.well-known/openid-configuration${trimmedPath}`,
  ];
}

async function readBoundedResponseText(res: Response, maxBytes: number): Promise<string> {
  const contentLength = res.headers.get("content-length");
  if (contentLength !== null) {
    const parsedLen = Number(contentLength);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`OAuth HTTP response exceeded ${maxBytes} bytes limit.`);
    }
  }
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`OAuth HTTP response exceeded ${maxBytes} bytes limit.`);
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`OAuth HTTP response exceeded ${maxBytes} bytes limit.`);
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function fetchJsonRecord(
  fetchImpl: FetchLike,
  url: string,
  allowLoopbackHttp: boolean,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | null> {
  try {
    assertSafeHttpEndpoint(url, { allowLoopbackHttp, label: "OAuth metadata endpoint" });
    const res = await fetchImpl(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      redirect: "error",
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return null;
    }
    const text = await readBoundedResponseText(res, MAX_OAUTH_RESPONSE_BYTES);
    const parsed: unknown = JSON.parse(text);
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readStringArray(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  return out.length > 0 ? out : undefined;
}

function parseProtectedResource(raw: Record<string, unknown>): ProtectedResourceMetadata {
  const resource = typeof raw["resource"] === "string" ? raw["resource"] : undefined;
  const authServers = readStringArray(raw["authorization_servers"]);
  const scopes = readStringArray(raw["scopes_supported"]);
  return {
    ...(resource !== undefined ? { resource } : {}),
    ...(authServers !== undefined ? { authorization_servers: authServers } : {}),
    ...(scopes !== undefined ? { scopes_supported: scopes } : {}),
  };
}

function parseAuthorizationServer(raw: Record<string, unknown>): AuthorizationServerMetadata {
  const issuer = typeof raw["issuer"] === "string" ? raw["issuer"] : undefined;
  const authEndpoint =
    typeof raw["authorization_endpoint"] === "string" ? raw["authorization_endpoint"] : undefined;
  const tokenEndpoint =
    typeof raw["token_endpoint"] === "string" ? raw["token_endpoint"] : undefined;
  const regEndpoint =
    typeof raw["registration_endpoint"] === "string" ? raw["registration_endpoint"] : undefined;
  const deviceEndpoint =
    typeof raw["device_authorization_endpoint"] === "string"
      ? raw["device_authorization_endpoint"]
      : undefined;
  const grantTypes = readStringArray(raw["grant_types_supported"]);
  const codeMethods = readStringArray(raw["code_challenge_methods_supported"]);
  const scopes = readStringArray(raw["scopes_supported"]);
  const issParamSupported =
    typeof raw["authorization_response_iss_parameter_supported"] === "boolean"
      ? raw["authorization_response_iss_parameter_supported"]
      : undefined;
  return {
    ...(issuer !== undefined ? { issuer } : {}),
    ...(authEndpoint !== undefined ? { authorization_endpoint: authEndpoint } : {}),
    ...(tokenEndpoint !== undefined ? { token_endpoint: tokenEndpoint } : {}),
    ...(regEndpoint !== undefined ? { registration_endpoint: regEndpoint } : {}),
    ...(deviceEndpoint !== undefined ? { device_authorization_endpoint: deviceEndpoint } : {}),
    ...(grantTypes !== undefined ? { grant_types_supported: grantTypes } : {}),
    ...(codeMethods !== undefined ? { code_challenge_methods_supported: codeMethods } : {}),
    ...(scopes !== undefined ? { scopes_supported: scopes } : {}),
    ...(issParamSupported !== undefined
      ? { authorization_response_iss_parameter_supported: issParamSupported }
      : {}),
  };
}

function resourceMatchesServer(declaredResource: string, serverUrl: string): boolean {
  try {
    const resNorm = normalizeUrlOriginAndPath(declaredResource);
    const srvNorm = normalizeUrlOriginAndPath(serverUrl);
    if (resNorm === srvNorm) return true;
    const resUrl = new URL(declaredResource);
    const srvUrl = new URL(serverUrl);
    if (resUrl.origin !== srvUrl.origin) return false;
    const resPath = resUrl.pathname.replace(/\/+$/, "");
    const srvPath = srvUrl.pathname.replace(/\/+$/, "");
    return resPath.length === 0 || srvPath === resPath || srvPath.startsWith(`${resPath}/`);
  } catch {
    return false;
  }
}

export async function discoverOAuthMetadata(params: {
  readonly serverUrl: string;
  readonly fetch: FetchLike;
  readonly resourceMetadataUrl?: string | null;
  readonly signal?: AbortSignal;
}): Promise<DiscoveredOAuthMetadata> {
  const parsedServer = new URL(params.serverUrl);
  const allowLoopbackHttp =
    parsedServer.protocol === "http:" && isLoopbackHost(parsedServer.hostname);
  assertSafeHttpEndpoint(params.serverUrl, {
    allowLoopbackHttp,
    label: "MCP server URL",
  });

  let prmUrl = params.resourceMetadataUrl ?? null;

  if (!prmUrl) {
    try {
      const probe = await params.fetch(params.serverUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        redirect: "error",
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "amadeus-oauth-probe",
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "amadeus", version: "0.1.0" },
          },
        }),
        ...(params.signal ? { signal: params.signal } : {}),
      });
      prmUrl = parseResourceMetadataHeader(probe.headers.get("www-authenticate"));
      await probe.body?.cancel().catch(() => undefined);
    } catch {
      prmUrl = null;
    }
  }

  let prm: ProtectedResourceMetadata | undefined;
  for (const candidate of buildProtectedResourceCandidates(params.serverUrl, prmUrl)) {
    try {
      const parsedCandidate = assertSafeHttpEndpoint(candidate, {
        allowLoopbackHttp,
        label: "OAuth protected resource metadata URL",
      });
      if (parsedCandidate.origin !== parsedServer.origin) {
        continue;
      }
    } catch {
      continue;
    }
    const raw = await fetchJsonRecord(params.fetch, candidate, allowLoopbackHttp, params.signal);
    if (raw) {
      const parsedPrm = parseProtectedResource(raw);
      if (parsedPrm.resource === undefined) {
        throw new Error(
          `OAuth protected resource metadata from "${candidate}" is missing required "resource" field.`,
        );
      }
      assertSafeHttpEndpoint(parsedPrm.resource, {
        allowLoopbackHttp,
        label: "OAuth protected resource identifier",
      });
      if (!resourceMatchesServer(parsedPrm.resource, params.serverUrl)) {
        throw new Error(
          `OAuth protected resource metadata mismatch: declared "${parsedPrm.resource}" does not match "${params.serverUrl}".`,
        );
      }
      prm = parsedPrm;
      break;
    }
  }

  const authServerUrl = prm?.authorization_servers?.[0] ?? parsedServer.origin;
  const parsedAuthServer = assertSafeHttpEndpoint(authServerUrl, {
    allowLoopbackHttp,
    label: "OAuth authorization server URL",
  });

  let authorizationServer: AuthorizationServerMetadata | undefined;
  for (const candidate of buildAuthorizationServerMetadataCandidates(authServerUrl)) {
    const raw = await fetchJsonRecord(params.fetch, candidate, allowLoopbackHttp, params.signal);
    if (raw) {
      const parsedAs = parseAuthorizationServer(raw);
      if (parsedAs.issuer === undefined) {
        throw new Error(
          `OAuth authorization server metadata from "${candidate}" is missing required "issuer" field.`,
        );
      }
      if (normalizeUrlOriginAndPath(parsedAs.issuer) !== normalizeUrlOriginAndPath(authServerUrl)) {
        throw new Error(
          `OAuth authorization server issuer mismatch: expected "${authServerUrl}", got "${parsedAs.issuer}".`,
        );
      }
      authorizationServer = parsedAs;
      break;
    }
  }

  if (!authorizationServer?.token_endpoint) {
    throw new Error(
      `Failed to discover OAuth authorization server metadata for "${params.serverUrl}" (issuer "${authServerUrl}").`,
    );
  }

  const parsedTokenEndpoint = assertSafeHttpEndpoint(authorizationServer.token_endpoint, {
    allowLoopbackHttp,
    label: "OAuth token_endpoint",
  });
  if (parsedTokenEndpoint.origin !== parsedAuthServer.origin) {
    throw new Error(
      `OAuth token_endpoint origin "${parsedTokenEndpoint.origin}" does not match authorization server origin "${parsedAuthServer.origin}".`,
    );
  }
  if (authorizationServer.authorization_endpoint) {
    assertSafeHttpEndpoint(authorizationServer.authorization_endpoint, {
      allowLoopbackHttp,
      label: "OAuth authorization_endpoint",
    });
  }
  if (authorizationServer.registration_endpoint) {
    const parsedReg = assertSafeHttpEndpoint(authorizationServer.registration_endpoint, {
      allowLoopbackHttp,
      label: "OAuth registration_endpoint",
    });
    if (parsedReg.origin !== parsedAuthServer.origin) {
      throw new Error(
        `OAuth registration_endpoint origin "${parsedReg.origin}" does not match authorization server origin "${parsedAuthServer.origin}".`,
      );
    }
  }
  if (authorizationServer.device_authorization_endpoint) {
    const parsedDevice = assertSafeHttpEndpoint(authorizationServer.device_authorization_endpoint, {
      allowLoopbackHttp,
      label: "OAuth device_authorization_endpoint",
    });
    if (parsedDevice.origin !== parsedAuthServer.origin) {
      throw new Error(
        `OAuth device_authorization_endpoint origin "${parsedDevice.origin}" does not match authorization server origin "${parsedAuthServer.origin}".`,
      );
    }
  }

  return {
    resourceUrl: prm?.resource ?? params.serverUrl,
    ...(prm ? { protectedResource: prm } : {}),
    authorizationServerUrl: authorizationServer.issuer ?? authServerUrl,
    authorizationServer,
  };
}

function parseTokenPayload(
  raw: Record<string, unknown>,
  nowMs: number,
  fallbackRefreshToken?: string,
): StoredOAuthTokens {
  const accessToken = raw["access_token"];
  if (typeof accessToken !== "string" || accessToken.trim().length === 0) {
    const err = typeof raw["error"] === "string" ? raw["error"] : "missing_access_token";
    const desc =
      typeof raw["error_description"] === "string" ? `: ${raw["error_description"]}` : "";
    throw new Error(`OAuth token exchange failed (${err}${desc}).`);
  }
  const tokenType =
    typeof raw["token_type"] === "string" && raw["token_type"].trim().length > 0
      ? raw["token_type"].trim()
      : "Bearer";
  const refreshToken =
    typeof raw["refresh_token"] === "string" && raw["refresh_token"].trim().length > 0
      ? raw["refresh_token"].trim()
      : fallbackRefreshToken;
  const scope =
    typeof raw["scope"] === "string" && raw["scope"].trim().length > 0
      ? raw["scope"].trim()
      : undefined;
  const expiresIn =
    typeof raw["expires_in"] === "number" && Number.isFinite(raw["expires_in"]) && raw["expires_in"] > 0
      ? raw["expires_in"]
      : undefined;

  return {
    accessToken: accessToken.trim(),
    tokenType,
    ...(refreshToken !== undefined ? { refreshToken } : {}),
    ...(scope !== undefined ? { scope } : {}),
    ...(expiresIn !== undefined ? { expiresAtMs: nowMs + expiresIn * 1000 } : {}),
  };
}

async function parseOAuthResponseBody(res: Response): Promise<Record<string, unknown>> {
  const text = await readBoundedResponseText(res, MAX_OAUTH_RESPONSE_BYTES);
  const contentType = res.headers.get("content-type") ?? "";
  if (contentType.includes("application/json") || text.trim().startsWith("{")) {
    const parsed: unknown = JSON.parse(text);
    if (isPlainRecord(parsed)) return parsed;
  }
  const params = new URLSearchParams(text);
  const record: Record<string, unknown> = {};
  for (const [key, value] of params.entries()) {
    if (key === "expires_in" || key === "interval" || key === "refresh_token_expires_in") {
      const num = Number(value);
      record[key] = Number.isFinite(num) ? num : value;
    } else {
      record[key] = value;
    }
  }
  return record;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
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

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

async function dynamicRegisterClient(params: {
  readonly registrationEndpoint: string;
  readonly redirectUri: string;
  readonly allowLoopbackHttp: boolean;
  readonly fetch: FetchLike;
  readonly redactor: SecretRedactor;
  readonly signal?: AbortSignal;
}): Promise<StoredOAuthClientRegistration> {
  assertSafeHttpEndpoint(params.registrationEndpoint, {
    allowLoopbackHttp: params.allowLoopbackHttp,
    label: "OAuth registration_endpoint",
  });
  const res = await params.fetch(params.registrationEndpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    redirect: "error",
    body: JSON.stringify({
      client_name: "Amadeus Personal Agent",
      redirect_uris: [params.redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
    ...(params.signal ? { signal: params.signal } : {}),
  });
  if (!res.ok) {
    const body = await readBoundedResponseText(res, MAX_OAUTH_RESPONSE_BYTES).catch(() => "");
    throw new Error(
      params.redactor.redact(
        `Dynamic Client Registration failed (HTTP ${res.status}): ${body.slice(0, 300)}`,
      ),
    );
  }
  const text = await readBoundedResponseText(res, MAX_OAUTH_RESPONSE_BYTES);
  const parsed: unknown = JSON.parse(text);
  if (
    !isPlainRecord(parsed) ||
    typeof parsed["client_id"] !== "string" ||
    parsed["client_id"].length === 0
  ) {
    throw new Error("Dynamic Client Registration response did not include a valid client_id.");
  }

  const returnedRedirectUris = readStringArray(parsed["redirect_uris"]);
  if (returnedRedirectUris !== undefined && !returnedRedirectUris.includes(params.redirectUri)) {
    throw new Error(
      "Dynamic Client Registration response redirect_uris did not include the requested callback URI.",
    );
  }

  const authMethod =
    typeof parsed["token_endpoint_auth_method"] === "string"
      ? parsed["token_endpoint_auth_method"]
      : "none";
  if (!SUPPORTED_DCR_AUTH_METHODS.has(authMethod)) {
    throw new Error(
      `Dynamic Client Registration returned unsupported token_endpoint_auth_method "${authMethod}".`,
    );
  }

  const clientSecret =
    typeof parsed["client_secret"] === "string" && parsed["client_secret"].length > 0
      ? parsed["client_secret"]
      : undefined;
  if (authMethod === "client_secret_post" && !clientSecret) {
    throw new Error(
      'Dynamic Client Registration required "client_secret_post" but omitted client_secret.',
    );
  }

  const rawExpiresAt = parsed["client_secret_expires_at"];
  const clientSecretExpiresAtSec =
    typeof rawExpiresAt === "number" && Number.isFinite(rawExpiresAt) && rawExpiresAt > 0
      ? rawExpiresAt
      : undefined;

  return {
    clientId: parsed["client_id"],
    ...(clientSecret !== undefined ? { clientSecret } : {}),
    redirectUri: params.redirectUri,
    tokenEndpointAuthMethod: authMethod,
    ...(clientSecretExpiresAtSec !== undefined ? { clientSecretExpiresAtSec } : {}),
  };
}

function waitForLoopbackCallback(params: {
  readonly host: string;
  readonly port: number;
  readonly callbackPath: string;
  readonly expectedState: string;
  readonly expectedIssuer: string;
  readonly requireIssParam: boolean;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}): {
  readonly redirectUri: string;
  readonly waitForCode: Promise<string>;
  readonly close: () => void;
} {
  if (!isLoopbackIpLiteral(params.host)) {
    throw new Error(
      `Invalid OAuth callbackHost "${params.host}": only loopback IP literals (127.0.0.1 or ::1) are allowed.`,
    );
  }

  let settled = false;
  let resolveCode!: (code: string) => void;
  let rejectCode!: (error: Error) => void;

  const waitForCode = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });

  const normalizedExpectedIssuer = normalizeUrlOriginAndPath(params.expectedIssuer);

  const server = Bun.serve({
    hostname: params.host,
    port: params.port,
    fetch(req) {
      if (req.method !== "GET") {
        return new Response("Method Not Allowed", { status: 405 });
      }
      const hostHeader = req.headers.get("host")?.trim().toLowerCase() ?? "";
      const boundPortStr = String(server.port);
      const allowedHostHeaders =
        params.host === "::1" || params.host === "[::1]"
          ? new Set([`[::1]:${boundPortStr}`, "[::1]"])
          : new Set([`127.0.0.1:${boundPortStr}`, "127.0.0.1"]);
      if (hostHeader.length === 0 || !allowedHostHeaders.has(hostHeader)) {
        return new Response("Forbidden Host", { status: 403 });
      }

      const url = new URL(req.url);
      if (url.pathname !== params.callbackPath) {
        return new Response("Not Found", { status: 404 });
      }
      const state = url.searchParams.get("state");
      if (state !== params.expectedState) {
        return new Response(
          "<html><body><h2>Invalid Callback</h2><p>State validation failed. You may close this window.</p></body></html>",
          { status: 400, headers: { "Content-Type": "text/html; charset=utf-8" } },
        );
      }

      const callbackIss = url.searchParams.get("iss");
      if (callbackIss === null) {
        if (params.requireIssParam) {
          return new Response(
            "<html><body><h2>Invalid Issuer</h2><p>Missing required iss parameter.</p></body></html>",
            { status: 400, headers: { "Content-Type": "text/html; charset=utf-8" } },
          );
        }
      } else {
        let issMatches = false;
        try {
          issMatches = normalizeUrlOriginAndPath(callbackIss) === normalizedExpectedIssuer;
        } catch {
          issMatches = false;
        }
        if (!issMatches) {
          return new Response(
            "<html><body><h2>Invalid Issuer</h2><p>Issuer validation failed. You may close this window.</p></body></html>",
            { status: 400, headers: { "Content-Type": "text/html; charset=utf-8" } },
          );
        }
      }

      const error = url.searchParams.get("error");
      const errorDesc = url.searchParams.get("error_description");
      const code = url.searchParams.get("code");

      if (error) {
        if (!settled) {
          settled = true;
          rejectCode(
            new Error(`OAuth authorization denied: ${error}${errorDesc ? ` (${errorDesc})` : ""}`),
          );
        }
        return new Response(
          "<html><body><h2>Authorization Failed</h2><p>You may close this window and return to Amadeus.</p></body></html>",
          { status: 400, headers: { "Content-Type": "text/html; charset=utf-8" } },
        );
      }

      if (!code) {
        return new Response(
          "<html><body><h2>Invalid Callback</h2><p>Missing authorization code.</p></body></html>",
          { status: 400, headers: { "Content-Type": "text/html; charset=utf-8" } },
        );
      }

      if (!settled) {
        settled = true;
        resolveCode(code);
      }
      return new Response(
        "<html><body><h2>Amadeus Connected</h2><p>Authorization succeeded. You may close this window.</p></body></html>",
        { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } },
      );
    },
  });

  const boundPort = server.port;
  const hostAuthority =
    params.host === "::1" || params.host === "[::1]" ? "[::1]" : params.host;
  const redirectUri = `http://${hostAuthority}:${boundPort}${params.callbackPath}`;

  const close = (force = false): void => {
    clearTimeout(timer);
    params.signal?.removeEventListener("abort", onAbort);
    void server.stop(force);
  };

  const onAbort = (): void => {
    if (!settled) {
      settled = true;
      rejectCode(new DOMException("Aborted", "AbortError"));
    }
    close(true);
  };

  const timer = setTimeout(() => {
    if (!settled) {
      settled = true;
      rejectCode(new Error("Timed out waiting for OAuth browser callback."));
    }
    close(true);
  }, params.timeoutMs);

  if (params.signal?.aborted) {
    onAbort();
  } else {
    params.signal?.addEventListener("abort", onAbort, { once: true });
  }

  const wrappedWait = waitForCode.finally(() => {
    close(false);
  });

  return {
    redirectUri,
    waitForCode: wrappedWait,
    close: () => close(false),
  };
}

function parseStoredTokens(raw: unknown): StoredOAuthTokens | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const accessToken = raw["accessToken"];
  const tokenType = raw["tokenType"];
  if (typeof accessToken !== "string" || typeof tokenType !== "string") return undefined;
  const refreshToken = typeof raw["refreshToken"] === "string" ? raw["refreshToken"] : undefined;
  const scope = typeof raw["scope"] === "string" ? raw["scope"] : undefined;
  const expiresAtMs =
    typeof raw["expiresAtMs"] === "number" && Number.isFinite(raw["expiresAtMs"])
      ? raw["expiresAtMs"]
      : undefined;
  return {
    accessToken,
    tokenType,
    ...(refreshToken !== undefined ? { refreshToken } : {}),
    ...(scope !== undefined ? { scope } : {}),
    ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
  };
}

function parseStoredRegistration(raw: unknown): StoredOAuthClientRegistration | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const clientId = raw["clientId"];
  if (typeof clientId !== "string" || clientId.length === 0) return undefined;
  const clientSecret = typeof raw["clientSecret"] === "string" ? raw["clientSecret"] : undefined;
  const redirectUri = typeof raw["redirectUri"] === "string" ? raw["redirectUri"] : undefined;
  const tokenEndpointAuthMethod =
    typeof raw["tokenEndpointAuthMethod"] === "string"
      ? raw["tokenEndpointAuthMethod"]
      : undefined;
  const clientSecretExpiresAtSec =
    typeof raw["clientSecretExpiresAtSec"] === "number" &&
    Number.isFinite(raw["clientSecretExpiresAtSec"])
      ? raw["clientSecretExpiresAtSec"]
      : undefined;
  return {
    clientId,
    ...(clientSecret !== undefined ? { clientSecret } : {}),
    ...(redirectUri !== undefined ? { redirectUri } : {}),
    ...(tokenEndpointAuthMethod !== undefined ? { tokenEndpointAuthMethod } : {}),
    ...(clientSecretExpiresAtSec !== undefined ? { clientSecretExpiresAtSec } : {}),
  };
}

function parseStoredBinding(raw: unknown): StoredOAuthBinding | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const serverUrl = raw["serverUrl"];
  const resourceUrl = raw["resourceUrl"];
  const issuer = raw["issuer"];
  const tokenEndpoint = raw["tokenEndpoint"];
  if (
    typeof serverUrl !== "string" ||
    typeof resourceUrl !== "string" ||
    typeof issuer !== "string" ||
    typeof tokenEndpoint !== "string"
  ) {
    return undefined;
  }
  const clientId = typeof raw["clientId"] === "string" ? raw["clientId"] : undefined;
  return {
    serverUrl,
    resourceUrl,
    issuer,
    tokenEndpoint,
    ...(clientId !== undefined ? { clientId } : {}),
  };
}

function createAuthRecordVersion(): string {
  return randomBytes(16).toString("hex");
}

function getRecordVersion(record: StoredServerAuthRecord): string {
  return record.version ?? record.updatedAt;
}

function parseStoredServerAuthRecord(raw: unknown): StoredServerAuthRecord | null {
  if (!isPlainRecord(raw) || typeof raw["updatedAt"] !== "string") return null;
  const tokens = parseStoredTokens(raw["tokens"]);
  const registration = parseStoredRegistration(raw["registration"]);
  const binding = parseStoredBinding(raw["binding"]);
  const version =
    typeof raw["version"] === "string" && raw["version"].length > 0 ? raw["version"] : undefined;
  return {
    ...(tokens ? { tokens } : {}),
    ...(registration ? { registration } : {}),
    ...(binding ? { binding } : {}),
    ...(version !== undefined ? { version } : {}),
    updatedAt: raw["updatedAt"],
  };
}

export class FileMcpTokenStore implements McpTokenStore {
  private writeQueue: Promise<void> = Promise.resolve();
  private readonly lockTimeoutMs: number;

  constructor(
    private readonly filePath: string,
    options?: { readonly lockTimeoutMs?: number },
  ) {
    this.lockTimeoutMs = options?.lockTimeoutMs ?? FILE_LOCK_TIMEOUT_MS;
  }

  private async readAll(): Promise<Record<string, StoredServerAuthRecord>> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      if (isErrnoCode(error, "ENOENT")) {
        return {};
      }
      throw new Error(
        `Failed to read MCP token store "${this.filePath}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(
        `Corrupted JSON in MCP token store "${this.filePath}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!isPlainRecord(parsed)) {
      throw new Error(`Invalid MCP token store root in "${this.filePath}": expected JSON object.`);
    }
    const out: Record<string, StoredServerAuthRecord> = {};
    for (const [key, value] of Object.entries(parsed)) {
      const record = parseStoredServerAuthRecord(value);
      if (record) {
        out[key] = record;
      }
    }
    return out;
  }

  private async withFileLock<T>(work: () => Promise<T>): Promise<T> {
    const dir = path.dirname(this.filePath);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const lockPath = `${this.filePath}.lock`;
    const lockToken = `${process.pid}:${Date.now()}:${randomBytes(8).toString("hex")}`;
    const lockPayload = JSON.stringify({
      pid: process.pid,
      token: lockToken,
      acquiredAt: new Date().toISOString(),
    });
    const deadline = Date.now() + this.lockTimeoutMs;
    let acquired = false;

    const throwLockTimeout = async (): Promise<never> => {
      let holderDetail = "";
      try {
        const raw = (await readFile(lockPath, "utf8")).trim();
        if (raw.length > 0) {
          holderDetail = ` (holder: ${raw})`;
        }
      } catch {
        holderDetail = "";
      }
      throw new Error(
        `MCP token store "${this.filePath}" is locked by "${lockPath}"${holderDetail}. Wait for the active writer or manually remove the stale lock file after confirming no writer is running.`,
      );
    };

    while (!acquired) {
      if (Date.now() > deadline) {
        await throwLockTimeout();
      }
      try {
        const handle = await open(lockPath, "wx", 0o600);
        try {
          await handle.writeFile(`${lockPayload}\n`, "utf8");
          await handle.close();
        } catch (initError) {
          await handle.close().catch(() => undefined);
          await rm(lockPath, { force: true }).catch(() => undefined);
          throw initError;
        }
        acquired = true;
      } catch (error) {
        if (!isErrnoCode(error, "EEXIST")) {
          throw error;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          await throwLockTimeout();
        }
        await defaultSleep(Math.min(25, remaining));
        if (Date.now() >= deadline) {
          await throwLockTimeout();
        }
      }
    }

    try {
      return await work();
    } finally {
      await rm(lockPath, { force: true }).catch(() => undefined);
    }
  }

  private enqueueWrite<T>(work: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(() => this.withFileLock(work));
    this.writeQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async writeAllAtomic(data: Record<string, StoredServerAuthRecord>): Promise<void> {
    const dir = path.dirname(this.filePath);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${this.filePath}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
    const handle = await open(tmpPath, "wx", 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(data, null, 2)}\n`, "utf8");
      await handle.sync().catch(() => undefined);
    } finally {
      await handle.close().catch(() => undefined);
    }
    try {
      await rename(tmpPath, this.filePath);
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async load(serverId: string): Promise<StoredServerAuthRecord | null> {
    const all = await this.readAll();
    const record = all[serverId];
    return record ?? null;
  }

  save(serverId: string, record: StoredServerAuthRecord): Promise<void> {
    return this.enqueueWrite(async () => {
      const all = await this.readAll();
      all[serverId] = record;
      await this.writeAllAtomic(all);
    });
  }

  compareAndSave(
    serverId: string,
    expectedVersion: string,
    record: StoredServerAuthRecord,
  ): Promise<boolean> {
    return this.enqueueWrite(async () => {
      const all = await this.readAll();
      const existing = all[serverId];
      if (!existing || getRecordVersion(existing) !== expectedVersion) {
        return false;
      }
      all[serverId] = record;
      await this.writeAllAtomic(all);
      return true;
    });
  }

  clear(serverId: string): Promise<void> {
    return this.enqueueWrite(async () => {
      const all = await this.readAll();
      if (!(serverId in all)) return;
      delete all[serverId];
      await this.writeAllAtomic(all);
    });
  }
}

export class MemoryMcpTokenStore implements McpTokenStore {
  private readonly records = new Map<string, StoredServerAuthRecord>();

  load(serverId: string): Promise<StoredServerAuthRecord | null> {
    return Promise.resolve(this.records.get(serverId) ?? null);
  }

  save(serverId: string, record: StoredServerAuthRecord): Promise<void> {
    this.records.set(serverId, record);
    return Promise.resolve();
  }

  compareAndSave(
    serverId: string,
    expectedVersion: string,
    record: StoredServerAuthRecord,
  ): Promise<boolean> {
    const existing = this.records.get(serverId);
    if (!existing || getRecordVersion(existing) !== expectedVersion) {
      return Promise.resolve(false);
    }
    this.records.set(serverId, record);
    return Promise.resolve(true);
  }

  clear(serverId: string): Promise<void> {
    this.records.delete(serverId);
    return Promise.resolve();
  }
}

export interface McpOAuthControllerOptions {
  readonly serverId: string;
  readonly serverUrl: string;
  readonly config: McpHttpAuthOAuth;
  readonly tokenStore: McpTokenStore;
  readonly interaction?: McpOAuthInteraction;
  readonly fetch: FetchLike;
  readonly redactor: SecretRedactor;
  readonly now: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export class McpOAuthController {
  private readonly normalizedServerUrl: string;
  private readonly serverOrigin: string;
  private readonly allowLoopbackHttp: boolean;
  private refreshInFlight: Promise<StoredOAuthTokens> | null = null;
  private cachedMetadata: DiscoveredOAuthMetadata | null = null;
  private authGeneration = 0;
  private persistChain: Promise<void> = Promise.resolve();

  constructor(private readonly options: McpOAuthControllerOptions) {
    const parsed = new URL(options.serverUrl);
    this.allowLoopbackHttp = parsed.protocol === "http:" && isLoopbackHost(parsed.hostname);
    assertSafeHttpEndpoint(options.serverUrl, {
      allowLoopbackHttp: this.allowLoopbackHttp,
      label: `MCP server "${options.serverId}" URL`,
    });
    this.normalizedServerUrl = normalizeUrlOriginAndPath(options.serverUrl);
    this.serverOrigin = parsed.origin;
    this.options.redactor.add(this.options.config.clientSecret);
  }

  private enqueuePersist<T>(work: () => Promise<T>): Promise<T> {
    const task = this.persistChain.then(work);
    this.persistChain = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private async saveIfCurrentGeneration(
    expectedGen: number,
    record: StoredServerAuthRecord,
    expectedPreviousVersion?: string,
  ): Promise<boolean> {
    return this.enqueuePersist(async () => {
      if (this.authGeneration !== expectedGen) {
        return false;
      }
      if (expectedPreviousVersion !== undefined) {
        return this.options.tokenStore.compareAndSave(
          this.options.serverId,
          expectedPreviousVersion,
          record,
        );
      }
      await this.options.tokenStore.save(this.options.serverId, record);
      return true;
    });
  }

  private async ensureMetadata(signal?: AbortSignal): Promise<DiscoveredOAuthMetadata> {
    if (this.cachedMetadata) {
      return this.cachedMetadata;
    }
    const discovered = await discoverOAuthMetadata({
      serverUrl: this.options.serverUrl,
      fetch: this.options.fetch,
      ...(signal ? { signal } : {}),
    });
    this.cachedMetadata = discovered;
    return discovered;
  }

  private resolveScopes(metadata: DiscoveredOAuthMetadata): readonly string[] {
    if (this.options.config.scopes && this.options.config.scopes.length > 0) {
      return this.options.config.scopes;
    }
    const prmScopes = metadata.protectedResource?.scopes_supported;
    if (prmScopes && prmScopes.length > 0) {
      return prmScopes;
    }
    return [];
  }

  private registerSecrets(
    tokens: StoredOAuthTokens | undefined,
    registration?: StoredOAuthClientRegistration,
  ): void {
    if (tokens) {
      this.options.redactor.add(tokens.accessToken);
      this.options.redactor.add(tokens.refreshToken);
    }
    if (registration) {
      this.options.redactor.add(registration.clientSecret);
    }
  }

  private assertValidBinding(record: StoredServerAuthRecord): StoredOAuthBinding {
    const binding = record.binding;
    if (!binding) {
      throw new McpAuthRequiredError(
        this.options.serverId,
        `Stored OAuth credentials for "${this.options.serverId}" lack server/issuer binding. Run "/mcp login ${this.options.serverId}" to re-authenticate.`,
      );
    }
    if (binding.serverUrl !== this.normalizedServerUrl) {
      throw new McpAuthRequiredError(
        this.options.serverId,
        `Stored OAuth credentials for "${this.options.serverId}" are bound to a different server URL. Run "/mcp login ${this.options.serverId}".`,
      );
    }
    if (
      this.options.config.clientId !== undefined &&
      binding.clientId !== this.options.config.clientId
    ) {
      throw new McpAuthRequiredError(
        this.options.serverId,
        `Stored OAuth credentials for "${this.options.serverId}" are bound to a different or missing clientId. Run "/mcp login ${this.options.serverId}".`,
      );
    }
    const parsedIssuer = assertSafeHttpEndpoint(binding.issuer, {
      allowLoopbackHttp: this.allowLoopbackHttp,
      label: `bound OAuth issuer for "${this.options.serverId}"`,
    });
    const parsedTokenEndpoint = assertSafeHttpEndpoint(binding.tokenEndpoint, {
      allowLoopbackHttp: this.allowLoopbackHttp,
      label: `bound OAuth token_endpoint for "${this.options.serverId}"`,
    });
    if (parsedTokenEndpoint.origin !== parsedIssuer.origin) {
      throw new McpAuthRequiredError(
        this.options.serverId,
        `Stored OAuth token_endpoint origin does not match bound issuer for "${this.options.serverId}". Run "/mcp login ${this.options.serverId}".`,
      );
    }
    return binding;
  }

  async getAccessToken(options?: {
    readonly forceRefresh?: boolean;
    readonly failedAccessToken?: string;
    readonly signal?: AbortSignal;
    readonly resourceMetadataUrl?: string | null;
  }): Promise<string> {
    const startGen = this.authGeneration;
    const record = await this.options.tokenStore.load(this.options.serverId);
    const tokens = record?.tokens;
    this.registerSecrets(tokens, record?.registration);

    if (!record || !tokens) {
      throw new McpAuthRequiredError(
        this.options.serverId,
        `MCP server "${this.options.serverId}" requires OAuth login. Run "/mcp login ${this.options.serverId}".`,
      );
    }

    const binding = this.assertValidBinding(record);

    if (
      options?.forceRefresh === true &&
      options.failedAccessToken !== undefined &&
      tokens.accessToken !== options.failedAccessToken
    ) {
      return tokens.accessToken;
    }

    if (options?.resourceMetadataUrl) {
      const probed = await discoverOAuthMetadata({
        serverUrl: this.options.serverUrl,
        fetch: this.options.fetch,
        resourceMetadataUrl: options.resourceMetadataUrl,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (
        normalizeUrlOriginAndPath(probed.authorizationServerUrl) !==
          normalizeUrlOriginAndPath(binding.issuer) ||
        normalizeUrlOriginAndPath(probed.resourceUrl) !==
          normalizeUrlOriginAndPath(binding.resourceUrl) ||
        probed.authorizationServer.token_endpoint !== binding.tokenEndpoint
      ) {
        throw new McpAuthRequiredError(
          this.options.serverId,
          `OAuth issuer or resource binding changed for "${this.options.serverId}". Run "/mcp login ${this.options.serverId}".`,
        );
      }
    }

    const nowMs = this.options.now();
    const needsRefresh =
      options?.forceRefresh === true ||
      (tokens.expiresAtMs !== undefined && tokens.expiresAtMs - nowMs <= REFRESH_SKEW_MS);

    if (!needsRefresh) {
      return tokens.accessToken;
    }

    if (!tokens.refreshToken) {
      throw new McpAuthRequiredError(
        this.options.serverId,
        `OAuth token for MCP server "${this.options.serverId}" expired and no refresh token is available. Run "/mcp login ${this.options.serverId}".`,
      );
    }

    const refreshed = await this.refreshTokens(
      startGen,
      getRecordVersion(record),
      tokens.refreshToken,
      binding,
      record.registration,
      options?.signal,
    );
    return refreshed.accessToken;
  }

  private refreshTokens(
    expectedGen: number,
    expectedRecordVersion: string,
    refreshToken: string,
    binding: StoredOAuthBinding,
    registration: StoredOAuthClientRegistration | undefined,
    signal?: AbortSignal,
  ): Promise<StoredOAuthTokens> {
    if (this.refreshInFlight) {
      return raceWithAbort(this.refreshInFlight, signal);
    }

    const work = (async (): Promise<StoredOAuthTokens> => {
      const clientId = binding.clientId ?? registration?.clientId;
      const clientSecret = this.options.config.clientSecret ?? registration?.clientSecret;
      if (!clientId) {
        throw new McpAuthRequiredError(
          this.options.serverId,
          `Missing OAuth clientId to refresh token for "${this.options.serverId}".`,
        );
      }
      if (
        this.options.config.clientId !== undefined &&
        this.options.config.clientId !== clientId
      ) {
        throw new McpAuthRequiredError(
          this.options.serverId,
          `OAuth clientId changed for "${this.options.serverId}". Run "/mcp login ${this.options.serverId}".`,
        );
      }
      if (
        registration?.clientSecretExpiresAtSec !== undefined &&
        registration.clientSecretExpiresAtSec * 1000 <= this.options.now()
      ) {
        throw new McpAuthRequiredError(
          this.options.serverId,
          `OAuth dynamic client secret expired for "${this.options.serverId}". Run "/mcp login ${this.options.serverId}".`,
        );
      }

      assertSafeHttpEndpoint(binding.tokenEndpoint, {
        allowLoopbackHttp: this.allowLoopbackHttp,
        label: `bound OAuth token_endpoint for "${this.options.serverId}"`,
      });

      const body = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: clientId,
      });
      if (
        clientSecret &&
        (registration?.tokenEndpointAuthMethod ?? "client_secret_post") !== "none"
      ) {
        body.set("client_secret", clientSecret);
      }
      if (binding.resourceUrl) {
        body.set("resource", binding.resourceUrl);
      }

      const res = await this.options.fetch(binding.tokenEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        redirect: "error",
        body: body.toString(),
        signal: AbortSignal.timeout(REFRESH_REQUEST_TIMEOUT_MS),
      });

      const payload = await parseOAuthResponseBody(res);
      if (!res.ok || typeof payload["error"] === "string") {
        throw new McpAuthRequiredError(
          this.options.serverId,
          `OAuth token refresh failed for "${this.options.serverId}". Run "/mcp login ${this.options.serverId}".`,
        );
      }

      const nextTokens = parseTokenPayload(payload, this.options.now(), refreshToken);
      this.registerSecrets(nextTokens, registration);
      const saved = await this.saveIfCurrentGeneration(
        expectedGen,
        {
          tokens: nextTokens,
          ...(registration ? { registration } : {}),
          binding,
          version: createAuthRecordVersion(),
          updatedAt: new Date(this.options.now()).toISOString(),
        },
        expectedRecordVersion,
      );
      if (!saved) {
        throw new McpAuthRequiredError(
          this.options.serverId,
          `OAuth session for "${this.options.serverId}" was reset or updated concurrently during refresh.`,
        );
      }
      return nextTokens;
    })();

    const inflight = work.finally(() => {
      if (this.refreshInFlight === inflight) {
        this.refreshInFlight = null;
      }
    });
    this.refreshInFlight = inflight;
    return raceWithAbort(inflight, signal);
  }

  async login(signal?: AbortSignal): Promise<StoredOAuthTokens> {
    const loginGen = ++this.authGeneration;
    this.cachedMetadata = null;
    this.refreshInFlight = null;
    const metadata = await this.ensureMetadata(signal);
    const asMeta = metadata.authorizationServer;
    const requestedFlow = this.options.config.flow ?? "auto";
    const supportsDevice = typeof asMeta.device_authorization_endpoint === "string";
    const hasStaticClient =
      typeof this.options.config.clientId === "string" && this.options.config.clientId.length > 0;
    const hasClientSecret =
      typeof this.options.config.clientSecret === "string" &&
      this.options.config.clientSecret.length > 0;

    const useDeviceFlow =
      requestedFlow === "device" ||
      (requestedFlow === "auto" &&
        supportsDevice &&
        hasStaticClient &&
        !hasClientSecret &&
        !asMeta.registration_endpoint);

    if (useDeviceFlow) {
      return this.loginWithDeviceFlow(loginGen, metadata, signal);
    }
    return this.loginWithPkceFlow(loginGen, metadata, signal);
  }

  private async loginWithDeviceFlow(
    loginGen: number,
    metadata: DiscoveredOAuthMetadata,
    signal?: AbortSignal,
  ): Promise<StoredOAuthTokens> {
    const deviceEndpoint = metadata.authorizationServer.device_authorization_endpoint;
    const tokenEndpoint = metadata.authorizationServer.token_endpoint;
    const clientId = this.options.config.clientId;
    if (!deviceEndpoint || !tokenEndpoint) {
      throw new Error(
        `Authorization server for "${this.options.serverId}" does not support OAuth Device Flow.`,
      );
    }
    if (!clientId) {
      throw new Error(
        `OAuth Device Flow for "${this.options.serverId}" requires a configured clientId.`,
      );
    }

    const scopes = this.resolveScopes(metadata);
    const startParams = new URLSearchParams({ client_id: clientId });
    if (scopes.length > 0) {
      startParams.set("scope", scopes.join(" "));
    }

    const startRes = await this.options.fetch(deviceEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      redirect: "error",
      body: startParams.toString(),
      ...(signal ? { signal } : {}),
    });

    const startPayload = await parseOAuthResponseBody(startRes);
    const deviceCode = startPayload["device_code"];
    const userCode = startPayload["user_code"];
    const verificationUri = startPayload["verification_uri"];
    const verificationUriComplete =
      typeof startPayload["verification_uri_complete"] === "string"
        ? startPayload["verification_uri_complete"]
        : undefined;
    const rawExpires =
      typeof startPayload["expires_in"] === "number" && startPayload["expires_in"] > 0
        ? startPayload["expires_in"]
        : 900;
    const expiresInSec = Math.min(rawExpires, MAX_DEVICE_WAIT_SEC);
    let intervalSec =
      typeof startPayload["interval"] === "number" && startPayload["interval"] >= 1
        ? startPayload["interval"]
        : 5;

    if (
      !startRes.ok ||
      typeof deviceCode !== "string" ||
      typeof userCode !== "string" ||
      typeof verificationUri !== "string"
    ) {
      const err =
        typeof startPayload["error"] === "string"
          ? startPayload["error"]
          : `HTTP ${startRes.status}`;
      const desc =
        typeof startPayload["error_description"] === "string"
          ? `: ${startPayload["error_description"]}`
          : "";
      throw new Error(
        this.options.redactor.redact(`OAuth Device Flow initialization failed (${err}${desc}).`),
      );
    }

    assertSafeHttpEndpoint(verificationUri, {
      allowLoopbackHttp: this.allowLoopbackHttp,
      label: "OAuth device verification_uri",
    });
    if (verificationUriComplete !== undefined) {
      assertSafeHttpEndpoint(verificationUriComplete, {
        allowLoopbackHttp: this.allowLoopbackHttp,
        label: "OAuth device verification_uri_complete",
      });
    }

    if (this.options.interaction?.showDeviceCode) {
      await this.options.interaction.showDeviceCode({
        serverId: this.options.serverId,
        verificationUri,
        ...(verificationUriComplete ? { verificationUriComplete } : {}),
        userCode,
        expiresInSec,
      });
    }
    if (this.options.interaction?.openAuthorizationUrl) {
      await this.options.interaction.openAuthorizationUrl(
        verificationUriComplete ?? verificationUri,
        this.options.serverId,
      );
    }

    const sleepFn = this.options.sleep ?? defaultSleep;
    const deadlineMs = this.options.now() + expiresInSec * 1000;

    while (this.options.now() < deadlineMs) {
      await sleepFn(intervalSec * 1000, signal);
      if (this.authGeneration !== loginGen) {
        throw new McpAuthRequiredError(
          this.options.serverId,
          `OAuth login for "${this.options.serverId}" was cancelled by logout.`,
        );
      }
      const pollParams = new URLSearchParams({
        client_id: clientId,
        device_code: deviceCode,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      });
      const pollRes = await this.options.fetch(tokenEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        redirect: "error",
        body: pollParams.toString(),
        ...(signal ? { signal } : {}),
      });
      const pollPayload = await parseOAuthResponseBody(pollRes);
      const errCode = typeof pollPayload["error"] === "string" ? pollPayload["error"] : null;
      if (errCode === "authorization_pending" && (pollRes.status === 200 || pollRes.status === 400)) {
        continue;
      }
      if (errCode === "slow_down" && (pollRes.status === 200 || pollRes.status === 400)) {
        intervalSec += 5;
        continue;
      }
      if (!pollRes.ok || errCode !== null) {
        const codeText = errCode ?? `HTTP ${pollRes.status}`;
        const desc =
          typeof pollPayload["error_description"] === "string"
            ? `: ${pollPayload["error_description"]}`
            : "";
        throw new Error(
          this.options.redactor.redact(`OAuth Device Flow failed (${codeText}${desc}).`),
        );
      }

      const tokens = parseTokenPayload(pollPayload, this.options.now());
      this.registerSecrets(tokens);
      const binding: StoredOAuthBinding = {
        serverUrl: this.normalizedServerUrl,
        resourceUrl: metadata.resourceUrl,
        issuer: metadata.authorizationServerUrl,
        tokenEndpoint,
        clientId,
      };
      const saved = await this.saveIfCurrentGeneration(loginGen, {
        tokens,
        registration: { clientId, tokenEndpointAuthMethod: "none" },
        binding,
        version: createAuthRecordVersion(),
        updatedAt: new Date(this.options.now()).toISOString(),
      });
      if (!saved) {
        throw new McpAuthRequiredError(
          this.options.serverId,
          `OAuth login for "${this.options.serverId}" was discarded because logout occurred.`,
        );
      }
      return tokens;
    }

    throw new Error(`OAuth Device Flow timed out for MCP server "${this.options.serverId}".`);
  }

  private async loginWithPkceFlow(
    loginGen: number,
    metadata: DiscoveredOAuthMetadata,
    signal?: AbortSignal,
  ): Promise<StoredOAuthTokens> {
    const authEndpoint = metadata.authorizationServer.authorization_endpoint;
    const tokenEndpoint = metadata.authorizationServer.token_endpoint;
    if (!authEndpoint || !tokenEndpoint) {
      throw new Error(
        `Authorization server for "${this.options.serverId}" does not expose authorization_endpoint and token_endpoint.`,
      );
    }

    const state = toBase64Url(randomBytes(24));
    const pkce = createPkcePair();
    const callbackHost = this.options.config.callbackHost ?? DEFAULT_CALLBACK_HOST;
    const callbackPort = this.options.config.callbackPort ?? 0;
    const callbackPath = this.options.config.callbackPath ?? DEFAULT_CALLBACK_PATH;

    const loopback = waitForLoopbackCallback({
      host: callbackHost,
      port: callbackPort,
      callbackPath,
      expectedState: state,
      expectedIssuer: metadata.authorizationServerUrl,
      requireIssParam:
        metadata.authorizationServer.authorization_response_iss_parameter_supported === true,
      timeoutMs: DEFAULT_AUTH_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
    });

    try {
      const existing = await this.options.tokenStore.load(this.options.serverId);
      let registration: StoredOAuthClientRegistration | undefined;

      if (this.options.config.clientId) {
        registration = {
          clientId: this.options.config.clientId,
          ...(this.options.config.clientSecret
            ? {
                clientSecret: this.options.config.clientSecret,
                tokenEndpointAuthMethod: "client_secret_post",
              }
            : { tokenEndpointAuthMethod: "none" }),
          redirectUri: loopback.redirectUri,
        };
      } else if (
        existing?.registration &&
        existing.binding?.issuer === metadata.authorizationServerUrl &&
        existing.registration.redirectUri === loopback.redirectUri
      ) {
        registration = existing.registration;
      } else if (metadata.authorizationServer.registration_endpoint) {
        registration = await dynamicRegisterClient({
          registrationEndpoint: metadata.authorizationServer.registration_endpoint,
          redirectUri: loopback.redirectUri,
          allowLoopbackHttp: this.allowLoopbackHttp,
          fetch: this.options.fetch,
          redactor: this.options.redactor,
          ...(signal ? { signal } : {}),
        });
      } else {
        throw new Error(
          `Authorization server "${metadata.authorizationServerUrl}" does not support Dynamic Client Registration (RFC 7591). Configure a static clientId (or use PAT bearer auth) for "${this.options.serverId}".`,
        );
      }

      this.registerSecrets(undefined, registration);

      const authUrl = new URL(authEndpoint);
      authUrl.searchParams.set("response_type", "code");
      authUrl.searchParams.set("client_id", registration.clientId);
      authUrl.searchParams.set("redirect_uri", loopback.redirectUri);
      authUrl.searchParams.set("state", state);
      authUrl.searchParams.set("code_challenge", pkce.codeChallenge);
      authUrl.searchParams.set("code_challenge_method", "S256");
      const scopes = this.resolveScopes(metadata);
      if (scopes.length > 0) {
        authUrl.searchParams.set("scope", scopes.join(" "));
      }
      if (metadata.resourceUrl) {
        authUrl.searchParams.set("resource", metadata.resourceUrl);
      }

      assertSafeHttpEndpoint(authUrl.toString(), {
        allowLoopbackHttp: this.allowLoopbackHttp,
        label: "OAuth authorization URL",
      });

      if (this.options.interaction?.openAuthorizationUrl) {
        await this.options.interaction.openAuthorizationUrl(
          authUrl.toString(),
          this.options.serverId,
        );
      }

      const code = await loopback.waitForCode;
      if (this.authGeneration !== loginGen) {
        throw new McpAuthRequiredError(
          this.options.serverId,
          `OAuth login for "${this.options.serverId}" was cancelled by logout.`,
        );
      }

      const tokenParams = new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: loopback.redirectUri,
        client_id: registration.clientId,
        code_verifier: pkce.codeVerifier,
      });
      if (
        registration.clientSecret &&
        (registration.tokenEndpointAuthMethod ?? "client_secret_post") !== "none"
      ) {
        tokenParams.set("client_secret", registration.clientSecret);
      }
      if (metadata.resourceUrl) {
        tokenParams.set("resource", metadata.resourceUrl);
      }

      const tokenRes = await this.options.fetch(tokenEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        redirect: "error",
        body: tokenParams.toString(),
        ...(signal ? { signal } : {}),
      });

      const tokenPayload = await parseOAuthResponseBody(tokenRes);
      if (!tokenRes.ok || typeof tokenPayload["error"] === "string") {
        const err =
          typeof tokenPayload["error"] === "string"
            ? tokenPayload["error"]
            : `HTTP ${tokenRes.status}`;
        const desc =
          typeof tokenPayload["error_description"] === "string"
            ? `: ${tokenPayload["error_description"]}`
            : "";
        throw new Error(
          this.options.redactor.redact(`OAuth token exchange failed (${err}${desc}).`),
        );
      }

      const tokens = parseTokenPayload(tokenPayload, this.options.now());
      this.registerSecrets(tokens, registration);
      const binding: StoredOAuthBinding = {
        serverUrl: this.normalizedServerUrl,
        resourceUrl: metadata.resourceUrl,
        issuer: metadata.authorizationServerUrl,
        tokenEndpoint,
        clientId: registration.clientId,
      };
      const saved = await this.saveIfCurrentGeneration(loginGen, {
        tokens,
        registration,
        binding,
        version: createAuthRecordVersion(),
        updatedAt: new Date(this.options.now()).toISOString(),
      });
      if (!saved) {
        throw new McpAuthRequiredError(
          this.options.serverId,
          `OAuth login for "${this.options.serverId}" was discarded because logout occurred.`,
        );
      }
      return tokens;
    } finally {
      loopback.close();
    }
  }

  async logout(): Promise<void> {
    this.authGeneration++;
    this.cachedMetadata = null;
    this.refreshInFlight = null;
    await this.enqueuePersist(async () => {
      await this.options.tokenStore.clear(this.options.serverId);
    });
  }

  createAuthorizedFetch(): FetchLike {
    return async (input, init) => {
      const requestUrlStr =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const parsedTarget = assertSafeHttpEndpoint(requestUrlStr, {
        allowLoopbackHttp: this.allowLoopbackHttp,
        label: `MCP authorized request for "${this.options.serverId}"`,
      });
      if (parsedTarget.origin !== this.serverOrigin) {
        throw new Error(
          `Refusing to send MCP OAuth credentials for "${this.options.serverId}" to foreign origin "${parsedTarget.origin}".`,
        );
      }

      const signal = init?.signal ?? undefined;
      const accessToken = await this.getAccessToken({
        ...(signal ? { signal } : {}),
      });

      const buildHeaders = (token: string): Headers => {
        const headers = new Headers(init?.headers);
        headers.set("Authorization", `Bearer ${token}`);
        return headers;
      };

      const firstRes = await this.options.fetch(input, {
        ...init,
        headers: buildHeaders(accessToken),
        redirect: "error",
      });

      if (firstRes.status !== 401) {
        return firstRes;
      }

      const prmUrl = parseResourceMetadataHeader(firstRes.headers.get("www-authenticate"));
      await firstRes.body?.cancel().catch(() => undefined);

      const refreshedToken = await this.getAccessToken({
        forceRefresh: true,
        failedAccessToken: accessToken,
        ...(signal ? { signal } : {}),
        ...(prmUrl ? { resourceMetadataUrl: prmUrl } : {}),
      });

      return this.options.fetch(input, {
        ...init,
        headers: buildHeaders(refreshedToken),
        redirect: "error",
      });
    };
  }
}
