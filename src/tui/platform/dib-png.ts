import { deflateSync } from "node:zlib";

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i] ?? 0;
    c = (CRC32_TABLE[(c ^ b) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function createPngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
  return out;
}

export function encodeDibToPng(dib: Uint8Array): Uint8Array | null {
  if (dib.length < 40) return null;
  const view = new DataView(dib.buffer, dib.byteOffset, dib.byteLength);
  const headerSize = view.getUint32(0, true);
  if (headerSize < 40 || headerSize > dib.length) return null;

  const width = view.getInt32(4, true);
  const rawHeight = view.getInt32(8, true);
  const bitCount = view.getUint16(14, true);
  const compression = view.getUint32(16, true);

  if (width <= 0 || rawHeight === 0) return null;
  if (bitCount !== 24 && bitCount !== 32) return null;
  if (compression !== 0 && compression !== 3) return null;

  const height = Math.abs(rawHeight);
  if (width > 8192 || height > 8192) return null;

  const topDown = rawHeight < 0;
  const maskBytes = compression === 3 && headerSize === 40 ? 12 : 0;
  const pixelOffset = headerSize + maskBytes;
  const bytesPerPixel = bitCount / 8;
  const rowStride = ((width * bitCount + 31) >>> 5) * 4;
  if (pixelOffset + rowStride * height > dib.length) return null;

  const scanlines = new Uint8Array(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const srcY = topDown ? y : height - 1 - y;
    const srcRow = pixelOffset + srcY * rowStride;
    const dstRow = y * (1 + width * 4);
    scanlines[dstRow] = 0;
    for (let x = 0; x < width; x++) {
      const s = srcRow + x * bytesPerPixel;
      const d = dstRow + 1 + x * 4;
      scanlines[d] = dib[s + 2] ?? 0;
      scanlines[d + 1] = dib[s + 1] ?? 0;
      scanlines[d + 2] = dib[s] ?? 0;
      const alpha = bytesPerPixel === 4 ? (dib[s + 3] ?? 255) : 255;
      scanlines[d + 3] = bytesPerPixel === 4 && alpha === 0 ? 255 : alpha;
    }
  }

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdrChunk = createPngChunk("IHDR", ihdr);
  const idatChunk = createPngChunk("IDAT", new Uint8Array(deflateSync(scanlines)));
  const iendChunk = createPngChunk("IEND", new Uint8Array(0));

  const png = new Uint8Array(
    signature.length + ihdrChunk.length + idatChunk.length + iendChunk.length,
  );
  let pos = 0;
  png.set(signature, pos);
  pos += signature.length;
  png.set(ihdrChunk, pos);
  pos += ihdrChunk.length;
  png.set(idatChunk, pos);
  pos += idatChunk.length;
  png.set(iendChunk, pos);
  return png;
}
