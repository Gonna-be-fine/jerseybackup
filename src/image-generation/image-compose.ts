import sharp = require('sharp');
import { parseDataUrl } from './image-edit.types';

/**
 * Pixel helpers shared by providers that "inpaint" through a whole-image
 * edit: pre-fill the holes, let the model repaint, then put every unmasked
 * pixel back from the original.
 */

/** Original pixels where the mask is black, generated pixels where it is white (soft edges blend). */
export async function compositeOutsideMask(originalDataUrl: string, generatedDataUrl: string, maskDataUrl: string, width: number, height: number): Promise<string> {
  const load = (url: string) => sharp(parseDataUrl(url).buffer).resize(width, height, { fit: 'fill' }).removeAlpha().raw().toBuffer();
  const [original, generated] = await Promise.all([load(originalDataUrl), load(generatedDataUrl)]);
  const mask = await sharp(parseDataUrl(maskDataUrl).buffer).resize(width, height, { fit: 'fill' }).greyscale().extractChannel(0).raw().toBuffer();
  const out = Buffer.alloc(width * height * 3);
  for (let p = 0; p < width * height; p += 1) {
    const a = mask[p] / 255;
    for (let k = 0; k < 3; k += 1) out[p * 3 + k] = Math.round(original[p * 3 + k] * (1 - a) + generated[p * 3 + k] * a);
  }
  const png = await sharp(out, { raw: { width, height, channels: 3 } }).png().toBuffer();
  return `data:image/png;base64,${png.toString('base64')}`;
}

/**
 * Fill the masked pixels (mask > 127) from their surroundings with a
 * push-pull pyramid: averages of the known pixels are pushed down to a 1x1
 * level and pulled back up, so every hole gets a smooth blend of the colors
 * around it. Small models repaint such smudges far more reliably than a
 * flat "magenta = hole" marker.
 */
export function pushPullFill(rgb: Buffer, mask: Buffer, width: number, height: number): Buffer {
  type Level = { w: number; h: number; c: Float32Array; a: Float32Array };
  const base: Level = { w: width, h: height, c: new Float32Array(width * height * 3), a: new Float32Array(width * height) };
  for (let p = 0; p < width * height; p += 1) {
    const known = mask[p] > 127 ? 0 : 1;
    base.a[p] = known;
    for (let k = 0; k < 3; k += 1) base.c[p * 3 + k] = rgb[p * 3 + k] * known;
  }
  // Push: 2x2 box-downsample of premultiplied color + weight (weights capped at 1).
  const levels: Level[] = [base];
  while (levels[levels.length - 1].w > 1 || levels[levels.length - 1].h > 1) {
    const prev = levels[levels.length - 1];
    const w = Math.max(1, Math.ceil(prev.w / 2));
    const h = Math.max(1, Math.ceil(prev.h / 2));
    const next: Level = { w, h, c: new Float32Array(w * h * 3), a: new Float32Array(w * h) };
    for (let y = 0; y < prev.h; y += 1) {
      for (let x = 0; x < prev.w; x += 1) {
        const s = y * prev.w + x;
        const d = (y >> 1) * w + (x >> 1);
        next.a[d] += prev.a[s];
        for (let k = 0; k < 3; k += 1) next.c[d * 3 + k] += prev.c[s * 3 + k];
      }
    }
    for (let d = 0; d < w * h; d += 1) {
      if (next.a[d] > 1) {
        const f = 1 / next.a[d];
        next.a[d] = 1;
        for (let k = 0; k < 3; k += 1) next.c[d * 3 + k] *= f;
      }
    }
    levels.push(next);
  }
  // Pull: a coarse level fills what a fine level lacks. Bilinear sampling
  // (not nearest) keeps the fill a smooth gradient instead of square blocks,
  // which the image model would otherwise copy as a mosaic.
  for (let i = levels.length - 2; i >= 0; i -= 1) {
    const fine = levels[i];
    const coarse = levels[i + 1];
    const sample = (fx: number, fy: number, out: Float32Array): number => {
      const u = Math.min(coarse.w - 1, Math.max(0, (fx + 0.5) / 2 - 0.5));
      const v = Math.min(coarse.h - 1, Math.max(0, (fy + 0.5) / 2 - 0.5));
      const x0 = Math.floor(u);
      const y0 = Math.floor(v);
      const x1 = Math.min(coarse.w - 1, x0 + 1);
      const y1 = Math.min(coarse.h - 1, y0 + 1);
      const tx = u - x0;
      const ty = v - y0;
      out[0] = 0; out[1] = 0; out[2] = 0;
      let a = 0;
      for (const [cx, cy, wgt] of [[x0, y0, (1 - tx) * (1 - ty)], [x1, y0, tx * (1 - ty)], [x0, y1, (1 - tx) * ty], [x1, y1, tx * ty]] as const) {
        const d = cy * coarse.w + cx;
        a += coarse.a[d] * wgt;
        for (let k = 0; k < 3; k += 1) out[k] += coarse.c[d * 3 + k] * wgt;
      }
      return a;
    };
    const tmp = new Float32Array(3);
    for (let y = 0; y < fine.h; y += 1) {
      for (let x = 0; x < fine.w; x += 1) {
        const s = y * fine.w + x;
        const missing = 1 - fine.a[s];
        if (missing <= 1e-6) continue;
        const a = sample(x, y, tmp);
        if (a <= 1e-6) continue;
        for (let k = 0; k < 3; k += 1) fine.c[s * 3 + k] += (tmp[k] / a) * missing;
        fine.a[s] = 1;
      }
    }
  }
  const out = Buffer.from(rgb);
  for (let p = 0; p < width * height; p += 1) {
    if (mask[p] <= 127 || base.a[p] <= 0) continue;
    for (let k = 0; k < 3; k += 1) out[p * 3 + k] = Math.round(Math.max(0, Math.min(255, base.c[p * 3 + k] / base.a[p])));
  }
  return out;
}

/** Grow the white part of a mask by ~radius px and feather its edge (same size, single channel). */
export async function growAndFeatherMask(mask: Buffer, width: number, height: number, radius: number): Promise<Buffer> {
  if (radius <= 0) return mask;
  const raw = { raw: { width, height, channels: 1 as const } };
  // blur() turns a 1-channel image into sRGB; keep a single channel.
  const blurred = await sharp(mask, raw).blur(Math.max(0.3, radius)).extractChannel(0).raw().toBuffer();
  const grown = Buffer.alloc(blurred.length);
  for (let i = 0; i < blurred.length; i += 1) grown[i] = blurred[i] > 8 ? 255 : 0;
  return sharp(grown, raw).blur(Math.max(0.3, radius / 2)).extractChannel(0).raw().toBuffer();
}

