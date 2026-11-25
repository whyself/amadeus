import { open } from "node:fs/promises";
import path from "node:path";
import type { ImageMediaType } from "../core/types.ts";

export const DEFAULT_MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export function assertValidByteLimit(maxBytes: number, label = "maxBytes"): void {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || !Number.isSafeInteger(maxBytes + 1)) {
    throw new Error(`Invalid ${label}: expected a finite non-negative safe integer.`);
  }
}

const IMAGE_EXT_TO_MEDIA_TYPE: Readonly<Record<string, ImageMediaType>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const CRC32_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = (CRC32_TABLE[(crc ^ (bytes[i] ?? 0)) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function readUInt32BE(bytes: Uint8Array, offset: number): number {
  return (
    (((bytes[offset] ?? 0) << 24) |
      ((bytes[offset + 1] ?? 0) << 16) |
      ((bytes[offset + 2] ?? 0) << 8) |
      (bytes[offset + 3] ?? 0)) >>>
    0
  );
}

function readUInt32LE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] ?? 0) |
      ((bytes[offset + 1] ?? 0) << 8) |
      ((bytes[offset + 2] ?? 0) << 16) |
      ((bytes[offset + 3] ?? 0) << 24)) >>>
    0
  );
}

function readUInt16BE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
}

function readUInt16LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);
}

function readAscii4(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset] ?? 0,
    bytes[offset + 1] ?? 0,
    bytes[offset + 2] ?? 0,
    bytes[offset + 3] ?? 0,
  );
}

function validatePngFrame(bytes: Uint8Array): boolean {
  if (bytes.length < 33) return false;
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < sig.length; i++) {
    if (bytes[i] !== sig[i]) return false;
  }

  let offset = 8;
  let chunkIndex = 0;
  let hasIdat = false;
  let hasIend = false;

  while (offset < bytes.length) {
    if (offset + 12 > bytes.length) return false;
    const chunkLen = readUInt32BE(bytes, offset);
    if (chunkLen > 0x7fffffff || offset + 12 + chunkLen > bytes.length) return false;

    const type = readAscii4(bytes, offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkLen;
    const storedCrc = readUInt32BE(bytes, dataEnd);
    if (crc32(bytes.subarray(offset + 4, dataEnd)) !== storedCrc) return false;

    if (chunkIndex === 0) {
      if (type !== "IHDR" || chunkLen !== 13) return false;
      const width = readUInt32BE(bytes, dataStart);
      const height = readUInt32BE(bytes, dataStart + 4);
      if (width === 0 || height === 0) return false;
    } else if (type === "IDAT") {
      if (chunkLen > 0) hasIdat = true;
    } else if (type === "IEND") {
      if (chunkLen !== 0) return false;
      hasIend = true;
      offset = dataEnd + 4;
      break;
    }

    offset = dataEnd + 4;
    chunkIndex++;
  }

  return hasIdat && hasIend && offset === bytes.length;
}

function isJpegSofMarker(marker: number): boolean {
  return (
    (marker >= 0xc0 && marker <= 0xc3) ||
    (marker >= 0xc5 && marker <= 0xc7) ||
    (marker >= 0xc9 && marker <= 0xcb) ||
    (marker >= 0xcd && marker <= 0xcf)
  );
}

function validateJpegFrame(bytes: Uint8Array): boolean {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;

  let offset = 2;
  let hasSof = false;
  let hasSos = false;
  let hasEoi = false;

  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) return false;
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) return false;

    const marker = bytes[offset] ?? 0;
    offset++;

    if (marker === 0xd9) {
      hasEoi = true;
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (marker === 0xd8 || marker === 0x00) {
      return false;
    }

    if (offset + 2 > bytes.length) return false;
    const segLen = readUInt16BE(bytes, offset);
    if (segLen < 2 || offset + segLen > bytes.length) return false;

    if (isJpegSofMarker(marker)) {
      if (segLen < 11) return false;
      const height = readUInt16BE(bytes, offset + 3);
      const width = readUInt16BE(bytes, offset + 5);
      const components = bytes[offset + 7] ?? 0;
      if (width === 0 || height === 0 || components === 0 || segLen !== 8 + components * 3) {
        return false;
      }
      hasSof = true;
    }

    if (marker === 0xda) {
      if (!hasSof) return false;
      const scanComponents = bytes[offset + 2] ?? 0;
      if (scanComponents < 1 || scanComponents > 4 || segLen !== 6 + scanComponents * 2) {
        return false;
      }
      offset += segLen;
      let entropyDataBytes = 0;
      let foundNextMarker = false;
      while (offset < bytes.length) {
        if (bytes[offset] !== 0xff) {
          entropyDataBytes++;
          offset++;
          continue;
        }
        let scanPos = offset;
        while (scanPos < bytes.length && bytes[scanPos] === 0xff) scanPos++;
        if (scanPos >= bytes.length) return false;
        const nextByte = bytes[scanPos] ?? 0;
        if (nextByte === 0x00) {
          entropyDataBytes++;
          offset = scanPos + 1;
          continue;
        }
        if (nextByte >= 0xd0 && nextByte <= 0xd7) {
          offset = scanPos + 1;
          continue;
        }
        offset = scanPos - 1;
        foundNextMarker = true;
        break;
      }
      if (!foundNextMarker || entropyDataBytes === 0) return false;
      hasSos = true;
      continue;
    }

    offset += segLen;
  }

  if (!hasSof || !hasSos || !hasEoi) return false;
  while (offset < bytes.length) {
    if (bytes[offset] !== 0x00) return false;
    offset++;
  }
  return true;
}

function skipGifSubBlocks(bytes: Uint8Array, startOffset: number): number {
  let offset = startOffset;
  while (offset < bytes.length) {
    const subLen = bytes[offset] ?? 0;
    offset++;
    if (subLen === 0) return offset;
    if (offset + subLen > bytes.length) return -1;
    offset += subLen;
  }
  return -1;
}

function validateGifFrame(bytes: Uint8Array): boolean {
  if (bytes.length < 14) return false;
  const header = String.fromCharCode(
    bytes[0] ?? 0,
    bytes[1] ?? 0,
    bytes[2] ?? 0,
    bytes[3] ?? 0,
    bytes[4] ?? 0,
    bytes[5] ?? 0,
  );
  if (header !== "GIF87a" && header !== "GIF89a") return false;

  const screenWidth = readUInt16LE(bytes, 6);
  const screenHeight = readUInt16LE(bytes, 8);
  if (screenWidth === 0 || screenHeight === 0) return false;

  const packed = bytes[10] ?? 0;
  let offset = 13;
  if ((packed & 0x80) !== 0) {
    const gctSize = 3 * (1 << ((packed & 0x07) + 1));
    if (offset + gctSize > bytes.length) return false;
    offset += gctSize;
  }

  let hasImageFrame = false;
  while (offset < bytes.length) {
    const introducer = bytes[offset] ?? 0;
    offset++;
    if (introducer === 0x3b) {
      return hasImageFrame && offset === bytes.length;
    }
    if (introducer === 0x21) {
      if (offset >= bytes.length) return false;
      offset++;
      offset = skipGifSubBlocks(bytes, offset);
      if (offset < 0) return false;
      continue;
    }
    if (introducer === 0x2c) {
      if (offset + 9 > bytes.length) return false;
      const imgWidth = readUInt16LE(bytes, offset + 4);
      const imgHeight = readUInt16LE(bytes, offset + 6);
      if (imgWidth === 0 || imgHeight === 0) return false;
      const imgPacked = bytes[offset + 8] ?? 0;
      offset += 9;
      if ((imgPacked & 0x80) !== 0) {
        const lctSize = 3 * (1 << ((imgPacked & 0x07) + 1));
        if (offset + lctSize > bytes.length) return false;
        offset += lctSize;
      }
      if (offset >= bytes.length) return false;
      const minCodeSize = bytes[offset] ?? 0;
      if (minCodeSize < 2 || minCodeSize > 12) return false;
      offset++;
      if (offset >= bytes.length || (bytes[offset] ?? 0) === 0) return false;
      const nextOffset = skipGifSubBlocks(bytes, offset);
      if (nextOffset < 0) return false;
      offset = nextOffset;
      hasImageFrame = true;
      continue;
    }
    return false;
  }
  return false;
}

function validateVp8Chunk(bytes: Uint8Array, start: number, size: number): boolean {
  if (size <= 10 || start + size > bytes.length) return false;
  const frameTag =
    (bytes[start] ?? 0) | ((bytes[start + 1] ?? 0) << 8) | ((bytes[start + 2] ?? 0) << 16);
  if ((frameTag & 1) !== 0) return false;
  const firstPartSize = frameTag >>> 5;
  if (firstPartSize <= 0 || 10 + firstPartSize > size) return false;
  if (bytes[start + 3] !== 0x9d || bytes[start + 4] !== 0x01 || bytes[start + 5] !== 0x2a) {
    return false;
  }
  const width = readUInt16LE(bytes, start + 6) & 0x3fff;
  const height = readUInt16LE(bytes, start + 8) & 0x3fff;
  return width > 0 && height > 0;
}

function validateVp8lChunk(bytes: Uint8Array, start: number, size: number): boolean {
  if (size <= 5 || start + size > bytes.length) return false;
  if (bytes[start] !== 0x2f) return false;
  const version = ((bytes[start + 4] ?? 0) >>> 5) & 0x07;
  return version === 0;
}

function validateAnmfChunk(bytes: Uint8Array, start: number, size: number): boolean {
  if (size <= 24 || start + size > bytes.length) return false;
  const frameWidth =
    ((bytes[start + 6] ?? 0) | ((bytes[start + 7] ?? 0) << 8) | ((bytes[start + 8] ?? 0) << 16)) +
    1;
  const frameHeight =
    ((bytes[start + 9] ?? 0) |
      ((bytes[start + 10] ?? 0) << 8) |
      ((bytes[start + 11] ?? 0) << 16)) +
    1;
  if (frameWidth <= 0 || frameHeight <= 0) return false;

  const end = start + size;
  let offset = start + 16;
  let hasFramePayload = false;
  while (offset < end) {
    if (offset + 8 > end) return false;
    const subFourcc = readAscii4(bytes, offset);
    const subSize = readUInt32LE(bytes, offset + 4);
    const subStart = offset + 8;
    const subPadded = subSize + (subSize & 1);
    if (subStart + subSize > end || subStart + subPadded > bytes.length) return false;
    if (subFourcc === "VP8 ") {
      if (!validateVp8Chunk(bytes, subStart, subSize)) return false;
      hasFramePayload = true;
    } else if (subFourcc === "VP8L") {
      if (!validateVp8lChunk(bytes, subStart, subSize)) return false;
      hasFramePayload = true;
    }
    offset = subStart + subPadded;
  }
  return hasFramePayload && offset === end;
}

function validateWebpFrame(bytes: Uint8Array): boolean {
  if (bytes.length < 20) return false;
  if (readAscii4(bytes, 0) !== "RIFF" || readAscii4(bytes, 8) !== "WEBP") return false;
  const riffSize = readUInt32LE(bytes, 4);
  if (riffSize < 12 || riffSize + 8 > bytes.length) return false;

  const end = riffSize + 8;
  let offset = 12;
  let firstChunk = true;
  let hasImagePayload = false;

  while (offset < end) {
    if (offset + 8 > end) return false;
    const fourcc = readAscii4(bytes, offset);
    const chunkSize = readUInt32LE(bytes, offset + 4);
    const dataStart = offset + 8;
    const paddedSize = chunkSize + (chunkSize & 1);
    if (dataStart + chunkSize > end || dataStart + paddedSize > bytes.length) return false;

    if (firstChunk) {
      firstChunk = false;
      if (fourcc === "VP8 ") {
        if (!validateVp8Chunk(bytes, dataStart, chunkSize)) return false;
        hasImagePayload = true;
      } else if (fourcc === "VP8L") {
        if (!validateVp8lChunk(bytes, dataStart, chunkSize)) return false;
        hasImagePayload = true;
      } else if (fourcc === "VP8X") {
        if (chunkSize !== 10) return false;
        const canvasWidth =
          ((bytes[dataStart + 4] ?? 0) |
            ((bytes[dataStart + 5] ?? 0) << 8) |
            ((bytes[dataStart + 6] ?? 0) << 16)) +
          1;
        const canvasHeight =
          ((bytes[dataStart + 7] ?? 0) |
            ((bytes[dataStart + 8] ?? 0) << 8) |
            ((bytes[dataStart + 9] ?? 0) << 16)) +
          1;
        if (canvasWidth <= 0 || canvasHeight <= 0) return false;
      } else {
        return false;
      }
    } else if (fourcc === "VP8 ") {
      if (!validateVp8Chunk(bytes, dataStart, chunkSize)) return false;
      hasImagePayload = true;
    } else if (fourcc === "VP8L") {
      if (!validateVp8lChunk(bytes, dataStart, chunkSize)) return false;
      hasImagePayload = true;
    } else if (fourcc === "ANMF") {
      if (!validateAnmfChunk(bytes, dataStart, chunkSize)) return false;
      hasImagePayload = true;
    }

    offset = dataStart + paddedSize;
  }

  return hasImagePayload && offset === end;
}

export function hasCompleteImageFrame(bytes: Uint8Array, mediaType: ImageMediaType): boolean {
  switch (mediaType) {
    case "image/png":
      return validatePngFrame(bytes);
    case "image/jpeg":
      return validateJpegFrame(bytes);
    case "image/gif":
      return validateGifFrame(bytes);
    case "image/webp":
      return validateWebpFrame(bytes);
  }
}

export function detectImageHeaderMediaType(bytes: Uint8Array): ImageMediaType | null {
  const isPng =
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a;
  const isJpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const isGif =
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61;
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

  return isPng
    ? "image/png"
    : isJpeg
      ? "image/jpeg"
      : isGif
        ? "image/gif"
        : isWebp
          ? "image/webp"
          : null;
}

export function detectImageMediaType(bytes: Uint8Array, filePath: string): ImageMediaType {
  const ext = path.extname(filePath).toLowerCase();
  const expected = IMAGE_EXT_TO_MEDIA_TYPE[ext];
  if (!expected) {
    throw new Error(
      `Unsupported image extension "${ext || "(none)"}"; supported: .png, .jpg, .jpeg, .webp, .gif.`,
    );
  }
  const actual = detectImageHeaderMediaType(bytes);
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

export function validateImageBytes(
  bytes: Uint8Array,
  declaredMediaType: ImageMediaType,
  maxImageBytes: number,
  label: string,
): ImageMediaType {
  assertValidByteLimit(maxImageBytes, "maxImageBytes");
  if (bytes.length > maxImageBytes) {
    throw new Error(
      `Image "${label}" exceeds max image size (${bytes.length} > ${maxImageBytes} bytes).`,
    );
  }
  const actual = detectImageHeaderMediaType(bytes);
  if (!actual) {
    throw new Error(`Image "${label}" does not have a valid image header.`);
  }
  if (actual !== declaredMediaType) {
    throw new Error(
      `Declared mediaType "${declaredMediaType}" does not match image content (${actual}) for "${label}".`,
    );
  }
  if (!hasCompleteImageFrame(bytes, actual)) {
    throw new Error(`Image "${label}" appears to be corrupted or truncated.`);
  }
  return actual;
}

export async function readFileWithByteLimit(
  filePath: string,
  maxBytes: number,
  label?: string,
): Promise<Buffer> {
  assertValidByteLimit(maxBytes, "maxBytes");
  const handle = await open(filePath, "r");
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(64 * 1024, Math.max(1, maxBytes + 1));
    while (true) {
      const remaining = maxBytes + 1 - total;
      const buf = Buffer.allocUnsafe(Math.min(chunkSize, remaining));
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new Error(
          `File "${label ?? filePath}" exceeds max size limit (${maxBytes} bytes).`,
        );
      }
      chunks.push(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, total);
  } finally {
    await handle.close();
  }
}
