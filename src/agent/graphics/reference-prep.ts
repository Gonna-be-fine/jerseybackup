import sharp = require('sharp');
import type { NormalizedBox } from '../../image-generation/image-edit.types';
import type { Point } from './garment-graphics';

/**
 * Build inpainting inputs from a whole-garment crop before it goes to the
 * image model. Everything that is not printed body fabric (background,
 * collar and armhole trims, the side panels that are rebuilt as vectors,
 * lettering/logos, a hem hidden by shorts) goes into a mask; the image model
 * repaints only that mask from the surrounding print and every other pixel
 * stays the original. Nothing is copied or mirrored. The composition is kept
 * because the crop is still the whole garment.
 *
 * Generic: works on any reference; nothing is tuned to a specific image.
 */

export interface FabricPrepOptions {
  /** Region of the reference to use (whole garment view), 0..1 of the image. */
  crop: NormalizedBox;
  /** Body outline of the template, normalized to its bounding box (NaN = subpath break). */
  outline?: Point[];
  /** Share of the full garment height the crop shows (shorts may hide the hem). */
  visibleFraction?: number;
  /** Side panels drawn as vectors: width as a fraction of the body width (per side). */
  sidePanels?: Array<{ width: number; sides: 'left' | 'right' | 'both' }>;
  /** Extra margin removed along the outline (trims, seams), fraction of the body width. */
  trimMargin?: number;
  /** Extra margin under the neckline, fraction of the body height. */
  neckMargin?: number;
  /** Lettering, numbers, logos on this view: 0..1 boxes of the WHOLE image. */
  textBoxes?: NormalizedBox[];
}

const GRID_W = 96;
const GRID_H = 128;

/** Generic sleeveless-jersey body silhouette, used when no template outline is given. */
export const GENERIC_TANK_OUTLINE: Point[] = [
  { x: 0.26, y: 0.0 }, { x: 0.36, y: 0.0 }, { x: 0.42, y: 0.1 }, { x: 0.5, y: 0.16 }, { x: 0.58, y: 0.1 },
  { x: 0.64, y: 0.0 }, { x: 0.74, y: 0.0 }, { x: 0.8, y: 0.12 }, { x: 0.9, y: 0.25 }, { x: 1.0, y: 0.33 },
  { x: 1.0, y: 1.0 }, { x: 0.0, y: 1.0 }, { x: 0.0, y: 0.33 }, { x: 0.1, y: 0.25 }, { x: 0.2, y: 0.12 },
];

function subpaths(outline: Point[]): Point[][] {
  const out: Point[][] = [];
  let current: Point[] = [];
  for (const p of outline) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) {
      if (current.length > 2) out.push(current);
      current = [];
    } else current.push(p);
  }
  if (current.length > 2) out.push(current);
  return out;
}

/** Even-odd scanline crossings of the outline at height y. */
function crossings(polys: Point[][], y: number): number[] {
  const xs: number[] = [];
  for (const poly of polys) {
    for (let i = 0; i < poly.length; i += 1) {
      const a = poly[i];
      const b = poly[(i + 1) % poly.length];
      if ((a.y <= y && b.y > y) || (b.y <= y && a.y > y)) xs.push(a.x + ((y - a.y) / (b.y - a.y)) * (b.x - a.x));
    }
  }
  return xs.sort((p, q) => p - q);
}

/**
 * Binary mask (GRID_W x GRID_H over the crop) of printed body fabric:
 * inside the outline, eroded by the trim margin, below the neckline margin,
 * and inside the vector side panels.
 */
export function buildFabricMask(options: Omit<FabricPrepOptions, 'crop'> & { crop?: NormalizedBox }): Uint8Array {
  const polys = subpaths(options.outline?.length ? options.outline : GENERIC_TANK_OUTLINE);
  const visible = Math.max(0.3, Math.min(1, options.visibleFraction ?? 1));
  const mask = new Uint8Array(GRID_W * GRID_H);
  // Lowest point of the neckline: the largest "top" y near the centre column.
  let neckY = 0;
  for (let r = 0; r < GRID_H; r += 1) {
    const v = ((r + 0.5) / GRID_H) * visible;
    const xs = crossings(polys, v);
    let insideCentre = false;
    for (let k = 0; k + 1 < xs.length; k += 2) if (xs[k] <= 0.5 && xs[k + 1] >= 0.5) insideCentre = true;
    if (!insideCentre) neckY = v;
    else break;
  }
  const neckLine = neckY + (options.neckMargin ?? 0.05);
  for (let r = 0; r < GRID_H; r += 1) {
    const v = ((r + 0.5) / GRID_H) * visible;
    if (v < neckLine) continue;
    const xs = crossings(polys, v);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      for (let c = 0; c < GRID_W; c += 1) {
        const u = (c + 0.5) / GRID_W;
        if (u >= xs[k] && u <= xs[k + 1]) mask[r * GRID_W + c] = 1;
      }
    }
  }
  // Erode along the outline (collar/armhole trim, side seams).
  const erodeCells = Math.max(1, Math.round((options.trimMargin ?? 0.035) * GRID_W));
  let current = mask;
  for (let pass = 0; pass < erodeCells; pass += 1) {
    const next = new Uint8Array(current);
    for (let r = 0; r < GRID_H; r += 1) {
      for (let c = 0; c < GRID_W; c += 1) {
        if (!current[r * GRID_W + c]) continue;
        const up = r > 0 ? current[(r - 1) * GRID_W + c] : 1; // the crop top is not a trim
        const left = c > 0 ? current[r * GRID_W + c - 1] : 0;
        const right = c < GRID_W - 1 ? current[r * GRID_W + c + 1] : 0;
        if (!up || !left || !right) next[r * GRID_W + c] = 0;
      }
    }
    current = next;
  }
  // Remove the vector side panels: measured from each row's outer edge.
  const panels = options.sidePanels || [];
  if (panels.length) {
    for (let r = 0; r < GRID_H; r += 1) {
      const v = ((r + 0.5) / GRID_H) * visible;
      const xs = crossings(polys, v);
      if (xs.length < 2) continue;
      const leftEdge = xs[0];
      const rightEdge = xs[xs.length - 1];
      for (const panel of panels) {
        // Measured widths are rough: add room for piping and ornaments.
        const w = panel.width * 1.25 + 0.035;
        for (let c = 0; c < GRID_W; c += 1) {
          const u = (c + 0.5) / GRID_W;
          if ((panel.sides !== 'right' && u < leftEdge + w) || (panel.sides !== 'left' && u > rightEdge - w)) current[r * GRID_W + c] = 0;
        }
      }
    }
  }
  // Remove lettering / numbers / logos so they are neither kept nor mirrored.
  if (options.crop && options.textBoxes?.length) {
    const crop = options.crop;
    for (const box of options.textBoxes) {
      const pad = 0.025;
      const c0 = Math.floor(((box.x - pad - crop.x) / crop.width) * GRID_W);
      const c1 = Math.ceil(((box.x + box.width + pad - crop.x) / crop.width) * GRID_W);
      const r0 = Math.floor(((box.y - pad - crop.y) / crop.height) * GRID_H);
      const r1 = Math.ceil(((box.y + box.height + pad - crop.y) / crop.height) * GRID_H);
      for (let r = Math.max(0, r0); r < Math.min(GRID_H, r1); r += 1) {
        for (let c = Math.max(0, c0); c < Math.min(GRID_W, c1); c += 1) current[r * GRID_W + c] = 0;
      }
    }
  }
  return current;
}

export interface InpaintInputs {
  /** The garment crop scaled to the output size (bottom padded when shorts hide the hem). */
  imageDataUrl: string;
  /** Same size; white = repaint (background, collar, trims, side panels, text, hidden hem). */
  maskDataUrl: string;
  /** The image with the mask tinted magenta, for the debug panel. */
  previewDataUrl: string;
  width: number;
  height: number;
  /** Share of the canvas that will be repainted. */
  maskedRatio: number;
}

const round64 = (v: number) => Math.max(64, Math.round(v / 64) * 64);

/**
 * Inputs for inpainting the whole-garment crop into a flat print: the crop
 * itself (untouched pixels) plus a mask of everything that is not printed
 * body fabric. The image model repaints only the mask from the surrounding
 * print, so nothing is copied, mirrored or duplicated; a mask that is a bit
 * too big only means a bit more is repainted.
 */
export async function prepareInpaintInputs(reference: Buffer, options: FabricPrepOptions): Promise<InpaintInputs> {
  const meta = await sharp(reference).rotate().metadata();
  const W = meta.width || 0;
  const H = meta.height || 0;
  if (!W || !H) throw new Error('Cannot read reference image size.');
  const left = Math.max(0, Math.round(options.crop.x * W));
  const top = Math.max(0, Math.round(options.crop.y * H));
  const cropW = Math.max(16, Math.min(W - left, Math.round(options.crop.width * W)));
  const cropH = Math.max(16, Math.min(H - top, Math.round(options.crop.height * H)));
  const visible = Math.max(0.3, Math.min(1, options.visibleFraction ?? 1));
  // Output canvas: the whole panel (hidden hem added below), about 1 MP, multiples of 64.
  const pixels = Number(process.env.REFERENCE_INPAINT_PIXELS) || 1_000_000;
  const fullH = cropH / visible;
  const width = round64(Math.sqrt((pixels * cropW) / fullH));
  const height = round64((width * fullH) / cropW);
  const visibleH = Math.min(height, Math.max(16, Math.round(height * visible)));

  const crop = await sharp(reference).rotate().extract({ left, top, width: cropW, height: cropH })
    .resize(width, visibleH, { fit: 'fill' }).removeAlpha().raw().toBuffer();
  const image = Buffer.alloc(width * height * 3, 128);
  crop.copy(image, 0, 0, width * visibleH * 3);

  // Grid mask (1 = keep) -> repaint mask at image size, grown a little and feathered.
  const keep = buildFabricMask(options);
  const grid = Buffer.alloc(keep.length);
  for (let i = 0; i < keep.length; i += 1) grid[i] = keep[i] ? 0 : 255;
  const grown = await sharp(grid, { raw: { width: 96, height: 128, channels: 1 } })
    .resize(width, visibleH, { fit: 'fill', kernel: 'cubic' }).threshold(48).extractChannel(0).raw().toBuffer();
  const mask = Buffer.alloc(width * height, 255);
  grown.copy(mask, 0, 0, width * visibleH);
  const maskPng = await sharp(mask, { raw: { width, height, channels: 1 } }).blur(2).png().toBuffer();
  const soft = await sharp(maskPng).extractChannel(0).raw().toBuffer();

  let masked = 0;
  const preview = Buffer.from(image);
  for (let p = 0; p < width * height; p += 1) {
    const a = soft[p] / 255;
    masked += a;
    preview[p * 3] = Math.round(preview[p * 3] * (1 - a * 0.6) + 255 * a * 0.6);
    preview[p * 3 + 1] = Math.round(preview[p * 3 + 1] * (1 - a * 0.6));
    preview[p * 3 + 2] = Math.round(preview[p * 3 + 2] * (1 - a * 0.6) + 255 * a * 0.6);
  }
  const toUrl = async (buf: Buffer) =>
    `data:image/png;base64,${(await sharp(buf, { raw: { width, height, channels: 3 } }).png().toBuffer()).toString('base64')}`;
  return {
    imageDataUrl: await toUrl(image),
    maskDataUrl: `data:image/png;base64,${maskPng.toString('base64')}`,
    previewDataUrl: await toUrl(preview),
    width,
    height,
    maskedRatio: masked / (width * height),
  };
}
