import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { deflateRawSync, inflateRawSync, inflateSync } from "node:zlib";

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const ZIP_LOCAL_FILE_HEADER_SIG = 0x04034b50;
const ZIP_CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const ZIP_END_OF_CENTRAL_DIR_SIG = 0x06054b50;
const ZIP_VERSION_NEEDED = 20;
const ZIP_VERSION_MADE_BY = (3 << 8) | 20;
const ZIP_FLAG_ENCRYPTED = 0x0001;
const ZIP_FLAG_DATA_DESCRIPTOR = 0x0008;
const ZIP_FLAG_UTF8 = 0x0800;
const ZIP_METHOD_STORE = 0;
const ZIP_METHOD_DEFLATE = 8;
const ZIP32_MAX_UINT16 = 0xffff;
const ZIP32_MAX_UINT32 = 0xffffffff;
const WINDOWS_RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;

export interface DecodedRgbaImage {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
}

export interface IcoFrameInput {
  readonly width: number;
  readonly height: number;
  readonly bitCount: number;
  readonly payload: Uint8Array;
}

export interface ParsedIcoFrame {
  readonly width: number;
  readonly height: number;
  readonly planes: number;
  readonly bitCount: number;
  readonly byteLength: number;
  readonly byteOffset: number;
  readonly format: "png" | "dib";
}

export interface ParsedIcoContainer {
  readonly type: number;
  readonly count: number;
  readonly frames: readonly ParsedIcoFrame[];
}

export interface ZipSourceEntry {
  readonly archivePath: string;
  readonly data: Uint8Array;
  readonly mtime?: Date;
  readonly executable?: boolean;
}

export interface ParsedZipEntry {
  readonly archivePath: string;
  readonly compressionMethod: number;
  readonly crc32: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly data: Uint8Array;
}

function clampByte(value: number): number {
  if (value <= 0) return 0;
  if (value >= 255) return 255;
  return value | 0;
}

function clampUint16(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value >= 65535) return 65535;
  return Math.trunc(value);
}

function computeCrc32(bytes: Uint8Array): number {
  return Bun.hash.crc32(bytes) >>> 0;
}

function hasPngSignature(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PNG_SIGNATURE.byteLength) return false;
  for (let i = 0; i < PNG_SIGNATURE.byteLength; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return false;
  }
  return true;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function validatePngStream(pngBytes: Uint8Array): {
  readonly width: number;
  readonly height: number;
  readonly bitDepth: number;
  readonly colorType: number;
  readonly interlace: number;
  readonly idatChunks: readonly Uint8Array[];
  readonly totalIdatBytes: number;
} {
  if (!hasPngSignature(pngBytes) || pngBytes.byteLength < 33) {
    throw new Error("Invalid PNG buffer: missing signature or IHDR chunk.");
  }
  const view = new DataView(pngBytes.buffer, pngBytes.byteOffset, pngBytes.byteLength);
  let offset = 8;
  let chunkIndex = 0;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let sawIhdr = false;
  let sawIend = false;
  const idatChunks: Uint8Array[] = [];
  let totalIdatBytes = 0;

  while (offset < pngBytes.byteLength) {
    if (offset + 12 > pngBytes.byteLength) {
      throw new Error("Truncated PNG chunk header.");
    }
    const length = view.getUint32(offset, false);
    const typeStart = offset + 4;
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const crcOffset = dataEnd;
    if (length > 0x7fffffff || crcOffset + 4 > pngBytes.byteLength) {
      throw new Error("Truncated PNG chunk payload or CRC.");
    }
    const type = String.fromCharCode(
      pngBytes[typeStart] ?? 0,
      pngBytes[typeStart + 1] ?? 0,
      pngBytes[typeStart + 2] ?? 0,
      pngBytes[typeStart + 3] ?? 0,
    );
    const expectedCrc = view.getUint32(crcOffset, false);
    const actualCrc = computeCrc32(pngBytes.subarray(typeStart, dataEnd));
    if (actualCrc !== expectedCrc) {
      throw new Error(`PNG chunk CRC mismatch in "${type}".`);
    }

    if (chunkIndex === 0 && type !== "IHDR") {
      throw new Error(`Invalid PNG chunk order: expected IHDR first, got "${type}".`);
    }

    if (type === "IHDR") {
      if (sawIhdr || length !== 13) {
        throw new Error(`Invalid IHDR chunk: length=${length}.`);
      }
      width = view.getUint32(dataStart, false);
      height = view.getUint32(dataStart + 4, false);
      bitDepth = pngBytes[dataStart + 8] ?? 0;
      colorType = pngBytes[dataStart + 9] ?? 0;
      const compression = pngBytes[dataStart + 10] ?? 0;
      const filter = pngBytes[dataStart + 11] ?? 0;
      interlace = pngBytes[dataStart + 12] ?? 0;
      if (width < 1 || height < 1 || width > 8192 || height > 8192) {
        throw new Error(`Invalid PNG dimensions: ${width}x${height}.`);
      }
      if (compression !== 0 || filter !== 0) {
        throw new Error(`Unsupported PNG compression/filter: ${compression}/${filter}.`);
      }
      sawIhdr = true;
    } else if (type === "IDAT") {
      const slice = pngBytes.subarray(dataStart, dataEnd);
      idatChunks.push(slice);
      totalIdatBytes += slice.byteLength;
    } else if (type === "IEND") {
      if (length !== 0) {
        throw new Error(`Invalid IEND chunk length: ${length}.`);
      }
      sawIend = true;
      offset = crcOffset + 4;
      break;
    }

    offset = crcOffset + 4;
    chunkIndex += 1;
  }

  if (!sawIhdr || !sawIend || totalIdatBytes === 0) {
    throw new Error("Incomplete PNG stream: missing IHDR, IDAT, or IEND.");
  }
  if (offset !== pngBytes.byteLength) {
    throw new Error("Unexpected trailing bytes after PNG IEND chunk.");
  }

  return {
    width,
    height,
    bitDepth,
    colorType,
    interlace,
    idatChunks,
    totalIdatBytes,
  };
}

export function readPngDimensions(pngBytes: Uint8Array): {
  readonly width: number;
  readonly height: number;
} {
  const validated = validatePngStream(pngBytes);
  return { width: validated.width, height: validated.height };
}

export function decodeRgbaPng(pngBytes: Uint8Array): DecodedRgbaImage {
  const validated = validatePngStream(pngBytes);
  const { width, height, bitDepth, colorType, interlace, idatChunks, totalIdatBytes } = validated;
  if (width > 4096 || height > 4096) {
    throw new Error(`Unsupported RGBA PNG size: ${width}x${height}.`);
  }
  if (bitDepth !== 8 || colorType !== 6 || interlace !== 0) {
    throw new Error(
      `Unsupported PNG format: bitDepth=${bitDepth}, colorType=${colorType}, interlace=${interlace}.`,
    );
  }

  const combinedIdat = new Uint8Array(totalIdatBytes);
  let writePos = 0;
  for (const chunk of idatChunks) {
    combinedIdat.set(chunk, writePos);
    writePos += chunk.byteLength;
  }

  const bpp = 4;
  const stride = width * bpp;
  const expectedScanBytes = height * (1 + stride);
  const inflated = new Uint8Array(
    inflateSync(combinedIdat, { maxOutputLength: expectedScanBytes }),
  );
  if (inflated.byteLength !== expectedScanBytes) {
    throw new Error(
      `Invalid inflated PNG scanline length: expected ${expectedScanBytes}, got ${inflated.byteLength}.`,
    );
  }

  const rgba = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const srcRowStart = y * (1 + stride);
    const filterType = inflated[srcRowStart] ?? 0;
    const dstRowStart = y * stride;
    const prevRowStart = (y - 1) * stride;

    for (let i = 0; i < stride; i++) {
      const raw = inflated[srcRowStart + 1 + i] ?? 0;
      const left = i >= bpp ? (rgba[dstRowStart + i - bpp] ?? 0) : 0;
      const up = y > 0 ? (rgba[prevRowStart + i] ?? 0) : 0;
      const upLeft = y > 0 && i >= bpp ? (rgba[prevRowStart + i - bpp] ?? 0) : 0;

      let recon: number;
      switch (filterType) {
        case 0:
          recon = raw;
          break;
        case 1:
          recon = (raw + left) & 0xff;
          break;
        case 2:
          recon = (raw + up) & 0xff;
          break;
        case 3:
          recon = (raw + ((left + up) >>> 1)) & 0xff;
          break;
        case 4:
          recon = (raw + paethPredictor(left, up, upLeft)) & 0xff;
          break;
        default:
          throw new Error(`Unsupported PNG scanline filter type: ${filterType}.`);
      }
      rgba[dstRowStart + i] = recon;
    }
  }

  return { width, height, rgba };
}

export function downsampleRgbaArea(
  srcRgba: Uint8Array,
  srcWidth: number,
  srcHeight: number,
  dstWidth: number,
  dstHeight: number,
): Uint8Array {
  if (dstWidth < 1 || dstHeight < 1) {
    throw new RangeError(`Invalid target dimensions: ${dstWidth}x${dstHeight}.`);
  }
  if (srcRgba.byteLength !== srcWidth * srcHeight * 4) {
    throw new RangeError("Source RGBA byte length does not match dimensions.");
  }

  const out = new Uint8Array(dstWidth * dstHeight * 4);
  const scaleX = srcWidth / dstWidth;
  const scaleY = srcHeight / dstHeight;

  for (let dy = 0; dy < dstHeight; dy++) {
    const sy0 = dy * scaleY;
    const sy1 = (dy + 1) * scaleY;
    const iyStart = Math.max(0, Math.floor(sy0));
    const iyEnd = Math.min(srcHeight - 1, Math.ceil(sy1) - 1);

    for (let dx = 0; dx < dstWidth; dx++) {
      const sx0 = dx * scaleX;
      const sx1 = (dx + 1) * scaleX;
      const ixStart = Math.max(0, Math.floor(sx0));
      const ixEnd = Math.min(srcWidth - 1, Math.ceil(sx1) - 1);

      let totalWeight = 0;
      let sumAlpha = 0;
      let sumPremulR = 0;
      let sumPremulG = 0;
      let sumPremulB = 0;

      for (let iy = iyStart; iy <= iyEnd; iy++) {
        const wy = Math.min(sy1, iy + 1) - Math.max(sy0, iy);
        if (wy <= 0) continue;
        for (let ix = ixStart; ix <= ixEnd; ix++) {
          const wx = Math.min(sx1, ix + 1) - Math.max(sx0, ix);
          if (wx <= 0) continue;
          const weight = wx * wy;
          const sIdx = (iy * srcWidth + ix) * 4;
          const r = srcRgba[sIdx] ?? 0;
          const g = srcRgba[sIdx + 1] ?? 0;
          const b = srcRgba[sIdx + 2] ?? 0;
          const aNorm = (srcRgba[sIdx + 3] ?? 0) / 255;

          totalWeight += weight;
          sumAlpha += aNorm * weight;
          sumPremulR += r * aNorm * weight;
          sumPremulG += g * aNorm * weight;
          sumPremulB += b * aNorm * weight;
        }
      }

      const dIdx = (dy * dstWidth + dx) * 4;
      const outAlpha =
        totalWeight > 0 && sumAlpha > 1e-9
          ? clampByte(Math.round((sumAlpha / totalWeight) * 255))
          : 0;
      if (outAlpha === 0) {
        out[dIdx] = 0;
        out[dIdx + 1] = 0;
        out[dIdx + 2] = 0;
        out[dIdx + 3] = 0;
      } else {
        out[dIdx] = clampByte(Math.round(sumPremulR / sumAlpha));
        out[dIdx + 1] = clampByte(Math.round(sumPremulG / sumAlpha));
        out[dIdx + 2] = clampByte(Math.round(sumPremulB / sumAlpha));
        out[dIdx + 3] = outAlpha;
      }
    }
  }

  return out;
}

export function encodeIcoDib32Frame(
  width: number,
  height: number,
  rgba: Uint8Array,
): Uint8Array {
  if (width < 1 || width > 256 || height < 1 || height > 256) {
    throw new RangeError(`ICO DIB frame dimensions out of range: ${width}x${height}.`);
  }
  if (rgba.byteLength !== width * height * 4) {
    throw new RangeError("RGBA buffer size mismatch for ICO DIB frame.");
  }

  const headerSize = 40;
  const xorRowBytes = width * 4;
  const xorBytes = xorRowBytes * height;
  const andRowBytes = Math.ceil(width / 32) * 4;
  const andBytes = andRowBytes * height;
  const out = new Uint8Array(headerSize + xorBytes + andBytes);
  const view = new DataView(out.buffer);

  view.setUint32(0, headerSize, true);
  view.setInt32(4, width, true);
  view.setInt32(8, height * 2, true);
  view.setUint16(12, 1, true);
  view.setUint16(14, 32, true);
  view.setUint32(16, 0, true);
  view.setUint32(20, xorBytes + andBytes, true);

  const andMaskStart = headerSize + xorBytes;
  for (let row = 0; row < height; row++) {
    const srcY = height - 1 - row;
    const xorRowStart = headerSize + row * xorRowBytes;
    const andRowStart = andMaskStart + row * andRowBytes;
    for (let x = 0; x < width; x++) {
      const sIdx = (srcY * width + x) * 4;
      const dIdx = xorRowStart + x * 4;
      const a = rgba[sIdx + 3] ?? 0;
      const r = a === 0 ? 0 : (rgba[sIdx] ?? 0);
      const g = a === 0 ? 0 : (rgba[sIdx + 1] ?? 0);
      const b = a === 0 ? 0 : (rgba[sIdx + 2] ?? 0);
      out[dIdx] = b;
      out[dIdx + 1] = g;
      out[dIdx + 2] = r;
      out[dIdx + 3] = a;
      if (a === 0) {
        const byteIdx = andRowStart + (x >>> 3);
        out[byteIdx] = (out[byteIdx] ?? 0) | (1 << (7 - (x & 7)));
      }
    }
  }

  return out;
}

export function buildWindowsIcoContainer(frames: readonly IcoFrameInput[]): Uint8Array {
  if (frames.length === 0 || frames.length > 64) {
    throw new RangeError(`ICO container requires 1..64 frames, got ${frames.length}.`);
  }

  const dirHeaderSize = 6;
  const entrySize = 16;
  const dataStartOffset = dirHeaderSize + frames.length * entrySize;
  let totalBytes = dataStartOffset;

  for (const frame of frames) {
    if (
      !Number.isInteger(frame.width) ||
      !Number.isInteger(frame.height) ||
      frame.width < 1 ||
      frame.width > 256 ||
      frame.height < 1 ||
      frame.height > 256
    ) {
      throw new RangeError(`Invalid ICO frame dimensions: ${frame.width}x${frame.height}.`);
    }
    if (frame.payload.byteLength === 0) {
      throw new RangeError("ICO frame payload must not be empty.");
    }
    totalBytes += frame.payload.byteLength;
  }

  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer);
  view.setUint16(0, 0, true);
  view.setUint16(2, 1, true);
  view.setUint16(4, frames.length, true);

  let currentDataOffset = dataStartOffset;
  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i];
    if (!frame) continue;
    const entryOffset = dirHeaderSize + i * entrySize;
    out[entryOffset] = frame.width === 256 ? 0 : frame.width;
    out[entryOffset + 1] = frame.height === 256 ? 0 : frame.height;
    out[entryOffset + 2] = 0;
    out[entryOffset + 3] = 0;
    view.setUint16(entryOffset + 4, 1, true);
    view.setUint16(entryOffset + 6, frame.bitCount, true);
    view.setUint32(entryOffset + 8, frame.payload.byteLength, true);
    view.setUint32(entryOffset + 12, currentDataOffset, true);

    out.set(frame.payload, currentDataOffset);
    currentDataOffset += frame.payload.byteLength;
  }

  return out;
}

export function buildAmadeusWindowsIco(params: {
  readonly png512: Uint8Array;
  readonly png256: Uint8Array;
}): Uint8Array {
  const decoded512 = decodeRgbaPng(params.png512);
  if (decoded512.width !== 512 || decoded512.height !== 512) {
    throw new Error(
      `Expected 512x512 master PNG, got ${decoded512.width}x${decoded512.height}.`,
    );
  }
  const png256Validated = validatePngStream(params.png256);
  if (png256Validated.width !== 256 || png256Validated.height !== 256) {
    throw new Error(
      `Expected 256x256 PNG frame, got ${png256Validated.width}x${png256Validated.height}.`,
    );
  }

  const dibSizes = [16, 24, 32, 48, 64, 96, 128] as const;
  const frames: IcoFrameInput[] = dibSizes.map((size) => {
    const scaled = downsampleRgbaArea(
      decoded512.rgba,
      decoded512.width,
      decoded512.height,
      size,
      size,
    );
    return {
      width: size,
      height: size,
      bitCount: 32,
      payload: encodeIcoDib32Frame(size, size, scaled),
    };
  });

  frames.push({
    width: 256,
    height: 256,
    bitCount: 32,
    payload: params.png256,
  });

  return buildWindowsIcoContainer(frames);
}

export function parseWindowsIcoContainer(icoBytes: Uint8Array): ParsedIcoContainer {
  if (icoBytes.byteLength < 22) {
    throw new Error("ICO file is too small to contain header and directory entry.");
  }
  const view = new DataView(icoBytes.buffer, icoBytes.byteOffset, icoBytes.byteLength);
  const reserved = view.getUint16(0, true);
  const type = view.getUint16(2, true);
  const count = view.getUint16(4, true);
  if (reserved !== 0 || type !== 1 || count < 1) {
    throw new Error(
      `Invalid ICO header: reserved=${reserved}, type=${type}, count=${count}.`,
    );
  }

  const tableEnd = 6 + count * 16;
  if (tableEnd > icoBytes.byteLength) {
    throw new Error("ICO directory entries exceed buffer length.");
  }

  const frames: ParsedIcoFrame[] = [];
  for (let i = 0; i < count; i++) {
    const entryOffset = 6 + i * 16;
    const rawW = icoBytes[entryOffset] ?? 0;
    const rawH = icoBytes[entryOffset + 1] ?? 0;
    const entryReserved = icoBytes[entryOffset + 3] ?? 0;
    const planes = view.getUint16(entryOffset + 4, true);
    const bitCount = view.getUint16(entryOffset + 6, true);
    const byteLength = view.getUint32(entryOffset + 8, true);
    const byteOffset = view.getUint32(entryOffset + 12, true);

    if (entryReserved !== 0) {
      throw new Error(`Invalid ICO entry reserved byte at index ${i}.`);
    }
    if (byteLength < 14 || byteOffset < tableEnd || byteOffset + byteLength > icoBytes.byteLength) {
      throw new Error(`ICO frame ${i} offset/size out of bounds.`);
    }

    const width = rawW === 0 ? 256 : rawW;
    const height = rawH === 0 ? 256 : rawH;
    const payload = icoBytes.subarray(byteOffset, byteOffset + byteLength);

    let format: "png" | "dib";
    if (hasPngSignature(payload)) {
      format = "png";
      const validated = validatePngStream(payload);
      if (validated.width !== width || validated.height !== height) {
        throw new Error(
          `ICO PNG frame ${i} dimension mismatch: entry=${width}x${height}, png=${validated.width}x${validated.height}.`,
        );
      }
    } else {
      format = "dib";
      if (payload.byteLength < 40) {
        throw new Error(`ICO DIB frame ${i} truncated.`);
      }
      const dibView = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
      const dibHeaderSize = dibView.getUint32(0, true);
      const dibWidth = dibView.getInt32(4, true);
      const dibHeight = dibView.getInt32(8, true);
      if (dibHeaderSize !== 40 || dibWidth !== width || dibHeight !== height * 2) {
        throw new Error(
          `ICO DIB frame ${i} header mismatch: headerSize=${dibHeaderSize}, dib=${dibWidth}x${dibHeight}, expected=${width}x${height * 2}.`,
        );
      }
    }

    frames.push({
      width,
      height,
      planes,
      bitCount,
      byteLength,
      byteOffset,
      format,
    });
  }

  const sortedByOffset = [...frames].sort((a, b) => a.byteOffset - b.byteOffset);
  for (let i = 1; i < sortedByOffset.length; i++) {
    const prev = sortedByOffset[i - 1];
    const curr = sortedByOffset[i];
    if (prev && curr && prev.byteOffset + prev.byteLength > curr.byteOffset) {
      throw new Error("Overlapping frame payloads detected in ICO container.");
    }
  }

  return {
    type,
    count,
    frames,
  };
}

export function toWindowsExecutableVersion(semver: string): string {
  const cleaned = semver.trim().replace(/^v/i, "");
  const withoutBuild = cleaned.split("+")[0] ?? "";
  const hyphenIndex = withoutBuild.indexOf("-");
  const corePart = hyphenIndex === -1 ? withoutBuild : withoutBuild.slice(0, hyphenIndex);
  const prePart = hyphenIndex === -1 ? "" : withoutBuild.slice(hyphenIndex + 1);

  const coreMatch = /^(\d+)\.(\d+)\.(\d+)$/.exec(corePart);
  if (!coreMatch) {
    throw new Error(`Invalid semantic version "${semver}".`);
  }

  const major = clampUint16(Number.parseInt(coreMatch[1] ?? "0", 10));
  const minor = clampUint16(Number.parseInt(coreMatch[2] ?? "0", 10));
  const patch = clampUint16(Number.parseInt(coreMatch[3] ?? "0", 10));

  let buildNum = 0;
  if (prePart.length > 0) {
    const numericTokens = prePart
      .split(".")
      .filter((tok) => /^\d+$/.test(tok))
      .map((tok) => Number.parseInt(tok, 10));
    const lastNumeric = numericTokens[numericTokens.length - 1];
    buildNum = lastNumeric !== undefined ? clampUint16(lastNumeric) : 0;
  }

  return `${major}.${minor}.${patch}.${buildNum}`;
}

export function normalizeZipEntryPath(rawPath: string): string {
  if (rawPath.includes("\0")) {
    throw new Error("ZIP entry path must not contain NUL bytes.");
  }
  const slashNormalized = rawPath.replaceAll("\\", "/");
  if (
    slashNormalized.length === 0 ||
    slashNormalized.startsWith("/") ||
    slashNormalized.endsWith("/") ||
    /^[A-Za-z]:/.test(slashNormalized) ||
    slashNormalized.includes(":")
  ) {
    throw new Error(`Invalid ZIP entry relative path: "${rawPath}".`);
  }
  const segments = slashNormalized.split("/");
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment === "." ||
      segment === ".." ||
      segment.endsWith(" ") ||
      segment.endsWith(".") ||
      WINDOWS_RESERVED_DEVICE_RE.test(segment)
    ) {
      throw new Error(`Unsafe ZIP entry path segment "${segment}" in "${rawPath}".`);
    }
    for (let i = 0; i < segment.length; i++) {
      const code = segment.charCodeAt(i);
      if (code < 0x20) {
        throw new Error(`Control character in ZIP entry path "${rawPath}".`);
      }
    }
  }
  return segments.join("/");
}

function encodeDosDateTime(date: Date): { readonly dosTime: number; readonly dosDate: number } {
  const year = Math.max(1980, Math.min(2107, date.getUTCFullYear()));
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  const seconds = Math.floor(date.getUTCSeconds() / 2);

  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

export function createZipArchive(entries: readonly ZipSourceEntry[]): Uint8Array {
  if (entries.length === 0) {
    throw new Error("ZIP archive must contain at least one entry.");
  }
  if (entries.length > ZIP32_MAX_UINT16) {
    throw new Error("Standard ZIP32 supports at most 65535 entries.");
  }

  const encoder = new TextEncoder();
  const seenPaths = new Set<string>();
  const normalizedEntries = entries
    .map((entry) => {
      const archivePath = normalizeZipEntryPath(entry.archivePath);
      const nameBytes = encoder.encode(archivePath);
      if (nameBytes.byteLength > ZIP32_MAX_UINT16) {
        throw new Error(`ZIP entry UTF-8 filename exceeds 65535 bytes: "${archivePath}".`);
      }
      const lowerKey = archivePath.toLowerCase();
      if (seenPaths.has(lowerKey)) {
        throw new Error(`Duplicate or case-conflicting ZIP entry path: "${archivePath}".`);
      }
      seenPaths.add(lowerKey);
      return {
        archivePath,
        nameBytes,
        data: entry.data,
        mtime: entry.mtime ?? new Date(Date.UTC(2026, 0, 1, 0, 0, 0)),
        executable: entry.executable ?? archivePath.toLowerCase().endsWith(".exe"),
      };
    })
    .sort((a, b) => (a.archivePath < b.archivePath ? -1 : a.archivePath > b.archivePath ? 1 : 0));

  const localChunks: Uint8Array[] = [];
  const centralChunks: Uint8Array[] = [];
  let localOffset = 0;
  let centralSize = 0;

  for (const item of normalizedEntries) {
    const uncompressedSize = item.data.byteLength;
    const crc = computeCrc32(item.data);
    const deflated =
      uncompressedSize > 0
        ? new Uint8Array(deflateRawSync(item.data, { level: 6 }))
        : new Uint8Array(0);
    const useDeflate = deflated.byteLength < uncompressedSize;
    const method = useDeflate ? ZIP_METHOD_DEFLATE : ZIP_METHOD_STORE;
    const payload = useDeflate ? deflated : item.data;
    const compressedSize = payload.byteLength;

    if (
      uncompressedSize > ZIP32_MAX_UINT32 ||
      compressedSize > ZIP32_MAX_UINT32 ||
      localOffset > ZIP32_MAX_UINT32
    ) {
      throw new Error(`Entry "${item.archivePath}" exceeds 4 GiB ZIP32 boundary.`);
    }

    const { dosTime, dosDate } = encodeDosDateTime(item.mtime);

    const localHeader = new Uint8Array(30 + item.nameBytes.byteLength);
    const localView = new DataView(localHeader.buffer);
    localView.setUint32(0, ZIP_LOCAL_FILE_HEADER_SIG, true);
    localView.setUint16(4, ZIP_VERSION_NEEDED, true);
    localView.setUint16(6, ZIP_FLAG_UTF8, true);
    localView.setUint16(8, method, true);
    localView.setUint16(10, dosTime, true);
    localView.setUint16(12, dosDate, true);
    localView.setUint32(14, crc, true);
    localView.setUint32(18, compressedSize, true);
    localView.setUint32(22, uncompressedSize, true);
    localView.setUint16(26, item.nameBytes.byteLength, true);
    localView.setUint16(28, 0, true);
    localHeader.set(item.nameBytes, 30);

    const nextLocalOffset = localOffset + localHeader.byteLength + payload.byteLength;
    if (nextLocalOffset > ZIP32_MAX_UINT32) {
      throw new Error(`ZIP32 archive offset overflow after "${item.archivePath}".`);
    }

    localChunks.push(localHeader, payload);

    const centralHeader = new Uint8Array(46 + item.nameBytes.byteLength);
    const centralView = new DataView(centralHeader.buffer);
    const unixMode = item.executable ? 0o100755 : 0o100644;
    centralView.setUint32(0, ZIP_CENTRAL_DIR_HEADER_SIG, true);
    centralView.setUint16(4, ZIP_VERSION_MADE_BY, true);
    centralView.setUint16(6, ZIP_VERSION_NEEDED, true);
    centralView.setUint16(8, ZIP_FLAG_UTF8, true);
    centralView.setUint16(10, method, true);
    centralView.setUint16(12, dosTime, true);
    centralView.setUint16(14, dosDate, true);
    centralView.setUint32(16, crc, true);
    centralView.setUint32(20, compressedSize, true);
    centralView.setUint32(24, uncompressedSize, true);
    centralView.setUint16(28, item.nameBytes.byteLength, true);
    centralView.setUint16(30, 0, true);
    centralView.setUint16(32, 0, true);
    centralView.setUint16(34, 0, true);
    centralView.setUint16(36, 0, true);
    centralView.setUint32(38, (unixMode << 16) >>> 0, true);
    centralView.setUint32(42, localOffset, true);
    centralHeader.set(item.nameBytes, 46);

    centralChunks.push(centralHeader);
    centralSize += centralHeader.byteLength;
    if (centralSize > ZIP32_MAX_UINT32) {
      throw new Error("ZIP32 Central Directory size exceeds 4 GiB boundary.");
    }
    localOffset = nextLocalOffset;
  }

  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, ZIP_END_OF_CENTRAL_DIR_SIG, true);
  eocdView.setUint16(4, 0, true);
  eocdView.setUint16(6, 0, true);
  eocdView.setUint16(8, normalizedEntries.length, true);
  eocdView.setUint16(10, normalizedEntries.length, true);
  eocdView.setUint32(12, centralSize, true);
  eocdView.setUint32(16, localOffset, true);
  eocdView.setUint16(20, 0, true);

  const totalSize = localOffset + centralSize + eocd.byteLength;
  const archive = new Uint8Array(totalSize);
  let pos = 0;
  for (const chunk of localChunks) {
    archive.set(chunk, pos);
    pos += chunk.byteLength;
  }
  for (const chunk of centralChunks) {
    archive.set(chunk, pos);
    pos += chunk.byteLength;
  }
  archive.set(eocd, pos);
  return archive;
}

export function readZipEntries(zipBytes: Uint8Array): readonly ParsedZipEntry[] {
  if (zipBytes.byteLength < 22) {
    throw new Error("Invalid ZIP archive: file smaller than End of Central Directory.");
  }
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);

  let eocdOffset = -1;
  const minSearch = Math.max(0, zipBytes.byteLength - (22 + ZIP32_MAX_UINT16));
  for (let pos = zipBytes.byteLength - 22; pos >= minSearch; pos--) {
    if (view.getUint32(pos, true) === ZIP_END_OF_CENTRAL_DIR_SIG) {
      const commentLength = view.getUint16(pos + 20, true);
      if (pos + 22 + commentLength === zipBytes.byteLength) {
        eocdOffset = pos;
        break;
      }
    }
  }
  if (eocdOffset === -1) {
    throw new Error("Invalid ZIP archive: End of Central Directory signature not found.");
  }

  const diskNumber = view.getUint16(eocdOffset + 4, true);
  const centralDirDisk = view.getUint16(eocdOffset + 6, true);
  const entriesOnDisk = view.getUint16(eocdOffset + 8, true);
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const centralDirSize = view.getUint32(eocdOffset + 12, true);
  const centralDirOffset = view.getUint32(eocdOffset + 16, true);
  if (diskNumber !== 0 || centralDirDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw new Error("Multi-disk ZIP archives are not supported.");
  }

  const centralDirEnd = centralDirOffset + centralDirSize;
  if (centralDirOffset > eocdOffset || centralDirEnd > eocdOffset) {
    throw new Error("Invalid ZIP archive: Central Directory bounds corrupted.");
  }

  const decoder = new TextDecoder("utf-8", { fatal: true });
  const results: ParsedZipEntry[] = [];
  const seenLower = new Set<string>();
  let cursor = centralDirOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (
      cursor + 46 > centralDirEnd ||
      view.getUint32(cursor, true) !== ZIP_CENTRAL_DIR_HEADER_SIG
    ) {
      throw new Error(`Invalid ZIP Central Directory header at entry ${i}.`);
    }
    const cdFlags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const crc = view.getUint32(cursor + 16, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);

    if ((cdFlags & ZIP_FLAG_ENCRYPTED) !== 0) {
      throw new Error(`Encrypted ZIP entry is not supported at index ${i}.`);
    }
    if ((cdFlags & ZIP_FLAG_DATA_DESCRIPTOR) !== 0) {
      throw new Error(`ZIP Data Descriptor flag is not supported at index ${i}.`);
    }
    if (method !== ZIP_METHOD_STORE && method !== ZIP_METHOD_DEFLATE) {
      throw new Error(`Unsupported ZIP compression method ${method} at entry ${i}.`);
    }

    const nameStart = cursor + 46;
    const nextCursor = nameStart + nameLen + extraLen + commentLen;
    if (nextCursor > centralDirEnd) {
      throw new Error(`Truncated ZIP Central Directory entry ${i}.`);
    }

    const cdNameBytes = zipBytes.subarray(nameStart, nameStart + nameLen);
    const rawName = decoder.decode(cdNameBytes);
    const archivePath = normalizeZipEntryPath(rawName);
    const lowerKey = archivePath.toLowerCase();
    if (seenLower.has(lowerKey)) {
      throw new Error(`Duplicate or case-conflicting ZIP entry: "${archivePath}".`);
    }
    seenLower.add(lowerKey);

    if (
      localHeaderOffset + 30 > centralDirOffset ||
      view.getUint32(localHeaderOffset, true) !== ZIP_LOCAL_FILE_HEADER_SIG
    ) {
      throw new Error(`Invalid ZIP Local File Header for "${archivePath}".`);
    }
    const localFlags = view.getUint16(localHeaderOffset + 6, true);
    const localMethod = view.getUint16(localHeaderOffset + 8, true);
    const localCrc = view.getUint32(localHeaderOffset + 14, true);
    const localCompressedSize = view.getUint32(localHeaderOffset + 18, true);
    const localUncompressedSize = view.getUint32(localHeaderOffset + 22, true);
    const localNameLen = view.getUint16(localHeaderOffset + 26, true);
    const localExtraLen = view.getUint16(localHeaderOffset + 28, true);

    if (
      localFlags !== cdFlags ||
      localMethod !== method ||
      localCrc !== crc ||
      localCompressedSize !== compressedSize ||
      localUncompressedSize !== uncompressedSize ||
      localNameLen !== nameLen
    ) {
      throw new Error(`ZIP Local/Central header mismatch for "${archivePath}".`);
    }

    const localNameStart = localHeaderOffset + 30;
    const dataStart = localNameStart + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataStart > centralDirOffset || dataEnd > centralDirOffset) {
      throw new Error(`Truncated compressed payload for "${archivePath}".`);
    }
    const localNameBytes = zipBytes.subarray(localNameStart, localNameStart + localNameLen);
    if (!bytesEqual(localNameBytes, cdNameBytes)) {
      throw new Error(`ZIP Local/Central filename mismatch for "${archivePath}".`);
    }

    const compressedSlice = zipBytes.subarray(dataStart, dataEnd);
    let data: Uint8Array;
    if (method === ZIP_METHOD_STORE) {
      if (compressedSize !== uncompressedSize) {
        throw new Error(`Stored entry size mismatch for "${archivePath}".`);
      }
      data = new Uint8Array(compressedSlice);
    } else {
      data = new Uint8Array(
        inflateRawSync(compressedSlice, {
          maxOutputLength: Math.max(1, uncompressedSize),
        }),
      );
    }

    if (data.byteLength !== uncompressedSize) {
      throw new Error(
        `Uncompressed size mismatch for "${archivePath}": expected ${uncompressedSize}, got ${data.byteLength}.`,
      );
    }
    const actualCrc = computeCrc32(data);
    if (actualCrc !== crc) {
      throw new Error(`CRC32 mismatch for "${archivePath}".`);
    }

    results.push({
      archivePath,
      compressionMethod: method,
      crc32: crc,
      compressedSize,
      uncompressedSize,
      data,
    });
    cursor = nextCursor;
  }

  if (cursor !== centralDirEnd) {
    throw new Error("Invalid ZIP archive: Central Directory trailing bytes detected.");
  }

  return results;
}

async function assertNoSymlinkPathComponent(rootDir: string, segments: readonly string[]): Promise<void> {
  let current = rootDir;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg) continue;
    current = path.join(current, seg);
    const isFileLeaf = i === segments.length - 1;
    if (existsSync(current)) {
      const info = await lstat(current);
      if (info.isSymbolicLink()) {
        throw new Error(`Refused extraction through symlink or junction: "${current}".`);
      }
      if (!isFileLeaf && !info.isDirectory()) {
        throw new Error(`Path component is not a directory: "${current}".`);
      }
      if (isFileLeaf) {
        throw new Error(`Refused overwriting existing target path: "${current}".`);
      }
    } else if (!isFileLeaf) {
      await mkdir(current);
    }
  }
}

export async function extractZipArchiveToDir(
  zipBytes: Uint8Array,
  destinationDir: string,
): Promise<readonly string[]> {
  const resolvedRoot = path.resolve(destinationDir);
  if (existsSync(resolvedRoot)) {
    const rootInfo = await lstat(resolvedRoot);
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
      throw new Error(`Extraction destination must be a real directory: "${resolvedRoot}".`);
    }
    const existing = await readdir(resolvedRoot);
    if (existing.length > 0) {
      throw new Error(`Extraction destination directory must be empty: "${resolvedRoot}".`);
    }
  } else {
    await mkdir(resolvedRoot, { recursive: true });
  }

  const entries = readZipEntries(zipBytes);
  const writtenPaths: string[] = [];

  for (const entry of entries) {
    const safePath = normalizeZipEntryPath(entry.archivePath);
    const segments = safePath.split("/");
    const targetPath = path.resolve(resolvedRoot, ...segments);
    const rel = path.relative(resolvedRoot, targetPath);
    if (rel.length === 0 || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Refused unsafe extraction path for "${safePath}".`);
    }
    await assertNoSymlinkPathComponent(resolvedRoot, segments);
    await writeFile(targetPath, entry.data);
    writtenPaths.push(targetPath);
  }

  return writtenPaths;
}

export function computeSha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function formatSha256Sums(entries: readonly {
  readonly fileName: string;
  readonly sha256Hex: string;
}[]): string {
  if (entries.length === 0) {
    throw new Error("SHA256SUMS requires at least one entry.");
  }
  const lines = entries.map((entry) => {
    const cleanHash = entry.sha256Hex.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(cleanHash)) {
      throw new Error(`Invalid SHA-256 hex digest: "${entry.sha256Hex}".`);
    }
    const base = path.basename(entry.fileName.trim());
    if (base.length === 0 || base !== entry.fileName.trim()) {
      throw new Error(`Invalid checksum filename: "${entry.fileName}".`);
    }
    return `${cleanHash}  ${base}`;
  });
  return `${lines.join("\n")}\n`;
}
