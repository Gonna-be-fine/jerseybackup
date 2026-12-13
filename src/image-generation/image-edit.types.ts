/**
 * Reference-image editing ("turn this cropped fabric photo into a flat print").
 * Providers that cannot take a reference image fall back to `fallbackPrompt`.
 */
export interface NormalizedBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ImageEditRequest {
  /** data:image/...;base64,... of the full reference image. */
  referenceDataUrl: string;
  prompt: string;
  negativePrompt?: string;
  width: number;
  height: number;
  /** Region of the reference to use, 0..1 of the reference image. */
  crop?: NormalizedBox;
  /** Text-only description for providers without reference support. */
  fallbackPrompt?: string;
}

/**
 * Inpainting: repaint only the white part of `maskDataUrl` from the
 * surrounding context; everything else stays exactly as in `imageDataUrl`.
 * Image and mask have the same size (width x height, multiples of 64).
 */
export interface ImageInpaintRequest {
  imageDataUrl: string;
  maskDataUrl: string;
  prompt: string;
  negativePrompt?: string;
  width: number;
  height: number;
}

export function parseDataUrl(dataUrl: string): { mimeType: string; buffer: Buffer } {
  const match = /^data:([^;]+);base64,(.+)$/s.exec(dataUrl || '');
  if (!match) throw new Error('Reference image must be a base64 data URL.');
  return { mimeType: match[1], buffer: Buffer.from(match[2], 'base64') };
}

/**
 * Snap any "w:h" ratio (e.g. a template's "1415:2388") to the closest ratio a
 * provider accepts. Providers with free sizes (ComfyUI, Cloudflare) use the
 * exact ratio; Gemini / Zhipu only take a fixed list.
 */
export function nearestAspectRatio(aspectRatio: string, supported: readonly string[]): string {
  if (supported.includes(aspectRatio)) return aspectRatio;
  const [w, h] = String(aspectRatio).split(':').map(Number);
  const target = w > 0 && h > 0 ? w / h : 1;
  const ratioOf = (r: string) => {
    const [a, b] = r.split(':').map(Number);
    return a / b;
  };
  return supported.reduce((best, r) => (Math.abs(Math.log(ratioOf(r) / target)) < Math.abs(Math.log(ratioOf(best) / target)) ? r : best), supported[0]);
}

/** Pixel size from PNG / JPEG / WebP headers (no image library needed). */
export function getImageSize(buffer: Buffer): { width: number; height: number } {
  if (buffer.length > 24 && buffer.readUInt32BE(0) === 0x89504e47) {
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) { offset += 1; continue; }
      const marker = buffer[offset + 1];
      const length = buffer.readUInt16BE(offset + 2);
      // SOF0..SOF15 except DHT(C4), JPG(C8), DAC(CC)
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) };
      }
      offset += 2 + length;
    }
  }
  if (buffer.length > 30 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = buffer.toString('ascii', 12, 16);
    if (chunk === 'VP8X') return { width: 1 + buffer.readUIntLE(24, 3), height: 1 + buffer.readUIntLE(27, 3) };
    if (chunk === 'VP8 ') return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
    if (chunk === 'VP8L') {
      const bits = buffer.readUInt32LE(21);
      return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) };
    }
  }
  throw new Error('Unsupported reference image format (use PNG, JPEG or WebP).');
}

/** Clamp a normalized box and convert it to integer pixels. */
export function boxToPixels(box: NormalizedBox, size: { width: number; height: number }) {
  const x0 = Math.max(0, Math.min(1, box.x));
  const y0 = Math.max(0, Math.min(1, box.y));
  const x1 = Math.max(x0, Math.min(1, box.x + box.width));
  const y1 = Math.max(y0, Math.min(1, box.y + box.height));
  const x = Math.round(x0 * size.width);
  const y = Math.round(y0 * size.height);
  return {
    x,
    y,
    width: Math.max(16, Math.round(x1 * size.width) - x),
    height: Math.max(16, Math.round(y1 * size.height) - y),
  };
}
