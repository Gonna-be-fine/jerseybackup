import sharp = require('sharp');
import type { NormalizedBox } from '../../image-generation/image-edit.types';
import { toBox, toUnit, validGarmentBoxes } from './reference-artwork';
import { isFlankSweepBase, looksBanded } from './reference-compiler';

/**
 * Pixel-measured colors for a reference analysis.
 *
 * The vision model is good at "what and where" but only estimates hex values,
 * so shades drift (navy -> near-black, orange -> red). This module measures the
 * real color clusters of each garment side from the photo and snaps every hex
 * in the analysis to the nearest measured cluster. It never invents colors:
 * a model color with no measured cluster nearby is left alone and reported.
 *
 * Deterministic: same image + same analysis -> same result.
 */

type AnyRecord = Record<string, any>;

export interface SilhouetteMask {
  width: number;
  height: number;
  /** 255 inside the garment region, 0 outside; aspect = the template region. */
  data: Uint8Array;
}

export interface RefineOptions {
  /** Template silhouettes per side (see renderSilhouetteMask). Without one the flat photo background is excluded instead. */
  masks?: { front?: SilhouetteMask; back?: SilhouetteMask };
  /** Largest CIE76 distance between a model color and a measured cluster that still counts as "the same color". */
  maxDeltaE?: number;
  /** Image width / height; defaults to the decoded size. */
  imageAspect?: number;
}

export interface MeasuredColor {
  hex: string;
  share: number;
}

export interface ColorChange {
  path: string;
  from: string;
  to: string;
  deltaE: number;
  fallback?: boolean;
}

export interface PixelColorReport {
  enabled: boolean;
  sides: Record<string, { pixels: number; palette: MeasuredColor[]; baseBefore?: string; baseAfter?: string; usedMask: boolean }>;
  changes: ColorChange[];
  /** Model colors with no measured cluster within maxDeltaE: probably a wrong color or a color too small to measure. */
  unmatched: Array<{ path: string; color: string; nearestDeltaE: number | null }>;
  /**
   * Large measured color areas that no color in the analysis resembles (even after snapping): the photo
   * shows something the analysis never described, e.g. a white lower half missing from the elements.
   */
  uncovered: Array<{ side: string; hex: string; share: number }>;
  /** Side-panel bar counts measured from the photo (replacing the model's estimate). */
  bands: BandMeasurement[];
  /** Shoulder-yoke lower edges measured from the photo (depth and arc direction). */
  yokes: YokeMeasurement[];
  /** Which flank(s) actually carry each diagonal flank-sweep band, measured from the photo. */
  flanks: FlankSideMeasurement[];
}

export interface FlankSideMeasurement {
  path: string;
  from?: string;
  to: 'left' | 'right' | 'both';
  /** Share of the lower flank zone covering the band color on each side. */
  leftShare: number;
  rightShare: number;
}

export interface YokeMeasurement {
  path: string;
  /** What the model said. */
  from: { edgeShape?: string; depth?: unknown; bulge?: unknown };
  /** Depth at the panel sides and arc bend, in the shoulder-yoke builder's units (fraction of body height). */
  depth: number;
  curve: number;
  edgeShape: 'arc' | 'flat';
  /** Columns where the edge was found, and the fit error. */
  strips: number;
  rms: number;
}

export interface BandMeasurement {
  path: string;
  from?: number;
  to: number;
  /** Pixel rows scanned down the panel. */
  rows: number;
  /** Part of the panel was hidden (shorts over the hem): the count was scaled up to the full panel. */
  scaledFrom?: number;
}

interface Cluster {
  lab: [number, number, number];
  rgb: [number, number, number];
  hex: string;
  share: number;
}

const DEFAULT_MAX_DELTA_E = 28;
const FALLBACK_MAX_DELTA_E = 18;
const MIN_SNAP_DELTA_E = 2;
const MIN_CLUSTER_SHARE = 0.006;
const UNCOVERED_MIN_SHARE = 0.08;
const UNCOVERED_MIN_DELTA_E = 25;
const WORK_WIDTH = 240;
const HEX_RE = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/i;

// ---------------------------------------------------------------- color math

export function normalizeHex(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const m = HEX_RE.exec(value.trim());
  if (!m) return undefined;
  let h = m[1];
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  return `#${h.toUpperCase()}`;
}

function hexToRgb(hex: string): [number, number, number] {
  return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
}

function rgbToHex(r: number, g: number, b: number): string {
  const c = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return `#${c(r)}${c(g)}${c(b)}`.toUpperCase();
}

export function rgbToLab(r: number, g: number, b: number): [number, number, number] {
  const lin = (c: number) => {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const R = lin(r);
  const G = lin(g);
  const B = lin(b);
  const X = (0.4124564 * R + 0.3575761 * G + 0.1804375 * B) / 0.95047;
  const Y = 0.2126729 * R + 0.7151522 * G + 0.072175 * B;
  const Z = (0.0193339 * R + 0.119192 * G + 0.9503041 * B) / 1.08883;
  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  return [116 * f(Y) - 16, 500 * (f(X) - f(Y)), 200 * (f(Y) - f(Z))];
}

export function deltaE(a: [number, number, number], b: [number, number, number]): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

export function hexDeltaE(a: string, b: string): number {
  const ra = hexToRgb(normalizeHex(a) || '#000000');
  const rb = hexToRgb(normalizeHex(b) || '#000000');
  return deltaE(rgbToLab(...ra), rgbToLab(...rb));
}

/** Pure white / near black are print colors; photo shading must not grey or lift them. */
function isProtectedNeutral(lab: [number, number, number]): boolean {
  const chroma = Math.hypot(lab[1], lab[2]);
  return (lab[0] > 92 && chroma < 10) || lab[0] < 10;
}

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------- clustering

/** Deterministic k-means in Lab (k-means++ seeding with a fixed seed), then merges near-duplicates. */
export function clusterColors(rgb: Uint8Array, count: number, k = 8): Cluster[] {
  if (count < 30) return [];
  const step = Math.max(1, Math.floor(count / 6000));
  const pts: Array<{ lab: [number, number, number]; rgb: [number, number, number] }> = [];
  for (let i = 0; i < count; i += step) {
    const r = rgb[i * 3];
    const g = rgb[i * 3 + 1];
    const b = rgb[i * 3 + 2];
    pts.push({ lab: rgbToLab(r, g, b), rgb: [r, g, b] });
  }
  const rand = mulberry32(20261218);
  const kk = Math.min(k, pts.length);
  const centers: Array<[number, number, number]> = [pts[Math.floor(rand() * pts.length)].lab];
  while (centers.length < kk) {
    const d2 = pts.map((p) => Math.min(...centers.map((c) => deltaE(p.lab, c) ** 2)));
    const total = d2.reduce((s, v) => s + v, 0);
    if (total <= 0) break;
    let target = rand() * total;
    let pick = 0;
    for (let i = 0; i < d2.length; i += 1) {
      target -= d2[i];
      if (target <= 0) { pick = i; break; }
    }
    centers.push(pts[pick].lab);
  }
  const assign = new Int32Array(pts.length);
  for (let iter = 0; iter < 14; iter += 1) {
    let moved = false;
    for (let i = 0; i < pts.length; i += 1) {
      let best = 0;
      let bestD = Infinity;
      for (let c = 0; c < centers.length; c += 1) {
        const d = deltaE(pts[i].lab, centers[c]);
        if (d < bestD) { bestD = d; best = c; }
      }
      if (assign[i] !== best) { assign[i] = best; moved = true; }
    }
    const sums = centers.map(() => [0, 0, 0, 0]);
    for (let i = 0; i < pts.length; i += 1) {
      const s = sums[assign[i]];
      s[0] += pts[i].lab[0]; s[1] += pts[i].lab[1]; s[2] += pts[i].lab[2]; s[3] += 1;
    }
    sums.forEach((s, c) => { if (s[3]) centers[c] = [s[0] / s[3], s[1] / s[3], s[2] / s[3]]; });
    if (!moved) break;
  }
  let clusters = centers.map((_, c) => {
    const members = pts.filter((_, i) => assign[i] === c);
    const n = members.length;
    if (!n) return null;
    const lab = members.reduce((s, m) => [s[0] + m.lab[0], s[1] + m.lab[1], s[2] + m.lab[2]], [0, 0, 0]).map((v) => v / n) as [number, number, number];
    const mean = members.reduce((s, m) => [s[0] + m.rgb[0], s[1] + m.rgb[1], s[2] + m.rgb[2]], [0, 0, 0]).map((v) => v / n) as [number, number, number];
    return { lab, rgb: mean, n };
  }).filter(Boolean) as Array<{ lab: [number, number, number]; rgb: [number, number, number]; n: number }>;

  // Merge clusters that are the same print color split by shading: nearly identical, or the same hue
  // (both clearly chromatic, hue angle within 20 degrees) a little apart in lightness (folds, shadows).
  const sameShadedColor = (a: [number, number, number], b: [number, number, number]) => {
    const d = deltaE(a, b);
    if (d < 6) return true;
    if (d >= 22) return false;
    const ca = Math.hypot(a[1], a[2]);
    const cb = Math.hypot(b[1], b[2]);
    if (ca < 8 || cb < 8) return false;
    let angle = Math.abs(Math.atan2(a[2], a[1]) - Math.atan2(b[2], b[1]));
    if (angle > Math.PI) angle = 2 * Math.PI - angle;
    return angle < (20 * Math.PI) / 180;
  };
  for (let merged = true; merged;) {
    merged = false;
    outer: for (let i = 0; i < clusters.length; i += 1) {
      for (let j = i + 1; j < clusters.length; j += 1) {
        if (sameShadedColor(clusters[i].lab, clusters[j].lab)) {
          const a = clusters[i];
          const b = clusters[j];
          const n = a.n + b.n;
          clusters[i] = {
            n,
            lab: [0, 1, 2].map((x) => (a.lab[x] * a.n + b.lab[x] * b.n) / n) as [number, number, number],
            rgb: [0, 1, 2].map((x) => (a.rgb[x] * a.n + b.rgb[x] * b.n) / n) as [number, number, number],
          };
          clusters.splice(j, 1);
          merged = true;
          break outer;
        }
      }
    }
  }
  const total = clusters.reduce((s, c) => s + c.n, 0) || 1;
  clusters = clusters.sort((a, b) => b.n - a.n);
  return clusters
    .map((c) => ({ lab: c.lab, rgb: c.rgb, hex: rgbToHex(...c.rgb), share: c.n / total }))
    .filter((c) => c.share >= MIN_CLUSTER_SHARE);
}

// ---------------------------------------------------------------- pixels

/**
 * Template silhouette (white inside) rendered at the region's aspect, to line up
 * with a garment crop that is stretched to the region like the fidelity eval does.
 */
export async function renderSilhouetteMask(
  region: { geometry: string; matrix: { a: number; b: number; c: number; d: number; e: number; f: number }; geometryBounds: { x: number; y: number; width: number; height: number } | null },
  width = 240,
): Promise<SilhouetteMask> {
  const b = region.geometryBounds;
  if (!b) throw new Error('Region has no geometry bounds.');
  const height = Math.max(1, Math.round((width * b.height) / b.width));
  const m = region.matrix;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${b.x} ${b.y} ${b.width} ${b.height}" width="${width}" height="${height}">`
    + `<rect x="${b.x}" y="${b.y}" width="${b.width}" height="${b.height}" fill="#000"/>`
    + `<path d="${region.geometry}" transform="matrix(${m.a} ${m.b} ${m.c} ${m.d} ${m.e} ${m.f})" fill="#fff"/></svg>`;
  const raw = await sharp(Buffer.from(svg)).removeAlpha().greyscale().raw().toBuffer();
  return { width, height, data: new Uint8Array(raw) };
}

function boxesOf(value: unknown): NormalizedBox[] {
  if (!Array.isArray(value)) return [];
  const out: NormalizedBox[] = [];
  for (const item of value) {
    const box = toBox(item);
    if (box) out.push(box);
  }
  return out;
}

/** Whole-image boxes of everything on this side that is not printed fabric. */
function exclusionBoxes(side: AnyRecord): NormalizedBox[] {
  const lettering = Array.isArray(side?.lettering) ? side.lettering.map((l: AnyRecord) => l?.box).filter(Boolean) : [];
  return [...boxesOf(side?.textBoxes), ...boxesOf(lettering), ...boxesOf(side?.occluders)];
}

interface SidePixels {
  rgb: Uint8Array;
  count: number;
  usedMask: boolean;
}

async function samplePixels(image: Buffer, imgW: number, imgH: number, box: NormalizedBox, side: AnyRecord, mask?: SilhouetteMask): Promise<SidePixels> {
  const left = Math.max(0, Math.min(imgW - 1, Math.round(box.x * imgW)));
  const top = Math.max(0, Math.min(imgH - 1, Math.round(box.y * imgH)));
  const width = Math.max(1, Math.min(imgW - left, Math.round(box.width * imgW)));
  const height = Math.max(1, Math.min(imgH - top, Math.round(box.height * imgH)));
  // Never upsample, and resize with nearest neighbour: interpolation blends small motifs with their
  // background into colors that are not printed anywhere.
  const W = Math.max(1, Math.min(mask ? mask.width : WORK_WIDTH, width));
  const H = mask ? Math.max(1, Math.round((W * mask.height) / mask.width)) : Math.max(1, Math.round((W * height) / width));
  const raw = await sharp(image).extract({ left, top, width, height }).resize(W, H, { fit: 'fill', kernel: 'nearest' }).removeAlpha().raw().toBuffer();
  const maskAt = mask
    ? (x: number, y: number) => mask.data[Math.min(mask.height - 1, Math.floor((y * mask.height) / H)) * mask.width + Math.min(mask.width - 1, Math.floor((x * mask.width) / W))]
    : undefined;

  const keep = new Uint8Array(W * H).fill(1);
  const toCrop = (b: NormalizedBox) => ({
    x0: Math.floor(((b.x - box.x) / box.width) * W),
    y0: Math.floor(((b.y - box.y) / box.height) * H),
    x1: Math.ceil(((b.x + b.width - box.x) / box.width) * W),
    y1: Math.ceil(((b.y + b.height - box.y) / box.height) * H),
  });
  const drop = (x0: number, y0: number, x1: number, y1: number) => {
    for (let y = Math.max(0, y0); y < Math.min(H, y1); y += 1) {
      for (let x = Math.max(0, x0); x < Math.min(W, x1); x += 1) keep[y * W + x] = 0;
    }
  };
  for (const b of exclusionBoxes(side)) {
    const r = toCrop(b);
    drop(r.x0, r.y0, r.x1, r.y1);
  }
  const occluderTop = toUnit(side?.occluderTop);
  if (occluderTop !== undefined && occluderTop > box.y && occluderTop < box.y + box.height) {
    drop(0, Math.floor(((occluderTop - box.y) / box.height) * H), W, H);
  }

  if (maskAt) {
    // Inside the template silhouette, eroded so seams and the photo's outline are not sampled.
    const r = Math.max(1, Math.round(W * 0.025));
    const inside = (x: number, y: number) => x >= 0 && y >= 0 && x < W && y < H && maskAt(x, y) >= 128;
    for (let y = 0; y < H; y += 1) {
      for (let x = 0; x < W; x += 1) {
        if (!keep[y * W + x]) continue;
        if (!(inside(x, y) && inside(x - r, y) && inside(x + r, y) && inside(x, y - r) && inside(x, y + r))) keep[y * W + x] = 0;
      }
    }
  } else {
    // No silhouette: drop the flat photo background when the four corners agree on it.
    const patch = Math.max(2, Math.round(Math.min(W, H) * 0.04));
    const corner = (cx: number, cy: number): [number, number, number] => {
      let r = 0; let g = 0; let b = 0; let n = 0;
      for (let y = cy; y < cy + patch; y += 1) {
        for (let x = cx; x < cx + patch; x += 1) { const i = (y * W + x) * 3; r += raw[i]; g += raw[i + 1]; b += raw[i + 2]; n += 1; }
      }
      return rgbToLab(r / n, g / n, b / n);
    };
    const corners = [corner(0, 0), corner(W - patch, 0), corner(0, H - patch), corner(W - patch, H - patch)];
    if (corners.every((c) => deltaE(c, corners[0]) < 12)) {
      for (let i = 0; i < W * H; i += 1) {
        if (keep[i] && deltaE(rgbToLab(raw[i * 3], raw[i * 3 + 1], raw[i * 3 + 2]), corners[0]) < 8) keep[i] = 0;
      }
    }
  }

  // Anti-aliased edges are blends of two print colors: skip pixels sitting on a strong gradient.
  const out = new Uint8Array(W * H * 3);
  let count = 0;
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const i = y * W + x;
      if (!keep[i]) continue;
      const p = i * 3;
      const edge = (nx: number, ny: number) => {
        if (nx >= W || ny >= H) return 0;
        const q = (ny * W + nx) * 3;
        return Math.max(Math.abs(raw[p] - raw[q]), Math.abs(raw[p + 1] - raw[q + 1]), Math.abs(raw[p + 2] - raw[q + 2]));
      };
      if (edge(x + 1, y) > 40 || edge(x, y + 1) > 40) continue;
      out[count * 3] = raw[p]; out[count * 3 + 1] = raw[p + 1]; out[count * 3 + 2] = raw[p + 2];
      count += 1;
    }
  }
  return { rgb: out.subarray(0, count * 3), count, usedMask: Boolean(mask) };
}

// ---------------------------------------------------------------- snapping

interface SnapContext {
  report: PixelColorReport;
  maxDeltaE: number;
}

function snapHex(hex: string, palette: Cluster[], maxDelta: number): { to?: string; deltaE: number | null } {
  if (!palette.length) return { deltaE: null };
  const lab = rgbToLab(...hexToRgb(hex));
  let best: Cluster | undefined;
  let bestD = Infinity;
  for (const c of palette) {
    const d = deltaE(lab, c.lab);
    if (d < bestD) { bestD = d; best = c; }
  }
  if (!best) return { deltaE: null };
  if (bestD > maxDelta) return { deltaE: bestD };
  if (isProtectedNeutral(lab) || bestD < MIN_SNAP_DELTA_E) return { deltaE: bestD };
  return { to: best.hex, deltaE: bestD };
}

/** Every hex color in `node` (object / array tree), normalized. */
function collectHex(node: any, out: string[]): void {
  if (typeof node === 'string') {
    const hex = normalizeHex(node);
    if (hex) out.push(hex);
  } else if (Array.isArray(node)) {
    node.forEach((child) => collectHex(child, out));
  } else if (node && typeof node === 'object') {
    Object.values(node).forEach((child) => collectHex(child, out));
  }
}

/** Walk every string in `node`; hex colors are snapped to `palette` in place. */
function snapTree(node: any, path: string, palette: Cluster[], maxDelta: number, ctx: SnapContext, fallback: boolean): void {
  if (Array.isArray(node)) {
    node.forEach((child, i) => {
      if (typeof child === 'string') {
        const hex = normalizeHex(child);
        if (hex) node[i] = applySnap(hex, `${path}[${i}]`, palette, maxDelta, ctx, fallback);
      } else {
        snapTree(child, `${path}[${i}]`, palette, maxDelta, ctx, fallback);
      }
    });
    return;
  }
  if (node && typeof node === 'object') {
    for (const key of Object.keys(node)) {
      const value = node[key];
      if (typeof value === 'string') {
        const hex = normalizeHex(value);
        if (hex) node[key] = applySnap(hex, `${path}.${key}`, palette, maxDelta, ctx, fallback);
      } else {
        snapTree(value, `${path}.${key}`, palette, maxDelta, ctx, fallback);
      }
    }
  }
}

function applySnap(hex: string, path: string, palette: Cluster[], maxDelta: number, ctx: SnapContext, fallback: boolean): string {
  const { to, deltaE: d } = snapHex(hex, palette, maxDelta);
  if (to && to !== hex) {
    ctx.report.changes.push({ path, from: hex, to, deltaE: Math.round((d ?? 0) * 10) / 10, ...(fallback ? { fallback: true } : {}) });
    return to;
  }
  if (!to && d !== null && d > maxDelta && !isProtectedNeutral(rgbToLab(...hexToRgb(hex)))) {
    ctx.report.unmatched.push({ path, color: hex, nearestDeltaE: Math.round(d * 10) / 10 });
  }
  return hex;
}

/** The body color: snap the model's value; when nothing measured is close, trust a dominant measured cluster. */
function refineBase(holder: AnyRecord, key: string, path: string, palette: Cluster[], ctx: SnapContext): string | undefined {
  const current = normalizeHex(holder?.[key]);
  const largest = palette[0];
  if (!largest) return current;
  if (!current) {
    holder[key] = largest.hex;
    ctx.report.changes.push({ path: `${path}.${key}`, from: '(none)', to: largest.hex, deltaE: 0 });
    return largest.hex;
  }
  const { to, deltaE: d } = snapHex(current, palette, ctx.maxDeltaE);
  if (to) {
    holder[key] = to;
    ctx.report.changes.push({ path: `${path}.${key}`, from: current, to, deltaE: Math.round((d ?? 0) * 10) / 10 });
    return to;
  }
  if (d !== null && d > ctx.maxDeltaE && largest.share >= 0.4 && !isProtectedNeutral(rgbToLab(...hexToRgb(current)))) {
    holder[key] = largest.hex;
    ctx.report.changes.push({ path: `${path}.${key}`, from: current, to: largest.hex, deltaE: Math.round(d * 10) / 10 });
    return largest.hex;
  }
  return current;
}

/**
 * Snap every color in the analysis to what the photo really shows. Returns a
 * new analysis (the input is not modified) and a report of what changed.
 */
export async function refineAnalysisColors(
  image: Buffer,
  analysis: AnyRecord,
  options: RefineOptions = {},
): Promise<{ analysis: AnyRecord; report: PixelColorReport }> {
  const report: PixelColorReport = { enabled: true, sides: {}, changes: [], unmatched: [], uncovered: [], bands: [], yokes: [], flanks: [] };
  const refined: AnyRecord = JSON.parse(JSON.stringify(analysis || {}));
  const maxDeltaE = options.maxDeltaE ?? DEFAULT_MAX_DELTA_E;
  const ctx: SnapContext = { report, maxDeltaE };

  const meta = await sharp(image).metadata();
  if (!meta.width || !meta.height) return { analysis: refined, report: { ...report, enabled: false } };
  const aspect = options.imageAspect ?? meta.width / meta.height;
  const boxes = validGarmentBoxes(refined, aspect);

  const palettes: Partial<Record<'front' | 'back' | 'shorts', Cluster[]>> = {};
  for (const side of ['front', 'back'] as const) {
    const box = boxes[side];
    const view = refined?.[side];
    if (!box || !view) continue;
    const px = await samplePixels(image, meta.width, meta.height, box, view, options.masks?.[side]);
    const palette = clusterColors(px.rgb, px.count);
    if (!palette.length) continue;
    palettes[side] = palette;
    report.sides[side] = { pixels: px.count, palette: palette.map((c) => ({ hex: c.hex, share: Math.round(c.share * 1000) / 1000 })), usedMask: px.usedMask };
  }
  const shortsBox = refined?.shorts?.present ? toBox(refined.shorts.box) : undefined;
  if (shortsBox) {
    const px = await samplePixels(image, meta.width, meta.height, shortsBox, refined.shorts);
    const palette = clusterColors(px.rgb, px.count, 6);
    if (palette.length) {
      palettes.shorts = palette;
      report.sides.shorts = { pixels: px.count, palette: palette.map((c) => ({ hex: c.hex, share: Math.round(c.share * 1000) / 1000 })), usedMask: false };
    }
  }

  // Union of the measured jersey sides: used for a side that could not be measured and for the global palette list.
  const union = [...(palettes.front || []), ...(palettes.back || [])];
  for (const side of ['front', 'back'] as const) {
    const view = refined?.[side];
    if (!view || typeof view !== 'object') continue;
    const own = palettes[side];
    const palette = own || union;
    if (!palette.length) continue;
    const limit = own ? maxDeltaE : Math.min(maxDeltaE, FALLBACK_MAX_DELTA_E);
    if (report.sides[side]) report.sides[side].baseBefore = normalizeHex(view.baseColor);
    if (own) refineBase(view, 'baseColor', side, own, ctx);
    snapTree(view, side, palette, limit, ctx, !own);
    if (report.sides[side]) report.sides[side].baseAfter = normalizeHex(view.baseColor);
    if (own) {
      const used: string[] = [];
      collectHex(view, used);
      for (const c of own) {
        if (c.share < UNCOVERED_MIN_SHARE) continue;
        const nearest = Math.min(...used.map((h) => hexDeltaE(h, c.hex)), Infinity);
        if (nearest > UNCOVERED_MIN_DELTA_E) report.uncovered.push({ side, hex: c.hex, share: Math.round(c.share * 1000) / 1000 });
      }
    }
  }
  if (refined.shorts?.present && palettes.shorts) {
    report.sides.shorts.baseBefore = normalizeHex(refined.shorts.baseColor);
    refineBase(refined.shorts, 'baseColor', 'shorts', palettes.shorts, ctx);
    snapTree(refined.shorts, 'shorts', palettes.shorts, maxDeltaE, ctx, false);
    report.sides.shorts.baseAfter = normalizeHex(refined.shorts.baseColor);
  }
  if (Array.isArray(refined.colorPalette) && union.length) {
    refined.colorPalette.forEach((entry: AnyRecord, i: number) => {
      const hex = normalizeHex(entry?.hex);
      if (hex) entry.hex = applySnap(hex, `colorPalette[${i}].hex`, union, maxDeltaE, ctx, false);
    });
  }
  // After snapping, so the panel colors are the measured ones.
  report.bands = await measurePanelBands(image, refined, meta.width, meta.height);
  report.yokes = await measureYokeEdges(image, refined, meta.width, meta.height);
  report.flanks = await measureFlankSides(image, refined, meta.width, meta.height);
  return { analysis: refined, report };
}

const FLANK_LABEL_MAX_DELTA_E = 30;

/**
 * Decide from the photo which flank(s) carry a diagonal flank-sweep band.
 * Vision models often answer "both sides" by default for a side graphic even
 * when the sweep+fan wedge sits on one flank only (e.g. front-left, mirrored
 * to back-right). Compares the share of band-colored pixels in the lower outer
 * left vs right flank of the garment box and writes hints.sides accordingly.
 */
export async function measureFlankSides(image: Buffer, analysis: AnyRecord, imgW: number, imgH: number): Promise<FlankSideMeasurement[]> {
  const out: FlankSideMeasurement[] = [];
  for (const side of ['front', 'back'] as const) {
    const view = analysis?.[side];
    const garment = toBox(view?.garmentBox);
    if (!view || !garment || !Array.isArray(view.elements)) continue;
    const baseHex = normalizeHex(view.baseColor);
    const candidates = view.elements
      .map((element: AnyRecord, index: number) => ({ element, index }))
      .filter(({ element }: { element: AnyRecord }) => isFlankSweepBase(element));
    if (!candidates.length) continue;
    const left = Math.max(0, Math.round(garment.x * imgW));
    const top = Math.max(0, Math.round(garment.y * imgH));
    const width = Math.min(imgW - left, Math.round(garment.width * imgW));
    const height = Math.min(imgH - top, Math.round(garment.height * imgH));
    if (width < 24 || height < 40) continue;
    const raw = await sharp(image).extract({ left, top, width, height }).removeAlpha().raw().toBuffer();
    // Lower outer flank zones, clear of the chest lettering and centre numbers.
    const y0 = Math.round(height * 0.58);
    const y1 = Math.round(height * 0.98);
    const lx0 = Math.round(width * 0.02);
    const lx1 = Math.round(width * 0.42);
    const rx0 = Math.round(width * 0.58);
    const rx1 = Math.round(width * 0.98);
    for (const { element, index } of candidates) {
      const hex = normalizeHex(element?.color);
      if (!hex || (baseHex && hexDeltaE(hex, baseHex) < 15)) continue;
      const lab = rgbToLab(...hexToRgb(hex));
      let leftHits = 0;
      let rightHits = 0;
      let leftTotal = 0;
      let rightTotal = 0;
      for (let y = y0; y < y1; y += 1) {
        for (let x = 0; x < width; x += 1) {
          const inLeft = x >= lx0 && x < lx1;
          const inRight = x >= rx0 && x < rx1;
          if (!inLeft && !inRight) continue;
          if (inLeft) leftTotal += 1; else rightTotal += 1;
          const i = (y * width + x) * 3;
          const d = deltaE(rgbToLab(raw[i], raw[i + 1], raw[i + 2]), lab);
          if (d > FLANK_LABEL_MAX_DELTA_E) continue;
          if (inLeft) leftHits += 1; else rightHits += 1;
        }
      }
      if (!leftTotal || !rightTotal) continue;
      const leftShare = leftHits / leftTotal;
      const rightShare = rightHits / rightTotal;
      const total = leftShare + rightShare;
      if (total < 0.015) continue; // the band color is not visible on either lower flank: keep the model's hint
      let to: 'left' | 'right' | 'both';
      if (leftShare >= Math.max(0.012, rightShare * 1.8 + 0.008)) to = 'left';
      else if (rightShare >= Math.max(0.012, leftShare * 1.8 + 0.008)) to = 'right';
      else to = 'both';
      const hints: AnyRecord = element.hints && typeof element.hints === 'object' ? element.hints : {};
      const from = typeof hints.sides === 'string' ? hints.sides : undefined;
      if (from !== to) {
        hints.sides = to;
        element.hints = hints;
        out.push({
          path: `${side}.elements[${index}].hints.sides`,
          ...(from ? { from } : {}),
          to,
          leftShare: Math.round(leftShare * 1000) / 1000,
          rightShare: Math.round(rightShare * 1000) / 1000,
        });
      }
    }
  }
  return out;
}

const YOKE_STRIPS = 9;
const YOKE_LABEL_MAX_DELTA_E = 35;

/**
 * Measure the lower edge of each shoulder yoke from the photo: in vertical strips across the yoke box,
 * find where the yoke color gives way to the body color, then fit the shoulder-yoke builder's own edge
 * curve (depth + curve * (1 - t^2)). The vision model knows "arc" but not whether it sags (U) or arches
 * up (inverted U); the pixels decide both the direction and the amount. Stars, lettering and other
 * colors inside the scan are ignored. Writes hints.edgeShape / depth / curve / bulge of the yoke (in
 * place). Yokes with a wave / zigzag / torn edge, no box, or an inconsistent edge are left alone.
 */
export async function measureYokeEdges(image: Buffer, analysis: AnyRecord, imgW: number, imgH: number): Promise<YokeMeasurement[]> {
  const out: YokeMeasurement[] = [];
  for (const side of ['front', 'back'] as const) {
    const view = analysis?.[side];
    const garment = toBox(view?.garmentBox);
    if (!view || !garment || !Array.isArray(view.elements)) continue;
    const index = view.elements.findIndex((e: AnyRecord) => String(e?.type || '').toLowerCase() === 'shoulder-yoke');
    if (index < 0) continue;
    const element = view.elements[index];
    const hints: AnyRecord = element.hints && typeof element.hints === 'object' ? element.hints : {};
    const edgeShape = String(hints.edgeShape ?? hints.edge ?? 'arc').toLowerCase();
    if (!['arc', 'flat', 'v'].includes(edgeShape)) continue;
    const yokeHex = normalizeHex(element.color);
    const baseHex = normalizeHex(view.baseColor);
    const box = toBox(element.bbox ?? hints.bbox);
    if (!yokeHex || !baseHex || !box || hexDeltaE(yokeHex, baseHex) < 20) continue;

    // Scan from the yoke top down past its box (the box may stop short of the edge).
    const xA = Math.max(garment.x, box.x);
    const xB = Math.min(garment.x + garment.width, box.x + box.width);
    const yA = Math.max(garment.y, box.y);
    const yB = Math.min(garment.y + garment.height * 0.75, box.y + box.height * 1.35 + garment.height * 0.04);
    const left = Math.round(xA * imgW);
    const top = Math.round(yA * imgH);
    const W = Math.min(imgW - left, Math.round((xB - xA) * imgW));
    const H = Math.min(imgH - top, Math.round((yB - yA) * imgH));
    if (W < 20 || H < 20) continue;
    const raw = await sharp(image).extract({ left, top, width: W, height: H }).removeAlpha().raw().toBuffer();
    const yokeLab = rgbToLab(...hexToRgb(yokeHex));
    const baseLab = rgbToLab(...hexToRgb(baseHex));
    // 1 = yoke, 0 = body, -1 = anything else (stars, text, trims).
    const label = new Int8Array(W * H);
    for (let i = 0; i < W * H; i += 1) {
      const lab = rgbToLab(raw[i * 3], raw[i * 3 + 1], raw[i * 3 + 2]);
      const dy = deltaE(lab, yokeLab);
      const db = deltaE(lab, baseLab);
      label[i] = Math.min(dy, db) > YOKE_LABEL_MAX_DELTA_E ? -1 : dy < db ? 1 : 0;
    }

    const points: Array<{ u: number; y: number }> = [];
    const hold = Math.max(3, Math.round(H * 0.03));
    for (let s = 0; s < YOKE_STRIPS; s += 1) {
      const sx0 = Math.round(W * (0.08 + (0.84 * s) / YOKE_STRIPS));
      const sx1 = Math.max(sx0 + 1, Math.round(W * (0.08 + (0.84 * (s + 1)) / YOKE_STRIPS)));
      const frac: number[] = [];
      for (let y = 0; y < H; y += 1) {
        let yoke = 0;
        let body = 0;
        for (let x = sx0; x < sx1; x += 1) {
          const l = label[y * W + x];
          if (l === 1) yoke += 1;
          else if (l === 0) body += 1;
        }
        frac.push(yoke + body >= 2 ? yoke / (yoke + body) : frac.length ? frac[frac.length - 1] : NaN);
      }
      // The edge is the LOWEST yoke -> body boundary: scan up from the bottom for the first rows that are
      // yoke for a while. (Scanning down stops early at stars, shading or a navy collar inside the yoke.)
      let edge = -1;
      for (let y = H - hold; y >= 1; y -= 1) {
        let sum = 0;
        for (let k = 0; k < hold; k += 1) sum += frac[y - 1 - Math.min(y - 1, k)];
        if (frac[y - 1] >= 0.6 && sum / hold >= 0.6) { edge = y; break; }
      }
      if (edge < 0 || edge >= H - 2) continue;
      const xImg = xA + ((sx0 + sx1) / 2 / W) * (xB - xA);
      const yImg = yA + (edge / H) * (yB - yA);
      const t = ((xImg - garment.x) / garment.width - 0.5) / 0.55;
      points.push({ u: 1 - t * t, y: (yImg - garment.y) / garment.height });
    }
    if (points.length < 5) continue;

    // Least squares y = depth + curve * u, refitted once without the worst column (a star or a fold).
    const fit = (ps: typeof points) => {
      const n = ps.length;
      const mu = ps.reduce((a, p) => a + p.u, 0) / n;
      const my = ps.reduce((a, p) => a + p.y, 0) / n;
      const varU = ps.reduce((a, p) => a + (p.u - mu) ** 2, 0) / n;
      if (varU < 1e-4) return null;
      const c = Math.max(-0.25, Math.min(0.25, ps.reduce((a, p) => a + (p.u - mu) * (p.y - my), 0) / n / varU));
      const d = my - c * mu;
      const res = ps.map((p) => Math.abs(p.y - (d + c * p.u)));
      return { n, my, c, d, res, rms: Math.sqrt(res.reduce((a, r) => a + r * r, 0) / n) };
    };
    let best = fit(points);
    if (best && best.rms > 0.012 && points.length > 5) {
      const worst = best.res.indexOf(Math.max(...best.res));
      best = fit(points.filter((_, k) => k !== worst));
    }
    if (!best || best.rms > 0.03) continue;
    const n = best.n;
    const rms = best.rms;
    let curve = best.c;
    let depth = best.d;
    const my = best.my;
    const flat = Math.abs(curve) < 0.015;
    if (flat) { curve = 0; depth = my; }
    if (depth < 0.05 || depth > 0.6 || depth + curve < 0.04) continue;

    const from = { edgeShape: hints.edgeShape, depth: hints.depth, bulge: hints.bulge };
    const round = (v: number) => Math.round(v * 1000) / 1000;
    hints.edgeShape = flat ? 'flat' : 'arc';
    hints.depth = round(depth);
    hints.curve = round(curve);
    hints.bulge = curve < 0 ? 'up' : 'down';
    element.hints = hints;
    out.push({ path: `${side}.elements[${index}].hints`, from, depth: round(depth), curve: round(curve), edgeShape: flat ? 'flat' : 'arc', strips: n, rms: round(rms) });
  }
  return out;
}

const BAND_LABEL_MAX_DELTA_E = 35;

/**
 * Count the bars of banded side panels (barber / regimental stacks) from the photo. The vision model
 * reads "many stacked bars" well but guesses their number badly (12 for ~30). Scans a narrow strip
 * inside the panel's box from top to bottom, labels each pixel row with the nearest panel color and
 * counts the color runs. Writes the result to hints.bands of the element (in place) and returns what
 * changed. Panels without a usable box, or strips that do not alternate, are left alone.
 */
export async function measurePanelBands(image: Buffer, analysis: AnyRecord, imgW: number, imgH: number): Promise<BandMeasurement[]> {
  const out: BandMeasurement[] = [];
  for (const side of ['front', 'back'] as const) {
    const view = analysis?.[side];
    const garment = toBox(view?.garmentBox);
    if (!view || !garment || !Array.isArray(view.elements)) continue;
    for (let i = 0; i < view.elements.length; i += 1) {
      const element = view.elements[i];
      if (String(element?.type || '').toLowerCase() !== 'side-panel') continue;
      const hints: AnyRecord = element.hints && typeof element.hints === 'object' ? element.hints : {};
      const colors = (Array.isArray(hints.colors) ? hints.colors : []).map(normalizeHex).filter(Boolean) as string[];
      const declared = Number(hints.bands ?? hints.bandCount);
      if (colors.length < 2 || !(Number.isFinite(declared) || looksBanded(element))) continue;
      const box = toBox(element.bbox ?? hints.bbox);
      if (!box) continue;

      // One panel only (viewer left unless the panel is right-only), narrower than the box when the box spans both seams.
      const stripW = Math.min(box.width, garment.width * 0.15);
      const x0 = hints.sides === 'right' ? box.x + box.width - stripW : box.x;
      const inset = stripW * 0.25;
      const top = box.y;
      let bottom = box.y + box.height;
      const covers = [toUnit(view.occluderTop), ...boxesOf(view.occluders)
        .filter((o) => o.x < x0 + stripW && o.x + o.width > x0)
        .map((o) => o.y)]
        .filter((y): y is number => y !== undefined && y > top + box.height * 0.2 && y < bottom);
      if (covers.length) bottom = Math.min(...covers);

      const left = Math.round((x0 + inset) * imgW);
      const width = Math.round((stripW - inset * 2) * imgW);
      const pxTop = Math.round(top * imgH);
      const height = Math.round((bottom - top) * imgH);
      if (width < 2 || height < 20 || left < 0 || pxTop < 0 || left + width > imgW || pxTop + height > imgH) continue;
      const raw = await sharp(image).extract({ left, top: pxTop, width, height }).removeAlpha().raw().toBuffer();

      const palette = colors.map((h) => rgbToLab(...hexToRgb(h)));
      const labels: number[] = [];
      const channel = new Array<number>(width);
      for (let y = 0; y < height; y += 1) {
        const median = [0, 1, 2].map((c) => {
          for (let x = 0; x < width; x += 1) channel[x] = raw[(y * width + x) * 3 + c];
          const sorted = channel.slice(0, width).sort((a, b) => a - b);
          return sorted[Math.floor(width / 2)];
        }) as [number, number, number];
        const lab = rgbToLab(...median);
        let best = -1;
        let bestD = BAND_LABEL_MAX_DELTA_E;
        palette.forEach((p, k) => { const d = deltaE(lab, p); if (d < bestD) { bestD = d; best = k; } });
        // Rows that match no panel color (a seam, lettering) continue the current bar.
        labels.push(best >= 0 ? best : labels.length ? labels[labels.length - 1] : -1);
      }
      const runs = colorRuns(labels, Math.max(2, Math.round(height * 0.008)));
      if (runs.length < 4 || new Set(runs.map((r) => r.label)).size < 2) continue;
      const visible = (bottom - top) / box.height;
      const to = Math.max(2, Math.min(48, Math.round(runs.length / Math.max(0.3, visible))));
      const from = Number.isFinite(declared) ? declared : undefined;
      if (from === to) continue;
      hints.bands = to;
      element.hints = hints;
      out.push({ path: `${side}.elements[${i}].hints.bands`, ...(from !== undefined ? { from } : {}), to, rows: height, ...(visible < 0.999 ? { scaledFrom: runs.length } : {}) });
    }
  }
  return out;
}

/** Run-length of a label sequence; runs shorter than minRun (blurred edges, noise) are absorbed by their neighbours. */
export function colorRuns(labels: number[], minRun: number): Array<{ label: number; length: number }> {
  let runs: Array<{ label: number; length: number }> = [];
  for (const l of labels) {
    if (l < 0) continue;
    const last = runs[runs.length - 1];
    if (last && last.label === l) last.length += 1;
    else runs.push({ label: l, length: 1 });
  }
  for (let changed = true; changed;) {
    changed = false;
    const i = runs.findIndex((r) => r.length < minRun);
    if (i < 0 || runs.length < 2) break;
    const prev = runs[i - 1];
    const next = runs[i + 1];
    const target = !prev ? next : !next ? prev : prev.length >= next.length ? prev : next;
    target.length += runs[i].length;
    runs.splice(i, 1);
    // Merge neighbours that now touch with the same color.
    const merged: typeof runs = [];
    for (const r of runs) {
      const last = merged[merged.length - 1];
      if (last && last.label === r.label) last.length += r.length;
      else merged.push({ ...r });
    }
    runs = merged;
    changed = true;
  }
  return runs;
}
