import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

function readNullTerminatedLatin1(bytes: Uint8Array, offset: number): string {
  let end = offset;
  while (end < bytes.length && bytes[end] !== 0) {
    end += 1;
  }
  return new TextDecoder("latin1").decode(bytes.subarray(offset, end));
}

function readNullTerminatedUtf16Le(bytes: Uint8Array, offset: number): string {
  let end = offset;
  while (end + 1 < bytes.length && !(bytes[end] === 0 && bytes[end + 1] === 0)) {
    end += 2;
  }
  return new TextDecoder("utf-16le").decode(bytes.subarray(offset, end));
}

export function parseWindowsLnkTarget(bytes: Uint8Array): string | null {
  if (bytes.length < 76) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== 0x4c) return null;

  const linkFlags = view.getUint32(20, true);
  const hasTargetIdList = (linkFlags & 0x01) !== 0;
  const hasLinkInfo = (linkFlags & 0x02) !== 0;
  const isUnicode = (linkFlags & 0x80) !== 0;
  const hasName = (linkFlags & 0x04) !== 0;
  const hasRelativePath = (linkFlags & 0x08) !== 0;

  let offset = 76;
  if (hasTargetIdList) {
    if (offset + 2 > bytes.length) return null;
    offset += 2 + view.getUint16(offset, true);
  }

  if (hasLinkInfo && offset + 28 <= bytes.length) {
    const linkInfoSize = view.getUint32(offset, true);
    const linkInfoHeaderSize = view.getUint32(offset + 4, true);
    const linkInfoFlags = view.getUint32(offset + 8, true);

    if (linkInfoSize >= 28 && offset + linkInfoSize <= bytes.length) {
      if ((linkInfoFlags & 0x01) !== 0) {
        if (linkInfoHeaderSize >= 36 && offset + 36 <= bytes.length) {
          const localUnicodeOffset = view.getUint32(offset + 28, true);
          const suffixUnicodeOffset = view.getUint32(offset + 32, true);
          if (localUnicodeOffset > 0 && offset + localUnicodeOffset < bytes.length) {
            const base = readNullTerminatedUtf16Le(bytes, offset + localUnicodeOffset);
            const suffix =
              suffixUnicodeOffset > 0 && offset + suffixUnicodeOffset < bytes.length
                ? readNullTerminatedUtf16Le(bytes, offset + suffixUnicodeOffset)
                : "";
            const full = `${base}${suffix}`.trim();
            if (full.length > 0) return full;
          }
        }
        const localBaseOffset = view.getUint32(offset + 16, true);
        const commonSuffixOffset = view.getUint32(offset + 24, true);
        if (localBaseOffset > 0 && offset + localBaseOffset < bytes.length) {
          const base = readNullTerminatedLatin1(bytes, offset + localBaseOffset);
          const suffix =
            commonSuffixOffset > 0 && offset + commonSuffixOffset < bytes.length
              ? readNullTerminatedLatin1(bytes, offset + commonSuffixOffset)
              : "";
          const full = `${base}${suffix}`.trim();
          if (full.length > 0) return full;
        }
      }
      offset += linkInfoSize;
    }
  }

  const readStringData = (): string | null => {
    if (offset + 2 > bytes.length) return null;
    const count = view.getUint16(offset, true);
    offset += 2;
    const byteLen = isUnicode ? count * 2 : count;
    if (offset + byteLen > bytes.length) return null;
    const slice = bytes.subarray(offset, offset + byteLen);
    offset += byteLen;
    return isUnicode ? new TextDecoder("utf-16le").decode(slice) : new TextDecoder("latin1").decode(slice);
  };

  if (hasName) {
    readStringData();
  }
  if (hasRelativePath) {
    const rel = readStringData()?.trim();
    if (rel && rel.length > 0) return rel;
  }

  return null;
}

export async function listWindowsRecentTargets(
  query: string,
  limit = 16,
  recentDirOverride?: string,
): Promise<readonly string[]> {
  if (process.platform !== "win32" && !recentDirOverride) {
    return [];
  }
  const appData = process.env["APPDATA"]?.trim();
  const recentDir =
    recentDirOverride ??
    (appData ? path.join(appData, "Microsoft", "Windows", "Recent") : "");
  if (!recentDir) return [];

  let entries: string[];
  try {
    entries = await readdir(recentDir);
  } catch {
    return [];
  }

  const lnkNames = entries.filter((name) => name.toLowerCase().endsWith(".lnk"));
  const statList: Array<{ readonly fullPath: string; readonly mtimeMs: number }> = [];
  for (const name of lnkNames) {
    const fullPath = path.join(recentDir, name);
    try {
      const info = await stat(fullPath);
      statList.push({ fullPath, mtimeMs: info.mtimeMs });
    } catch {
      continue;
    }
  }
  statList.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const normalizedQuery = query.trim().toLowerCase();
  const seen = new Set<string>();
  const out: string[] = [];

  for (const item of statList.slice(0, 200)) {
    if (out.length >= limit) break;
    let bytes: Uint8Array;
    try {
      bytes = await readFile(item.fullPath);
    } catch {
      continue;
    }
    const target = parseWindowsLnkTarget(bytes);
    if (!target || !path.isAbsolute(target)) continue;
    const key = target.toLowerCase();
    if (seen.has(key)) continue;
    if (normalizedQuery.length > 0 && !key.includes(normalizedQuery)) continue;
    try {
      const targetInfo = await stat(target);
      if (!targetInfo.isFile()) continue;
    } catch {
      continue;
    }
    seen.add(key);
    out.push(target);
  }

  return out;
}
