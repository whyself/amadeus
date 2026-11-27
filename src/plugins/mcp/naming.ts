import { createHash } from "node:crypto";

const SERVER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const MAX_PUBLIC_NAME_LENGTH = 64;
const INVALID_NAME_CHARS = /[^A-Za-z0-9_-]/g;
const HASH_LENGTH = 12;
const RESERVED_RESOURCE_ACTIONS = new Set(["list_resources", "read_resource"]);
const CLOSING_UNTRUSTED_TAG_RE = /<\/\s*untrusted_content\b/gi;
const BLOCKED_METADATA_HOSTS = new Set([
  "169.254.169.254",
  "169.254.170.2",
  "0.0.0.0",
  "::",
  "[::]",
  "fd00:ec2::254",
  "[fd00:ec2::254]",
  "metadata.google.internal",
  "metadata.goog",
]);

const SENSITIVE_ENV_NAME_RE =
  /(?:^|_)(?:KEY|PASSWORD|PASSWD|SECRET|TOKEN|AUTH|COOKIE|CREDENTIAL|PRIVATE)(?:$|_)|^AMADEUS_/i;

const WINDOWS_SAFE_BASE_ENV_KEYS = new Set([
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "WINDIR",
  "COMSPEC",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "HOME",
  "HOMEDRIVE",
  "HOMEPATH",
  "LOCALAPPDATA",
  "APPDATA",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "COMMONPROGRAMFILES",
  "OS",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "LANG",
  "LC_ALL",
  "TERM",
  "NO_COLOR",
]);

export function validateServerId(serverId: string): void {
  if (!SERVER_ID_RE.test(serverId) || serverId.includes("__") || serverId.endsWith("_")) {
    throw new Error(
      `Invalid MCP server id "${serverId}": expected 1-32 lowercase [a-z0-9_-] characters starting with [a-z0-9], without "__" or trailing "_".`,
    );
  }
}

export function mcpResourcePolicyName(
  serverId: string,
  action: "list_resources" | "read_resource",
): string {
  validateServerId(serverId);
  return `mcp__${serverId}__${action}`;
}

export function publicToolName(serverId: string, rawName: string): string {
  validateServerId(serverId);
  const joined = `mcp__${serverId}__${rawName}`;
  const normalized = joined.replace(INVALID_NAME_CHARS, "_");
  const collidesReserved = RESERVED_RESOURCE_ACTIONS.has(rawName);
  if (!collidesReserved && normalized === joined && normalized.length <= MAX_PUBLIC_NAME_LENGTH) {
    return normalized;
  }
  const hash = createHash("sha256")
    .update(`${serverId}\0${rawName}`)
    .digest("hex")
    .slice(0, HASH_LENGTH);
  return `${normalized.slice(0, MAX_PUBLIC_NAME_LENGTH - HASH_LENGTH - 1)}_${hash}`;
}

export function isLoopbackIpLiteral(hostname: string): boolean {
  const clean = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return clean === "127.0.0.1" || clean === "::1";
}

export function isLoopbackHost(hostname: string): boolean {
  const clean = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return clean === "127.0.0.1" || clean === "::1" || clean === "localhost";
}

export function normalizeUrlOriginAndPath(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  parsed.hash = "";
  const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
  return `${parsed.origin}${pathname}${parsed.search}`;
}

export function assertSafeHttpEndpoint(
  rawUrl: string,
  options: { readonly allowLoopbackHttp: boolean; readonly label: string },
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL for ${options.label}.`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(
      `Unsupported URL protocol "${parsed.protocol}" for ${options.label}: expected https.`,
    );
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new Error(`URL credentials are forbidden for ${options.label}.`);
  }
  const hostLower = parsed.hostname.toLowerCase();
  if (BLOCKED_METADATA_HOSTS.has(hostLower) || hostLower.startsWith("169.254.")) {
    throw new Error(`Blocked destination host "${parsed.hostname}" for ${options.label}.`);
  }
  if (parsed.protocol === "http:") {
    if (!options.allowLoopbackHttp || !isLoopbackHost(hostLower)) {
      throw new Error(
        `Insecure plain HTTP URL is not allowed for ${options.label}; use HTTPS.`,
      );
    }
  }
  return parsed;
}

const BIDI_AND_BOM_RE = /[\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

export function sanitizeMcpInstructionText(raw: string): string {
  const normalized = raw.replace(/\r\n?/g, "\n");
  let out = "";
  let i = 0;
  while (i < normalized.length) {
    const code = normalized.charCodeAt(i);
    if (code === 0x1b) {
      const next = normalized.charCodeAt(i + 1);
      if (next === 0x5b) {
        i += 2;
        while (i < normalized.length) {
          const c = normalized.charCodeAt(i);
          i += 1;
          if (c >= 0x40 && c <= 0x7e) break;
        }
        continue;
      }
      if (next === 0x5d) {
        i += 2;
        while (i < normalized.length) {
          const c = normalized.charCodeAt(i);
          if (c === 0x07) {
            i += 1;
            break;
          }
          if (c === 0x1b && normalized.charCodeAt(i + 1) === 0x5c) {
            i += 2;
            break;
          }
          i += 1;
        }
        continue;
      }
      i += next >= 0x40 && next <= 0x5f ? 2 : 1;
      continue;
    }
    if (code === 9 || code === 10) {
      out += normalized[i];
      i += 1;
      continue;
    }
    if (code < 32 || code === 127 || (code >= 0x80 && code <= 0x9f)) {
      i += 1;
      continue;
    }
    out += normalized[i];
    i += 1;
  }
  return out.replace(BIDI_AND_BOM_RE, "").trim();
}

export function wrapUntrustedMcpContent(source: string, content: string): string {
  const safeSource = source.replace(/[^A-Za-z0-9:._-]/g, "_");
  const escaped = content.replace(CLOSING_UNTRUSTED_TAG_RE, "<\\/untrusted_content");
  return `<untrusted_content source="${safeSource}">\n${escaped}\n</untrusted_content>`;
}

export function scrubSubprocessEnv(
  parentEnv: Readonly<Record<string, string | undefined>>,
  explicitEnv?: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(parentEnv)) {
    if (value === undefined) continue;
    if (SENSITIVE_ENV_NAME_RE.test(key)) continue;
    if (WINDOWS_SAFE_BASE_ENV_KEYS.has(key.toUpperCase())) {
      out[key] = value;
    }
  }
  if (explicitEnv) {
    for (const [key, value] of Object.entries(explicitEnv)) {
      out[key] = value;
    }
  }
  return out;
}

export class SecretRedactor {
  private readonly secrets = new Set<string>();

  constructor(initialSecrets?: readonly string[]) {
    if (initialSecrets) {
      for (const secret of initialSecrets) {
        this.add(secret);
      }
    }
  }

  add(secret: string | undefined): void {
    if (!secret) return;
    const trimmed = secret.trim();
    if (trimmed.length < 4) return;
    this.secrets.add(trimmed);
    const sanitized = sanitizeMcpInstructionText(trimmed);
    if (sanitized !== trimmed && sanitized.length >= 4) {
      this.secrets.add(sanitized);
    }
    const encoded = encodeURIComponent(trimmed);
    if (encoded !== trimmed && encoded.length >= 4) {
      this.secrets.add(encoded);
    }
  }

  redact(text: string): string {
    if (this.secrets.size === 0 || text.length === 0) return text;
    let out = text;
    const ordered = [...this.secrets].sort((a, b) => b.length - a.length);
    for (const secret of ordered) {
      if (out.includes(secret)) {
        out = out.split(secret).join("[redacted]");
      }
    }
    return out;
  }
}

export function formatMcpError(error: unknown, redactor: SecretRedactor): string {
  const raw = error instanceof Error ? error.message : String(error);
  return redactor.redact(raw);
}
