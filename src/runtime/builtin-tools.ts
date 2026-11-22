import { dlopen, FFIType, ptr } from "bun:ffi";
import { cp, lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ImageMediaType } from "../core/types.ts";
import { evaluatePathAccess } from "./path-policy.ts";
import { mergeTightenOnly } from "./permission.ts";
import type {
  AgentPlugin,
  PathPolicyConfig,
  PreToolUseHook,
  ToolDefinition,
  ToolRiskLevel,
} from "./types.ts";

export type BuiltinToolName =
  | "get_current_time"
  | "read_file"
  | "read_image"
  | "list_dir"
  | "search_files"
  | "write_file"
  | "edit_file"
  | "move_file"
  | "trash_file";

export interface BuiltinToolsOptions {
  readonly pathPolicy?: PathPolicyConfig;
  readonly riskLevels?: Readonly<Partial<Record<BuiltinToolName, ToolRiskLevel>>>;
  readonly preToolUseHooks?: Readonly<Partial<Record<BuiltinToolName, PreToolUseHook | null>>>;
  readonly maxFileBytes?: number;
  readonly maxImageBytes?: number;
  readonly maxReadLines?: number;
  readonly maxSearchResults?: number;
  readonly now?: () => Date;
  readonly moveToTrash?: (targetPath: string) => Promise<void>;
}

const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_READ_LINES = 800;
const DEFAULT_MAX_SEARCH_RESULTS = 50;
const SKIPPED_SEARCH_DIRS = new Set([".git", "node_modules", "dist", ".next", ".turbo"]);

const IMAGE_EXT_TO_MEDIA_TYPE: Readonly<Record<string, ImageMediaType>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

function requireStringArg(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Argument "${key}" must be a non-empty string.`);
  }
  return value;
}

function optionalPositiveInt(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error(`Argument "${key}" must be a positive integer.`);
  }
  return value;
}

function optionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new Error(`Argument "${key}" must be a boolean.`);
  }
  return value;
}

async function ensureDir(dirPath: string): Promise<void> {
  try {
    await mkdir(dirPath, { recursive: true });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      const info = await stat(dirPath);
      if (info.isDirectory()) return;
    }
    throw error;
  }
}

function decodeStrictUtf8(bytes: Uint8Array, filePath: string): string {
  if (bytes.includes(0)) {
    throw new Error(`File "${filePath}" appears to be binary and cannot be read as UTF-8 text.`);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`File "${filePath}" is not valid UTF-8 text.`);
  }
}

async function readUtf8TextFile(filePath: string, maxFileBytes: number): Promise<string> {
  const resolved = path.resolve(filePath);
  const info = await stat(resolved);
  if (!info.isFile()) {
    throw new Error(`Path "${resolved}" is not a file.`);
  }
  if (info.size > maxFileBytes) {
    throw new Error(`File "${resolved}" exceeds max text size (${info.size} > ${maxFileBytes} bytes).`);
  }
  const bytes = await readFile(resolved);
  return decodeStrictUtf8(bytes, resolved);
}

function createGetCurrentTimeTool(now: () => Date): ToolDefinition {
  return {
    name: "get_current_time",
    description: "Get the current date, time, ISO-8601 timestamp, and local timezone.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    riskLevel: "read_only",
    concurrencySafe: true,
    execute: () => {
      const current = now();
      const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const offsetMinutes = -current.getTimezoneOffset();
      const sign = offsetMinutes >= 0 ? "+" : "-";
      const absMinutes = Math.abs(offsetMinutes);
      const hh = String(Math.floor(absMinutes / 60)).padStart(2, "0");
      const mm = String(absMinutes % 60).padStart(2, "0");
      return Promise.resolve(
        JSON.stringify({
          iso: current.toISOString(),
          timezone,
          utcOffset: `${sign}${hh}:${mm}`,
        }),
      );
    },
  };
}

function createReadFileTool(maxFileBytes: number, maxReadLines: number): ToolDefinition {
  return {
    name: "read_file",
    description: "Read a UTF-8 text file with optional 1-based inclusive startLine and endLine.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        startLine: { type: "integer", minimum: 1 },
        endLine: { type: "integer", minimum: 1 },
      },
      required: ["path"],
      additionalProperties: false,
    },
    riskLevel: "read_only",
    concurrencySafe: true,
    execute: async (args) => {
      const targetPath = requireStringArg(args, "path");
      const startLine = optionalPositiveInt(args, "startLine") ?? 1;
      const requestedEnd = optionalPositiveInt(args, "endLine");

      const text = await readUtf8TextFile(targetPath, maxFileBytes);
      const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
      const totalLines = lines.length;
      const maxEnd = startLine + maxReadLines - 1;
      const effectiveTargetEnd = requestedEnd ?? totalLines;
      const endLine = Math.min(totalLines, effectiveTargetEnd, maxEnd);

      if (startLine > totalLines) {
        return `File "${path.resolve(targetPath)}" has ${totalLines} lines; startLine ${startLine} is out of range.`;
      }

      const slice = lines.slice(startLine - 1, endLine);
      const numbered = slice.map((line, offset) => `${startLine + offset}: ${line}`).join("\n");
      const hitLineCap = endLine < Math.min(totalLines, effectiveTargetEnd);
      const truncatedHint = hitLineCap
        ? `\n... (${totalLines - endLine} more lines omitted)`
        : "";
      return `${numbered}${truncatedHint}`;
    },
  };
}

function formatByteSize(bytes: number): string {
  if (bytes < 1_024) return `${bytes} B`;
  if (bytes < 1_024 * 1_024) return `${(bytes / 1_024).toFixed(1)} KB`;
  if (bytes < 1_024 * 1_024 * 1_024) return `${(bytes / (1_024 * 1_024)).toFixed(1)} MB`;
  return `${(bytes / (1_024 * 1_024 * 1_024)).toFixed(1)} GB`;
}

function formatEntryDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function sliceSafePrefix(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) return text;
  let end = maxUnits;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end--;
  return text.slice(0, end);
}

function createListDirTool(): ToolDefinition {
  return {
    name: "list_dir",
    description: "List files and subdirectories inside a directory with file sizes and modified dates.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        maxEntries: { type: "integer", minimum: 1 },
      },
      required: ["path"],
      additionalProperties: false,
    },
    riskLevel: "read_only",
    concurrencySafe: true,
    execute: async (args) => {
      const targetPath = path.resolve(requireStringArg(args, "path"));
      const maxEntries = optionalPositiveInt(args, "maxEntries") ?? 200;
      const entries = await readdir(targetPath, { withFileTypes: true });
      const sorted = [...entries].sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      );
      const visible = sorted.slice(0, maxEntries);
      const lines = await Promise.all(
        visible.map(async (entry) => {
          const full = path.join(targetPath, entry.name);
          try {
            const info = entry.isSymbolicLink() ? await stat(full) : await lstat(full);
            const isDir = info.isDirectory();
            const tag = isDir ? "[dir]" : "[file]";
            const dateStr = formatEntryDate(info.mtime);
            const meta = isDir ? dateStr : `${formatByteSize(info.size)}, ${dateStr}`;
            return `${tag} ${entry.name} (${meta})`;
          } catch {
            const tag = entry.isSymbolicLink() ? "[link]" : entry.isDirectory() ? "[dir]" : "[file]";
            return `${tag} ${entry.name}`;
          }
        }),
      );
      if (sorted.length > maxEntries) {
        lines.push(`... (${sorted.length - maxEntries} more entries omitted)`);
      }
      return lines.join("\n");
    },
  };
}

function createSearchFilesTool(
  maxFileBytes: number,
  maxSearchResults: number,
  pathPolicy: PathPolicyConfig,
): ToolDefinition {
  return {
    name: "search_files",
    description: "Recursively search text files by filename or case-insensitive content substring.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        query: { type: "string" },
        maxResults: { type: "integer", minimum: 1 },
      },
      required: ["path", "query"],
      additionalProperties: false,
    },
    riskLevel: "read_only",
    concurrencySafe: true,
    execute: async (args, ctx) => {
      const rootDir = path.resolve(requireStringArg(args, "path"));
      const query = requireStringArg(args, "query").toLowerCase();
      const limit = Math.min(optionalPositiveInt(args, "maxResults") ?? maxSearchResults, 200);
      const matches: string[] = [];

      const walk = async (dir: string): Promise<void> => {
        if (ctx.signal.aborted || matches.length >= limit) return;
        const entries = await readdir(dir, { withFileTypes: true });
        const sorted = [...entries].sort((a, b) =>
          a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
        );

        for (const entry of sorted) {
          if (ctx.signal.aborted || matches.length >= limit) return;
          const full = path.join(dir, entry.name);
          if (evaluatePathAccess(full, "read", pathPolicy).decision === "deny") continue;

          if (entry.isDirectory()) {
            if (SKIPPED_SEARCH_DIRS.has(entry.name)) continue;
            await walk(full);
            continue;
          }

          if (!entry.isFile()) continue;

          if (entry.name.toLowerCase().includes(query)) {
            matches.push(`${full}:0: [filename match]`);
            if (matches.length >= limit) return;
          }

          let info;
          try {
            info = await stat(full);
          } catch {
            continue;
          }
          if (info.size > maxFileBytes) continue;

          let text: string;
          try {
            const bytes = await readFile(full);
            text = decodeStrictUtf8(bytes, full);
          } catch {
            continue;
          }

          const lines = text.split(/\r?\n/);
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i] ?? "";
            if (line.toLowerCase().includes(query)) {
              const snippet = sliceSafePrefix(line.trim(), 200);
              matches.push(`${full}:${i + 1}: ${snippet}`);
              if (matches.length >= limit) return;
            }
          }
        }
      };

      await walk(rootDir);
      return matches.length > 0 ? matches.join("\n") : "No matches found.";
    },
  };
}

function createWriteFileTool(maxFileBytes: number): ToolDefinition {
  return {
    name: "write_file",
    description: "Create or overwrite a UTF-8 text file.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
    riskLevel: "local_write",
    concurrencySafe: false,
    execute: async (args) => {
      const targetPath = path.resolve(requireStringArg(args, "path"));
      const content = args["content"];
      if (typeof content !== "string") {
        throw new Error('Argument "content" must be a string.');
      }
      if (Buffer.byteLength(content, "utf8") > maxFileBytes) {
        throw new Error(`Content exceeds max text size (${maxFileBytes} bytes).`);
      }

      if (content.includes("\0")) {
        throw new Error('Argument "content" must not contain NUL bytes.');
      }

      try {
        const existingInfo = await stat(targetPath);
        if (existingInfo.isFile()) {
          if (existingInfo.size > maxFileBytes) {
            throw new Error(
              `Refusing to overwrite file "${targetPath}" exceeding max text size (${existingInfo.size} > ${maxFileBytes} bytes).`,
            );
          }
          const existingBytes = await readFile(targetPath);
          if (existingBytes.includes(0)) {
            throw new Error(`Refusing to overwrite binary file "${targetPath}".`);
          }
          try {
            new TextDecoder("utf-8", { fatal: true }).decode(existingBytes);
          } catch {
            throw new Error(`Refusing to overwrite non-UTF-8 file "${targetPath}".`);
          }
        }
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
          throw error;
        }
      }

      await ensureDir(path.dirname(targetPath));
      await writeFile(targetPath, content, "utf8");
      return `Wrote ${Buffer.byteLength(content, "utf8")} bytes to ${targetPath}.`;
    },
  };
}

function createEditFileTool(maxFileBytes: number): ToolDefinition {
  return {
    name: "edit_file",
    description: "Replace an exact substring inside an existing UTF-8 text file.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        target: { type: "string" },
        replacement: { type: "string" },
        replaceAll: { type: "boolean" },
      },
      required: ["path", "target", "replacement"],
      additionalProperties: false,
    },
    riskLevel: "local_write",
    concurrencySafe: false,
    execute: async (args) => {
      const targetPath = path.resolve(requireStringArg(args, "path"));
      const target = requireStringArg(args, "target");
      const replacement = args["replacement"];
      if (typeof replacement !== "string") {
        throw new Error('Argument "replacement" must be a string.');
      }
      const replaceAll = optionalBoolean(args, "replaceAll") ?? false;

      const text = await readUtf8TextFile(targetPath, maxFileBytes);
      const firstIndex = text.indexOf(target);
      if (firstIndex === -1) {
        throw new Error(`Target text not found in "${targetPath}".`);
      }

      if (!replaceAll) {
        const secondIndex = text.indexOf(target, firstIndex + target.length);
        if (secondIndex !== -1) {
          throw new Error(
            `Target text appears multiple times in "${targetPath}"; provide more context or set replaceAll: true.`,
          );
        }
      }

      const updated = replaceAll
        ? text.replaceAll(target, () => replacement)
        : `${text.slice(0, firstIndex)}${replacement}${text.slice(firstIndex + target.length)}`;
      if (updated.includes("\0")) {
        throw new Error('Argument "replacement" must not contain NUL bytes.');
      }
      if (Buffer.byteLength(updated, "utf8") > maxFileBytes) {
        throw new Error(`Edited content exceeds max text size (${maxFileBytes} bytes).`);
      }
      await writeFile(targetPath, updated, "utf8");
      return `Edited ${targetPath}.`;
    },
  };
}

function hasCompleteImageFrame(bytes: Uint8Array, mediaType: ImageMediaType): boolean {
  switch (mediaType) {
    case "image/png": {
      if (bytes.length < 33) return false;
      const hasIhdr =
        bytes[12] === 0x49 && bytes[13] === 0x48 && bytes[14] === 0x44 && bytes[15] === 0x52;
      const tail = Buffer.from(bytes.subarray(Math.max(0, bytes.length - 16)));
      return hasIhdr && tail.includes(Buffer.from([0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]));
    }
    case "image/jpeg": {
      let end = bytes.length;
      while (end > 2 && bytes[end - 1] === 0x00) end--;
      return end >= 4 && bytes[end - 2] === 0xff && bytes[end - 1] === 0xd9;
    }
    case "image/gif":
      return bytes.length >= 14 && bytes[bytes.length - 1] === 0x3b;
    case "image/webp": {
      if (bytes.length < 20) return false;
      const riffSize = Buffer.from(bytes).readUInt32LE(4);
      return riffSize >= 12 && riffSize + 8 <= bytes.length;
    }
  }
}

function detectImageMediaType(bytes: Uint8Array, filePath: string): ImageMediaType {
  const ext = path.extname(filePath).toLowerCase();
  const expected = IMAGE_EXT_TO_MEDIA_TYPE[ext];
  if (!expected) {
    throw new Error(
      `Unsupported image extension "${ext || "(none)"}"; supported: .png, .jpg, .jpeg, .webp, .gif.`,
    );
  }
  const isPng =
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47;
  const isJpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const isGif =
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38;
  const isWebp =
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50;

  const actual: ImageMediaType | null = isPng
    ? "image/png"
    : isJpeg
      ? "image/jpeg"
      : isGif
        ? "image/gif"
        : isWebp
          ? "image/webp"
          : null;

  if (!actual) {
    throw new Error(`File "${filePath}" does not have a valid image header.`);
  }
  if (actual !== expected) {
    throw new Error(
      `Image extension "${ext}" (${expected}) does not match file content (${actual}) for "${filePath}".`,
    );
  }
  if (!hasCompleteImageFrame(bytes, actual)) {
    throw new Error(`Image "${filePath}" appears to be corrupted or truncated.`);
  }
  return actual;
}

function normalizeForProtectedCompare(filePath: string): string {
  const resolved = path.resolve(filePath).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function assertNotProtectedContainer(targetPath: string, action: string): void {
  const resolved = path.resolve(targetPath);
  if (resolved.includes("*") || resolved.includes("?")) {
    throw new Error(`Refusing to ${action} path containing wildcard characters: "${targetPath}".`);
  }
  const parsed = path.parse(resolved);
  if (parsed.root === resolved) {
    throw new Error(`Refusing to ${action} root directory "${resolved}".`);
  }
  const home = os.homedir();
  const protectedDirs = [
    home,
    path.join(home, "Desktop"),
    path.join(home, "Documents"),
    path.join(home, "Downloads"),
    path.join(home, "Pictures"),
  ].map(normalizeForProtectedCompare);

  if (protectedDirs.includes(normalizeForProtectedCompare(resolved))) {
    throw new Error(`Refusing to ${action} top-level user directory "${resolved}".`);
  }
}

function defaultMoveToWindowsRecycleBin(targetPath: string): Promise<void> {
  if (process.platform !== "win32") {
    return Promise.reject(
      new Error("Default trash_file implementation requires Windows (shell32 SHFileOperationW)."),
    );
  }
  const resolved = path.resolve(targetPath);
  const shell32 = dlopen("shell32.dll", {
    SHFileOperationW: {
      args: [FFIType.ptr],
      returns: FFIType.i32,
    },
  });
  try {
    const fromBuf = Buffer.from(`${resolved}\0\0`, "utf16le");
    const structBuf = Buffer.alloc(56);
    structBuf.writeUInt32LE(3, 8);
    structBuf.writeBigUInt64LE(BigInt(ptr(fromBuf)), 16);
    structBuf.writeUInt16LE(0x0040 | 0x0010 | 0x0004 | 0x0400, 32);
    const rc = shell32.symbols.SHFileOperationW(ptr(structBuf));
    const aborted = structBuf.readInt32LE(36);
    if (rc !== 0 || aborted !== 0) {
      throw new Error(`Windows Recycle Bin operation failed for "${resolved}" (code=${rc}, aborted=${aborted}).`);
    }
    return Promise.resolve();
  } finally {
    shell32.close();
  }
}

function createReadImageTool(maxImageBytes: number): ToolDefinition {
  return {
    name: "read_image",
    description: "Read a local image file (PNG, JPEG, WebP, GIF) and attach it for visual inspection.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
      },
      required: ["path"],
      additionalProperties: false,
    },
    riskLevel: "read_only",
    concurrencySafe: true,
    execute: async (args) => {
      const resolved = path.resolve(requireStringArg(args, "path"));
      const info = await stat(resolved);
      if (!info.isFile()) {
        throw new Error(`Path "${resolved}" is not a file.`);
      }
      if (info.size > maxImageBytes) {
        throw new Error(
          `Image "${resolved}" exceeds max image size (${info.size} > ${maxImageBytes} bytes).`,
        );
      }
      const bytes = await readFile(resolved);
      const mediaType = detectImageMediaType(bytes, resolved);
      return {
        output: `Loaded image "${resolved}" (${mediaType}, ${bytes.length} bytes).`,
        images: [{ mediaType, dataBase64: bytes.toString("base64") }],
      };
    },
  };
}

function createMoveFileTool(): ToolDefinition {
  return {
    name: "move_file",
    description: "Move or rename a local file or directory without overwriting an existing destination.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string" },
        destination: { type: "string" },
      },
      required: ["source", "destination"],
      additionalProperties: false,
    },
    riskLevel: "local_write",
    concurrencySafe: false,
    execute: async (args) => {
      const source = path.resolve(requireStringArg(args, "source"));
      const destination = path.resolve(requireStringArg(args, "destination"));
      assertNotProtectedContainer(source, "move");
      assertNotProtectedContainer(destination, "move to");

      if (normalizeForProtectedCompare(source) === normalizeForProtectedCompare(destination)) {
        return `Source and destination are identical ("${source}"); no move needed.`;
      }

      await lstat(source);
      let destinationExists = false;
      try {
        await lstat(destination);
        destinationExists = true;
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
          throw error;
        }
      }
      if (destinationExists) {
        throw new Error(`Destination "${destination}" already exists; refusing to overwrite.`);
      }

      await ensureDir(path.dirname(destination));
      try {
        await rename(source, destination);
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "EXDEV") {
          await cp(source, destination, { recursive: true, errorOnExist: true, force: false });
          await rm(source, { recursive: true });
        } else {
          throw error;
        }
      }
      return `Moved "${source}" to "${destination}".`;
    },
  };
}

function createTrashFileTool(moveToTrash: (targetPath: string) => Promise<void>): ToolDefinition {
  return {
    name: "trash_file",
    description: "Move a local file or directory to the Windows Recycle Bin (reversible, never permanent delete).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
      },
      required: ["path"],
      additionalProperties: false,
    },
    riskLevel: "local_write",
    concurrencySafe: false,
    execute: async (args) => {
      const targetPath = path.resolve(requireStringArg(args, "path"));
      assertNotProtectedContainer(targetPath, "trash");
      await lstat(targetPath);
      await moveToTrash(targetPath);
      return `Moved "${targetPath}" to Recycle Bin.`;
    },
  };
}

function createSinglePathGuard(
  operation: "read" | "write",
  pathPolicy: PathPolicyConfig,
): PreToolUseHook {
  return ({ call, args }) => {
    const rawPath = args["path"];
    if (typeof rawPath !== "string") {
      return { decision: "deny", reason: `Tool "${call.name}" requires a string "path" argument.` };
    }
    const decision = evaluatePathAccess(rawPath, operation, pathPolicy);
    return decision.decision === "allow" ? undefined : decision;
  };
}

function createMovePathGuard(pathPolicy: PathPolicyConfig): PreToolUseHook {
  return ({ args }) => {
    const source = args["source"];
    const destination = args["destination"];
    if (typeof source !== "string" || typeof destination !== "string") {
      return {
        decision: "deny",
        reason: 'Tool "move_file" requires string "source" and "destination" arguments.',
      };
    }
    const sourceDecision = evaluatePathAccess(source, "write", pathPolicy);
    const destDecision = evaluatePathAccess(destination, "write", pathPolicy);
    const combined = mergeTightenOnly(sourceDecision, [destDecision]);
    return combined.decision === "allow" ? undefined : combined;
  };
}

function createDefaultToolGuards(
  pathPolicy: PathPolicyConfig,
): Readonly<Record<BuiltinToolName, PreToolUseHook | null>> {
  const readGuard = createSinglePathGuard("read", pathPolicy);
  const writeGuard = createSinglePathGuard("write", pathPolicy);
  return {
    get_current_time: null,
    read_file: readGuard,
    read_image: readGuard,
    list_dir: readGuard,
    search_files: readGuard,
    write_file: writeGuard,
    edit_file: writeGuard,
    move_file: createMovePathGuard(pathPolicy),
    trash_file: writeGuard,
  };
}

export function createBuiltinToolsPlugin(options: BuiltinToolsOptions = {}): AgentPlugin {
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxImageBytes = options.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES;
  const maxReadLines = options.maxReadLines ?? DEFAULT_MAX_READ_LINES;
  const maxSearchResults = options.maxSearchResults ?? DEFAULT_MAX_SEARCH_RESULTS;
  const now = options.now ?? (() => new Date());
  const pathPolicy = options.pathPolicy ?? {};
  const moveToTrash = options.moveToTrash ?? defaultMoveToWindowsRecycleBin;
  const riskLevels = options.riskLevels ?? {};
  const customHooks = options.preToolUseHooks ?? {};
  const defaultGuards = createDefaultToolGuards(pathPolicy);

  const effectiveGuards = new Map<string, PreToolUseHook>();
  const toolNames: readonly BuiltinToolName[] = [
    "get_current_time",
    "read_file",
    "read_image",
    "list_dir",
    "search_files",
    "write_file",
    "edit_file",
    "move_file",
    "trash_file",
  ];
  for (const name of toolNames) {
    const hook = name in customHooks ? customHooks[name] : defaultGuards[name];
    if (hook) {
      effectiveGuards.set(name, hook);
    }
  }

  const withRiskOverride = (tool: ToolDefinition): ToolDefinition => {
    const override = riskLevels[tool.name as BuiltinToolName];
    return override ? { ...tool, riskLevel: override } : tool;
  };

  return {
    name: "builtin-tools",
    setup(api) {
      api.addHook("pre_tool_use", (ctx) => {
        const guard = effectiveGuards.get(ctx.call.name);
        return guard ? guard(ctx) : undefined;
      });

      api.registerTool(withRiskOverride(createGetCurrentTimeTool(now)));
      api.registerTool(withRiskOverride(createReadFileTool(maxFileBytes, maxReadLines)));
      api.registerTool(withRiskOverride(createReadImageTool(maxImageBytes)));
      api.registerTool(withRiskOverride(createListDirTool()));
      api.registerTool(
        withRiskOverride(createSearchFilesTool(maxFileBytes, maxSearchResults, pathPolicy)),
      );
      api.registerTool(withRiskOverride(createWriteFileTool(maxFileBytes)));
      api.registerTool(withRiskOverride(createEditFileTool(maxFileBytes)));
      api.registerTool(withRiskOverride(createMoveFileTool()));
      api.registerTool(withRiskOverride(createTrashFileTool(moveToTrash)));
    },
  };
}
