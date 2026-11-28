import type { ImageInput, ImageMediaType } from "../../core/types.ts";
import {
  DEFAULT_MAX_IMAGE_BYTES,
  validateImageBytes,
} from "../../runtime/image-validation.ts";
import type { ToolReturnValue } from "../../runtime/types.ts";
import { wrapUntrustedMcpContent } from "./naming.ts";
import type { SecretRedactor } from "./naming.ts";

export const DEFAULT_MAX_RAW_MCP_OUTPUT_CHARS = 200_000;
const DEFAULT_MAX_TOTAL_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_IMAGES_PER_RESULT = 8;
const MCP_IMAGE_VISIBILITY_NOTE =
  "Note: Returned image(s) are only visible to your model context for internal visual inspection; the user in this plain-text terminal cannot see them. If the user needs to view them, provide a clickable Markdown link to the local file path (if available) or describe the relevant details in text.";

const SUPPORTED_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set<ImageMediaType>([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

const CANONICAL_BASE64_RE =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSupportedImageMimeType(value: string): value is ImageMediaType {
  return SUPPORTED_IMAGE_MIME_TYPES.has(value);
}

function estimateBase64DecodedBytes(dataBase64: string): number {
  const len = dataBase64.length;
  if (len === 0) return 0;
  let padding = 0;
  if (dataBase64.endsWith("==")) padding = 2;
  else if (dataBase64.endsWith("=")) padding = 1;
  return Math.max(0, Math.floor((len * 3) / 4) - padding);
}

function decodeValidatedImage(
  mimeType: string,
  dataBase64: string,
  maxImageBytes: number,
  remainingTotalBytes: number,
):
  | { readonly ok: true; readonly image: ImageInput; readonly byteLength: number }
  | { readonly ok: false; readonly reason: string } {
  if (!isSupportedImageMimeType(mimeType)) {
    return { ok: false, reason: `unsupported media type "${mimeType}"` };
  }
  const estimatedBytes = estimateBase64DecodedBytes(dataBase64);
  if (estimatedBytes > maxImageBytes) {
    return { ok: false, reason: `image exceeds ${maxImageBytes} bytes limit` };
  }
  if (estimatedBytes > remainingTotalBytes) {
    return { ok: false, reason: "total image byte budget exceeded for this tool result" };
  }
  if (!CANONICAL_BASE64_RE.test(dataBase64)) {
    return { ok: false, reason: "invalid canonical base64 payload" };
  }
  const bytes = Uint8Array.from(Buffer.from(dataBase64, "base64"));
  if (Buffer.from(bytes).toString("base64") !== dataBase64) {
    return { ok: false, reason: "non-canonical base64 encoding" };
  }
  if (bytes.byteLength > maxImageBytes) {
    return { ok: false, reason: `image exceeds ${maxImageBytes} bytes limit` };
  }
  if (bytes.byteLength > remainingTotalBytes) {
    return { ok: false, reason: "total image byte budget exceeded for this tool result" };
  }
  try {
    validateImageBytes(bytes, mimeType, maxImageBytes, "MCP image block");
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  return { ok: true, image: { mediaType: mimeType, dataBase64 }, byteLength: bytes.byteLength };
}

function capText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let cut = maxChars;
  const code = text.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    cut--;
  }
  return `${text.slice(0, cut)}\n...[MCP output capped at ${maxChars} chars; omitted ${text.length - cut} chars]`;
}

export interface AdaptCallToolResultOptions {
  readonly toolName: string;
  readonly redactor: SecretRedactor;
  readonly maxImageBytes?: number;
  readonly maxTotalImageBytes?: number;
  readonly maxRawOutputChars?: number;
}

export function adaptCallToolResult(
  rawResult: unknown,
  options: AdaptCallToolResultOptions,
): ToolReturnValue {
  const maxImageBytes = options.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES;
  const maxTotalImageBytes = options.maxTotalImageBytes ?? DEFAULT_MAX_TOTAL_IMAGE_BYTES;
  const maxRawOutputChars = options.maxRawOutputChars ?? DEFAULT_MAX_RAW_MCP_OUTPUT_CHARS;

  if (!isPlainRecord(rawResult)) {
    throw new Error(
      options.redactor.redact(`MCP tool "${options.toolName}" returned a non-object result.`),
    );
  }

  if ("toolResult" in rawResult && !("content" in rawResult)) {
    const serialized =
      typeof rawResult["toolResult"] === "string"
        ? rawResult["toolResult"]
        : JSON.stringify(rawResult["toolResult"], null, 2);
    const bounded = capText(options.redactor.redact(serialized ?? ""), maxRawOutputChars);
    return wrapUntrustedMcpContent(options.toolName, bounded);
  }

  const isError = rawResult["isError"] === true;
  const rawContent = rawResult["content"];
  const textParts: string[] = [];
  const images: ImageInput[] = [];
  let accumulatedChars = 0;
  let omittedChars = 0;
  let remainingImageBytes = maxTotalImageBytes;

  const pushTextPart = (rawPart: string): void => {
    const clean = options.redactor.redact(rawPart);
    if (accumulatedChars >= maxRawOutputChars) {
      omittedChars += clean.length;
      return;
    }
    const separatorLen = textParts.length > 0 ? 1 : 0;
    const budget = maxRawOutputChars - accumulatedChars - separatorLen;
    if (clean.length <= budget) {
      textParts.push(clean);
      accumulatedChars += clean.length + separatorLen;
      return;
    }
    let cut = Math.max(0, budget);
    if (cut > 0) {
      const code = clean.charCodeAt(cut - 1);
      if (code >= 0xd800 && code <= 0xdbff) {
        cut--;
      }
      textParts.push(clean.slice(0, cut));
      accumulatedChars += cut + separatorLen;
    }
    omittedChars += clean.length - cut;
  };

  if (Array.isArray(rawContent)) {
    for (const item of rawContent) {
      if (!isPlainRecord(item) || typeof item["type"] !== "string") {
        pushTextPart("[unsupported MCP content block]");
        continue;
      }
      switch (item["type"]) {
        case "text": {
          if (typeof item["text"] === "string") {
            pushTextPart(item["text"]);
          }
          break;
        }
        case "image": {
          const mimeType = typeof item["mimeType"] === "string" ? item["mimeType"] : "";
          const data = typeof item["data"] === "string" ? item["data"] : "";
          if (isError) {
            pushTextPart(`[image omitted in error result: ${mimeType || "unknown"}]`);
            break;
          }
          if (images.length >= MAX_IMAGES_PER_RESULT) {
            pushTextPart(`[image unavailable: image count exceeds ${MAX_IMAGES_PER_RESULT} limit]`);
            break;
          }
          const decoded = decodeValidatedImage(mimeType, data, maxImageBytes, remainingImageBytes);
          if (decoded.ok) {
            images.push(decoded.image);
            remainingImageBytes -= decoded.byteLength;
          } else {
            pushTextPart(`[image unavailable: ${decoded.reason}]`);
          }
          break;
        }
        case "resource_link": {
          const name = typeof item["name"] === "string" ? item["name"] : "resource";
          const uri = typeof item["uri"] === "string" ? item["uri"] : "";
          const description =
            typeof item["description"] === "string" && item["description"].trim().length > 0
              ? ` - ${item["description"].trim()}`
              : "";
          pushTextPart(`Resource link: ${name} (${uri})${description}`);
          break;
        }
        case "resource": {
          const res = item["resource"];
          if (isPlainRecord(res) && typeof res["uri"] === "string") {
            if (typeof res["text"] === "string") {
              pushTextPart(`[resource ${res["uri"]}]\n${res["text"]}`);
            } else {
              const mime =
                typeof res["mimeType"] === "string" ? res["mimeType"] : "application/octet-stream";
              pushTextPart(`[binary embedded resource omitted: ${res["uri"]} (${mime})]`);
            }
          } else {
            pushTextPart("[invalid embedded resource block]");
          }
          break;
        }
        case "audio": {
          const mime = typeof item["mimeType"] === "string" ? item["mimeType"] : "unknown";
          pushTextPart(`[audio content unsupported: ${mime}]`);
          break;
        }
        default: {
          pushTextPart(`[unsupported MCP content type: ${item["type"]}]`);
          break;
        }
      }
    }
  }

  const structuredContent = rawResult["structuredContent"];
  if (structuredContent !== undefined && textParts.length === 0) {
    pushTextPart(JSON.stringify(structuredContent, null, 2));
  }

  let combinedText =
    textParts.length > 0
      ? textParts.join("\n")
      : images.length > 0
        ? `[returned ${images.length} image(s)]`
        : `(${options.toolName} returned no content)`;
  if (omittedChars > 0) {
    combinedText = `${combinedText}\n...[MCP output capped at ${maxRawOutputChars} chars; omitted ${omittedChars} chars]`;
  }

  const sanitizedText = options.redactor.redact(combinedText);
  const wrapped = wrapUntrustedMcpContent(options.toolName, sanitizedText);

  if (isError) {
    throw new Error(wrapped);
  }

  if (images.length > 0) {
    return {
      output: `${wrapped}\n${MCP_IMAGE_VISIBILITY_NOTE}`,
      images,
    };
  }

  return wrapped;
}
