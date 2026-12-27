import sharp = require('sharp');

export interface BackgroundRemovalResult {
  /** PNG with an alpha channel (or the untouched input when skipped). */
  buffer: Buffer;
  mimeType: string;
  removed: boolean;
  /** Fraction of pixels made transparent. */
  backgroundRatio: number;
  reason?: string;
}

export interface BackgroundRemovalOptions {
  /** RGB distance below which an edge-connected pixel is background (0-441). */
  tolerance?: number;
  /** Extra band above tolerance that is feathered to partial alpha. */
  feather?: number;
  /** Transparent padding kept around the trimmed artwork, fraction of its size. */
  padding?: number;
  /**
   * Also clear background-colored pixels enclosed by the artwork (letter
   * counters like A/B/O/8). Only safe when the background key color does not
   * appear in the artwork itself.
   */
  removeEnclosed?: boolean;
}

const dist = (data: Buffer, i: number, bg: [number, number, number]) => {
  const dr = data[i] - bg[0];
  const dg = data[i + 1] - bg[1];
  const db = data[i + 2] - bg[2];
  return Math.sqrt(dr * dr + dg * dg + db * db);
};

/**
 * Remove the flat background of a generated logo: flood-fill from the image
 * border over pixels close to the border color, so white INSIDE the artwork
 * (eyes, a white bunny's face) stays opaque. Then trim to the artwork with a
 * small transparent margin so every logo's `scale` means the same visible size.
 *
 * Skips (returns the input) when the image already has transparency, the
 * border is not one flat color, or the result looks wrong (almost nothing /
 * almost everything removed).
 */
export async function removeFlatBackground(input: Buffer, options: BackgroundRemovalOptions = {}): Promise<BackgroundRemovalResult> {
  const tolerance = options.tolerance ?? 48;
  const feather = options.feather ?? 40;
  const padding = options.padding ?? 0.06;
  const skip = (reason: string, backgroundRatio = 0): BackgroundRemovalResult => ({
    buffer: input, mimeType: 'image/png', removed: false, backgroundRatio, reason,
  });

  const { data, info } = await sharp(input).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  const channels = info.channels;
  if (channels !== 4 || width < 8 || height < 8) return skip('unsupported image');

  // Border statistics.
  const border: number[] = [];
  let transparentBorder = 0;
  const visitBorder = (x: number, y: number) => {
    const i = (y * width + x) * 4;
    border.push(i);
    if (data[i + 3] < 16) transparentBorder += 1;
  };
  for (let x = 0; x < width; x += 1) { visitBorder(x, 0); visitBorder(x, height - 1); }
  for (let y = 1; y < height - 1; y += 1) { visitBorder(0, y); visitBorder(width - 1, y); }
  if (transparentBorder / border.length > 0.5) return skip('already transparent');

  const median = (channel: number) => {
    const values = border.map((i) => data[i + channel]).sort((a, b) => a - b);
    return values[Math.floor(values.length / 2)];
  };
  const bg: [number, number, number] = [median(0), median(1), median(2)];
  const flatBorder = border.filter((i) => dist(data, i, bg) < tolerance).length / border.length;
  if (flatBorder < 0.7) return skip('border is not a flat color');

  // Flood fill from the border.
  const total = width * height;
  const alpha = new Uint8Array(total).fill(255);
  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;
  const push = (p: number) => {
    if (visited[p]) return;
    const d = dist(data, p * 4, bg);
    if (d >= tolerance + feather) return;
    visited[p] = 1;
    if (d < tolerance) {
      alpha[p] = 0;
      queue[tail++] = p; // only true background keeps spreading
    } else {
      alpha[p] = Math.round(255 * ((d - tolerance) / feather)); // anti-aliased edge
    }
  };
  for (const i of border) push(i / 4);
  while (head < tail) {
    const p = queue[head++];
    const x = p % width;
    if (x > 0) push(p - 1);
    if (x < width - 1) push(p + 1);
    if (p >= width) push(p - width);
    if (p < total - width) push(p + width);
  }

  // Optional keying of enclosed background islands (letter counters). Uses the
  // same tolerance + feather as the edge flood fill.
  if (options.removeEnclosed) {
    for (let p = 0; p < total; p += 1) {
      if (alpha[p] === 0) continue;
      const d = dist(data, p * 4, bg);
      if (d < tolerance) alpha[p] = 0;
      else if (d < tolerance + feather) alpha[p] = Math.min(alpha[p], Math.round(255 * ((d - tolerance) / feather)));
    }
  }

  let cleared = 0;
  let minX = width, minY = height, maxX = -1, maxY = -1;
  for (let p = 0; p < total; p += 1) {
    const a = Math.min(alpha[p], data[p * 4 + 3]);
    data[p * 4 + 3] = a;
    if (a === 0) { cleared += 1; continue; }
    if (a > 24) {
      const x = p % width;
      const y = (p - x) / width;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  const backgroundRatio = cleared / total;
  if (backgroundRatio < 0.05) return skip('almost no background found', backgroundRatio);
  if (backgroundRatio > 0.97 || maxX < 0) return skip('almost everything was background', backgroundRatio);

  const artW = maxX - minX + 1;
  const artH = maxY - minY + 1;
  const pad = Math.round(Math.max(artW, artH) * padding);
  const left = Math.max(0, minX - pad);
  const top = Math.max(0, minY - pad);
  const right = Math.min(width, maxX + 1 + pad);
  const bottom = Math.min(height, maxY + 1 + pad);

  const buffer = await sharp(data, { raw: { width, height, channels: 4 } })
    .extract({ left, top, width: right - left, height: bottom - top })
    .png()
    .toBuffer();
  return { buffer, mimeType: 'image/png', removed: true, backgroundRatio };
}

/** data URL in, data URL out (PNG when the background was removed). */
export async function removeFlatBackgroundFromDataUrl(dataUrl: string, options?: BackgroundRemovalOptions) {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(dataUrl);
  if (!match) return { dataUrl, removed: false, reason: 'not a data URL' };
  const result = await removeFlatBackground(Buffer.from(match[2], 'base64'), options);
  return {
    dataUrl: result.removed ? `data:image/png;base64,${result.buffer.toString('base64')}` : dataUrl,
    removed: result.removed,
    reason: result.reason,
    backgroundRatio: result.backgroundRatio,
  };
}
