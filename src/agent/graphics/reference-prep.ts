import sharp = require('sharp');
import type { NormalizedBox } from '../../image-generation/image-edit.types';
import type { Point } from './garment-graphics';

/**
 * Turn a whole-garment crop into a pure "fabric" image before it goes to the
 * image model. Everything that is not printed body fabric (background,
 * collar and armhole trims, the side panels that are rebuilt as vectors) is
 * painted over with a mirror of the neighbouring print. The image model then
 * sees a rectangle of texture with no jersey silhouette, so it cannot redraw
 * a jersey, a collar or the side panels. The composition (where things sit
 * on the panel) is kept because the crop is still the whole garment.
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

export interface FabricPrepResult {
  dataUrl: string;
  width: number;
  height: number;
  /** Share of pixels that were kept as real print (the rest was filled). */
  keptRatio: number;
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

/** Reflect index i into [lo, hi] (triangle wave), so filled texture stays continuous. */
function reflect(i: number, lo: number, hi: number): number {
  const span = hi - lo;
  if (span <= 0) return lo;
  let d = (i - lo) % (2 * span);
  if (d < 0) d += 2 * span;
  return lo + (d <= span ? d : 2 * span - d);
}

/** Fill every pixel outside the mask with a mirror of the nearest kept print. */
export function fillOutsideMask(data: Buffer, width: number, height: number, channels: number, mask: Uint8Array): number {
  const rowSpan: Array<[number, number] | null> = [];
  let kept = 0;
  // A row only counts as print when a wide enough run survives (text bands
  // leave narrow strips that would mirror into stripes).
  let widest = 0;
  for (let r = 0; r < GRID_H; r += 1) {
    let run = 0;
    for (let c = 0; c < GRID_W; c += 1) {
      run = mask[r * GRID_W + c] ? run + 1 : 0;
      widest = Math.max(widest, run);
    }
  }
  const minRun = Math.max(3, Math.round(widest * 0.45));
  for (let y = 0; y < height; y += 1) {
    const r = Math.min(GRID_H - 1, Math.floor((y / height) * GRID_H));
    // Largest contiguous run of kept cells in this grid row.
    let best: [number, number] | null = null;
    let start = -1;
    for (let c = 0; c <= GRID_W; c += 1) {
      const on = c < GRID_W && mask[r * GRID_W + c];
      if (on && start < 0) start = c;
      if (!on && start >= 0) {
        if (!best || c - start > best[1] - best[0]) best = [start, c];
        start = -1;
      }
    }
    if (!best || best[1] - best[0] < minRun) { rowSpan.push(null); continue; }
    const xl = Math.ceil((best[0] / GRID_W) * width);
    const xr = Math.min(width - 1, Math.floor((best[1] / GRID_W) * width) - 1);
    rowSpan.push([xl, xr]);
    kept += xr - xl + 1;
    for (let x = 0; x < width; x += 1) {
      if (x >= xl && x <= xr) continue;
      const sx = reflect(x, xl, xr);
      for (let k = 0; k < channels; k += 1) data[(y * width + x) * channels + k] = data[(y * width + sx) * channels + k];
    }
  }
  const isValid = rowSpan.map((s) => Boolean(s));
  if (!isValid.some(Boolean)) return 0;
  const copyRow = (y: number, sy: number) => data.copy(data, y * width * channels, sy * width * channels, (sy + 1) * width * channels);
  // Interior gaps (text bands): mirror across the nearest print edge.
  const top = isValid.indexOf(true);
  const bottom = isValid.lastIndexOf(true);
  for (let y = top; y <= bottom; y += 1) {
    if (isValid[y]) continue;
    let ya = y;
    while (ya > top && !isValid[ya]) ya -= 1;
    let yb = y;
    while (yb < bottom && !isValid[yb]) yb += 1;
    const fromAbove = y - ya <= yb - y;
    let sy = fromAbove ? ya - (y - ya) : yb + (yb - y);
    if (sy < top || sy > bottom || !isValid[sy]) sy = fromAbove ? ya : yb;
    copyRow(y, sy);
  }
  // Above the neckline / below the visible hem: mirror the (now filled) print.
  const span = bottom - top;
  for (let y = 0; y < top; y += 1) copyRow(y, reflect(y, top, top + span));
  for (let y = bottom + 1; y < height; y += 1) copyRow(y, reflect(y, top, top + span));
  return kept / (width * height);
}

export async function prepareFabricImage(reference: Buffer, options: FabricPrepOptions): Promise<FabricPrepResult> {
  const image = sharp(reference).rotate();
  const meta = await image.metadata();
  const W = meta.width || 0;
  const H = meta.height || 0;
  if (!W || !H) throw new Error('Cannot read reference image size.');
  const left = Math.max(0, Math.round(options.crop.x * W));
  const top = Math.max(0, Math.round(options.crop.y * H));
  const width = Math.max(16, Math.min(W - left, Math.round(options.crop.width * W)));
  const height = Math.max(16, Math.min(H - top, Math.round(options.crop.height * H)));
  const { data, info } = await sharp(reference).rotate().extract({ left, top, width, height }).removeAlpha().raw()
    .toBuffer({ resolveWithObject: true });
  const mask = buildFabricMask(options);
  const keptRatio = fillOutsideMask(data, info.width, info.height, info.channels, mask);
  // Soften the mirror seams a little so they do not read as hard lines.
  const png = await sharp(data, { raw: { width: info.width, height: info.height, channels: info.channels as 3 } })
    .blur(0.6)
    .png()
    .toBuffer();
  return { dataUrl: `data:image/png;base64,${png.toString('base64')}`, width: info.width, height: info.height, keptRatio };
}
