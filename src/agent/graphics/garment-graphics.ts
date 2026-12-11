import { svgPathProperties } from 'svg-path-properties';
import { z } from 'zod';

/**
 * Parametric garment graphics.
 *
 * The model chooses a primitive and a few parameters; this module computes
 * exact, clean polygons from the real template outline. Output is plain V2
 * "shape" overlays, so renderers need no changes.
 *
 * Coordinates: region-normalized (0..1 of the region's root-space bounding
 * box), viewer perspective ("left" = left side of the panel as drawn). All
 * angles and widths are computed in root-space pixels so they stay true on
 * non-square regions.
 */

export type Point = { x: number; y: number };

export const GRAPHIC_PRIMITIVES = [
  'sash',
  'pinstripes',
  'side-panel',
  'hem-band',
  'chevron',
  'shoulder-yoke',
  'gradient-fade',
  'halftone',
] as const;
export type GraphicPrimitive = (typeof GRAPHIC_PRIMITIVES)[number];

/** Surface textures: they may sit under typography and are judged by contrast only. */
export const TEXTURE_PRIMITIVES: GraphicPrimitive[] = ['pinstripes', 'gradient-fade', 'halftone'];

/** Halftone dots are one overlay each; keep a single graphic reasonable. */
export const MAX_HALFTONE_DOTS = 60;

export const GRAPHIC_ANCHORS = [
  'left-shoulder',
  'right-shoulder',
  'center-neck',
  'left-armpit',
  'right-armpit',
  'left-chest',
  'right-chest',
  'left-waist',
  'right-waist',
  'left-hem',
  'right-hem',
  'center-hem',
] as const;
export type GraphicAnchor = (typeof GRAPHIC_ANCHORS)[number];

const HexColor = z.string().regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/);

export const GraphicSpecSchema = z.object({
  id: z.string().min(1).max(30).regex(/^[a-z0-9_-]+$/)
    .describe('Stable lowercase id. Re-use the same id to adjust an existing graphic.'),
  primitive: z.enum(GRAPHIC_PRIMITIVES),
  regionId: z.string().min(1).max(80).describe('Physical region, usually FRONT_BODY or BACK_BODY.'),
  color: HexColor,
  secondaryColor: HexColor.optional().describe('sash accent lines color (defaults to color).'),
  opacity: z.number().min(0.05).max(1).default(1),
  zIndex: z.number().int().min(-1000).max(1000).optional(),
  counterpart: z.enum(['none', 'mirror', 'same']).default('none')
    .describe('Also build it on the paired region (front<->back). mirror = left/right flipped, same = identical.'),
  // sash
  from: z.enum(GRAPHIC_ANCHORS).optional().describe('sash start anchor (default left-shoulder).'),
  to: z.enum(GRAPHIC_ANCHORS).optional().describe('sash end anchor (default right-hem).'),
  // shared size parameter
  width: z.number().min(0.003).max(0.6).optional()
    .describe('sash band width / pinstripe line width / side-panel width / chevron band thickness, as a fraction of region width.'),
  taper: z.number().min(-0.9).max(0.9).optional()
    .describe('sash: >0 narrows toward "to" (blade look). side-panel: >0 wider at hem.'),
  accentLines: z.number().int().min(0).max(2).optional()
    .describe('sash / chevron: thin parallel accent lines in secondaryColor (0-2; defaults to 1 when secondaryColor is set). shoulder-yoke: 1 = thin trim line under the yoke edge (default when secondaryColor is set).'),
  // pinstripes
  count: z.number().int().min(1).max(16).optional()
    .describe('pinstripes line count / hem-band or chevron band count (max 3).'),
  angle: z.number().min(-40).max(40).optional()
    .describe('Degrees. pinstripes: 0 = vertical. hem-band / gradient-fade / halftone: tilt, 0 = straight. chevron: arm angle from horizontal (default 22).'),
  xStart: z.number().min(0).max(1).optional().describe('pinstripes coverage start (default 0.04).'),
  xEnd: z.number().min(0).max(1).optional().describe('pinstripes coverage end (default 0.96).'),
  // side panel
  sides: z.enum(['both', 'left', 'right']).optional(),
  startAt: z.enum(['armpit', 'chest', 'waist']).optional(),
  cut: z.enum(['straight', 'angled']).optional().describe('side-panel top edge: straight or a sharp diagonal cut.'),
  // hem band
  height: z.number().min(0.01).max(0.3).optional().describe('hem-band band height, fraction of region height.'),
  gap: z.number().min(0).max(0.2).optional().describe('hem-band / chevron gap between bands, fraction of region height.'),
  offset: z.number().min(0).max(0.5).optional()
    .describe('hem-band distance from the hem, fraction of region height. Default 0 = flush with the hem edge; values below 0.04 are snapped flush. Use >= 0.06 only for a stripe deliberately floating above the hem.'),
  // chevron
  y: z.number().min(0).max(1).optional().describe('chevron apex vertical position, fraction of region height (default 0.55).'),
  direction: z.enum(['down', 'up']).optional().describe('chevron: V points down (default) or up.'),
  // shoulder yoke
  depth: z.number().min(0.05).max(0.7).optional()
    .describe('shoulder-yoke lower edge height, fraction of region height (default just below the armpit).'),
  edgeShape: z.enum(['flat', 'arc', 'v']).optional().describe('shoulder-yoke lower edge shape (default arc).'),
  curve: z.number().min(-0.3).max(0.3).optional()
    .describe('shoulder-yoke: how far the centre of the arc/V drops below its ends (default 0.08; negative bulges up).'),
  // gradient fade / halftone
  solidEdge: z.enum(['bottom', 'top', 'left', 'right']).optional()
    .describe('gradient-fade / halftone: edge where the color is strongest (default bottom).'),
  extent: z.number().min(0.1).max(1).optional()
    .describe('gradient-fade / halftone: how far the effect reaches from solidEdge, fraction of the region (default 0.45).'),
  steps: z.number().int().min(3).max(12).optional().describe('gradient-fade band count (default 7).'),
  columns: z.number().int().min(3).max(12).optional().describe('halftone dots per row (default 9). columns x rows <= 60.'),
  rows: z.number().int().min(2).max(8).optional().describe('halftone rows (default 5).'),
  dotSize: z.number().min(0.01).max(0.1).optional()
    .describe('halftone largest dot diameter, fraction of region width (default fills ~90% of the grid cell).'),
});

export type GraphicSpec = z.infer<typeof GraphicSpecSchema>;

export interface RegionShape {
  id: string;
  /** Root-space size of the region bounding box. */
  width: number;
  height: number;
  /** Sampled outline, region-normalized. Breaks between subpaths are NaN points. */
  outline: Point[];
  anchors: Record<GraphicAnchor, Point>;
  armpitY: number;
  topY: number;
  hemY: number;
}

export interface RegionGeometryInput {
  id: string;
  geometry: string;
  matrix: { a: number; b: number; c: number; d: number; e: number; f: number };
  geometryBounds: { x: number; y: number; width: number; height: number } | null;
}

export interface GraphicPolygon {
  points: Point[];
  fill: string;
  role: string;
  /** Multiplier applied on top of spec.opacity (used by gradient steps). */
  opacity?: number;
}

// ---------------------------------------------------------------------------
// Region outline analysis
// ---------------------------------------------------------------------------

const OUTLINE_SAMPLES = 720;

export function buildRegionShape(
  region: RegionGeometryInput,
  anchorOverrides: Partial<Record<GraphicAnchor, Point>> = {},
): RegionShape {
  const b = region.geometryBounds;
  if (!b || !region.geometry) throw new Error(`Region ${region.id} has no geometry.`);
  const props = new svgPathProperties(region.geometry);
  const total = props.getTotalLength();
  const m = region.matrix;
  const outline: Point[] = [];
  let prev: Point | null = null;
  const step = total / OUTLINE_SAMPLES;
  for (let i = 0; i <= OUTLINE_SAMPLES; i += 1) {
    const p = props.getPointAtLength(Math.min(total, i * step));
    const rx = m.a * p.x + m.c * p.y + m.e;
    const ry = m.b * p.x + m.d * p.y + m.f;
    const point = { x: (rx - b.x) / b.width, y: (ry - b.y) / b.height };
    // A jump much longer than one sample step is a subpath move, not an edge.
    if (prev && Math.hypot((point.x - prev.x) * b.width, (point.y - prev.y) * b.height) > step * 6) {
      outline.push({ x: NaN, y: NaN });
    }
    outline.push(point);
    prev = point;
  }

  const shape: RegionShape = {
    id: region.id,
    width: b.width,
    height: b.height,
    outline,
    anchors: {} as Record<GraphicAnchor, Point>,
    armpitY: 0.3,
    topY: 0,
    hemY: 1,
  };
  deriveAnchors(shape);
  Object.assign(shape.anchors, anchorOverrides);
  return shape;
}

/** Sorted x positions where the outline crosses the horizontal line y. */
export function scanline(shape: Pick<RegionShape, 'outline'>, y: number): number[] {
  const xs: number[] = [];
  const o = shape.outline;
  for (let i = 0; i < o.length - 1; i += 1) {
    const p = o[i];
    const q = o[i + 1];
    if (Number.isNaN(p.x) || Number.isNaN(q.x)) continue;
    if ((p.y <= y && q.y > y) || (q.y <= y && p.y > y)) {
      xs.push(p.x + ((y - p.y) / (q.y - p.y)) * (q.x - p.x));
    }
  }
  return xs.sort((a, c) => a - c);
}

/** Outer left/right edge of the garment at height y (clamped to the body). */
export function edgesAt(shape: RegionShape, y: number): { left: number; right: number } {
  const yy = Math.min(Math.max(y, shape.topY + 0.001), shape.hemY - 0.001);
  const xs = scanline(shape, yy);
  if (xs.length >= 2) return { left: xs[0], right: xs[xs.length - 1] };
  return { left: 0, right: 1 };
}

function deriveAnchors(shape: RegionShape): void {
  const rows: Array<{ y: number; xs: number[] }> = [];
  for (let y = 0.002; y < 0.999; y += 0.004) {
    const xs = scanline(shape, y);
    if (xs.length >= 2) rows.push({ y, xs });
  }
  if (!rows.length) throw new Error(`Region ${shape.id} outline could not be analysed.`);

  shape.topY = rows[0].y;
  shape.hemY = rows[rows.length - 1].y;
  const minLeft = Math.min(...rows.map((r) => r.xs[0]));
  const maxRight = Math.max(...rows.map((r) => r.xs[r.xs.length - 1]));
  const full = rows.find((r) => r.xs[0] <= minLeft + 0.02 && r.xs[r.xs.length - 1] >= maxRight - 0.02);
  shape.armpitY = full ? full.y : shape.topY + (shape.hemY - shape.topY) * 0.3;

  // Shoulders: centre of each strap near the top, or inset corners of a flat top.
  const shoulderRow = rows.find((r) => r.y >= shape.topY + 0.02) || rows[0];
  const sx = shoulderRow.xs;
  const leftShoulderX = sx.length >= 4 ? (sx[0] + sx[1]) / 2 : sx[0] + (sx[sx.length - 1] - sx[0]) * 0.12;
  const rightShoulderX = sx.length >= 4
    ? (sx[sx.length - 2] + sx[sx.length - 1]) / 2
    : sx[sx.length - 1] - (sx[sx.length - 1] - sx[0]) * 0.12;

  // Neck: first height where the panel centre line is inside the garment.
  const inside = (xs: number[], x: number) => xs.filter((v) => v < x).length % 2 === 1;
  const neckRow = rows.find((r) => inside(r.xs, 0.5));
  const neckY = neckRow ? neckRow.y : shape.topY;

  const span = shape.hemY - shape.armpitY;
  const armpit = edgesAt(shape, shape.armpitY);
  const chestY = shape.armpitY + span * 0.14;
  const chest = edgesAt(shape, chestY);
  const waistY = shape.armpitY + span * 0.5;
  const waist = edgesAt(shape, waistY);
  const hem = edgesAt(shape, shape.hemY);

  shape.anchors = {
    'left-shoulder': { x: leftShoulderX, y: shoulderRow.y },
    'right-shoulder': { x: rightShoulderX, y: shoulderRow.y },
    'center-neck': { x: 0.5, y: neckY },
    'left-armpit': { x: armpit.left, y: shape.armpitY },
    'right-armpit': { x: armpit.right, y: shape.armpitY },
    'left-chest': { x: chest.left + (chest.right - chest.left) * 0.25, y: chestY },
    'right-chest': { x: chest.right - (chest.right - chest.left) * 0.25, y: chestY },
    'left-waist': { x: waist.left, y: waistY },
    'right-waist': { x: waist.right, y: waistY },
    'left-hem': { x: hem.left, y: shape.hemY },
    'right-hem': { x: hem.right, y: shape.hemY },
    'center-hem': { x: 0.5, y: shape.hemY },
  };
}

// ---------------------------------------------------------------------------
// Vector helpers (root-space pixels)
// ---------------------------------------------------------------------------

type V = { x: number; y: number };
const add = (a: V, b: V): V => ({ x: a.x + b.x, y: a.y + b.y });
const sub = (a: V, b: V): V => ({ x: a.x - b.x, y: a.y - b.y });
const mul = (a: V, k: number): V => ({ x: a.x * k, y: a.y * k });
const len = (a: V) => Math.hypot(a.x, a.y);
const unit = (a: V): V => {
  const l = len(a) || 1;
  return { x: a.x / l, y: a.y / l };
};

function toPx(shape: RegionShape, p: Point): V {
  return { x: p.x * shape.width, y: p.y * shape.height };
}

function fromPx(shape: RegionShape, p: V): Point {
  return { x: p.x / shape.width, y: p.y / shape.height };
}

/** Sutherland–Hodgman clip of a polygon to the 0..1 square. */
export function clipToUnitSquare(points: Point[]): Point[] {
  const edges: Array<[(p: Point) => boolean, (a: Point, b: Point) => Point]> = [
    [(p) => p.x >= 0, (a, b) => ({ x: 0, y: a.y + ((0 - a.x) / (b.x - a.x)) * (b.y - a.y) })],
    [(p) => p.x <= 1, (a, b) => ({ x: 1, y: a.y + ((1 - a.x) / (b.x - a.x)) * (b.y - a.y) })],
    [(p) => p.y >= 0, (a, b) => ({ x: a.x + ((0 - a.y) / (b.y - a.y)) * (b.x - a.x), y: 0 })],
    [(p) => p.y <= 1, (a, b) => ({ x: a.x + ((1 - a.y) / (b.y - a.y)) * (b.x - a.x), y: 1 })],
  ];
  let output = points;
  for (const [isInside, intersect] of edges) {
    const input = output;
    output = [];
    for (let i = 0; i < input.length; i += 1) {
      const current = input[i];
      const previous = input[(i + input.length - 1) % input.length];
      if (isInside(current)) {
        if (!isInside(previous)) output.push(intersect(previous, current));
        output.push(current);
      } else if (isInside(previous)) {
        output.push(intersect(previous, current));
      }
    }
    if (!output.length) return [];
  }
  return output;
}

function polygonArea(points: Point[]): number {
  let area = 0;
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    area += a.x * b.y - b.x * a.y;
  }
  return Math.abs(area) / 2;
}

function finalizePolygon(points: Point[]): Point[] | null {
  const clipped = clipToUnitSquare(points);
  const cleaned: Point[] = [];
  for (const p of clipped) {
    const q = { x: Math.round(p.x * 10000) / 10000, y: Math.round(p.y * 10000) / 10000 };
    const last = cleaned[cleaned.length - 1];
    if (!last || Math.abs(last.x - q.x) > 1e-4 || Math.abs(last.y - q.y) > 1e-4) cleaned.push(q);
  }
  if (cleaned.length > 1) {
    const first = cleaned[0];
    const last = cleaned[cleaned.length - 1];
    if (Math.abs(first.x - last.x) <= 1e-4 && Math.abs(first.y - last.y) <= 1e-4) cleaned.pop();
  }
  if (cleaned.length < 3 || cleaned.length > 32 || polygonArea(cleaned) < 1e-5) return null;
  return cleaned;
}

/** Quad from a centre line A->B with (possibly tapered) half widths, in pixels. */
function band(a: V, b: V, halfA: number, halfB: number): V[] {
  const n = unit({ x: -(b.y - a.y), y: b.x - a.x });
  return [add(a, mul(n, halfA)), add(b, mul(n, halfB)), sub(b, mul(n, halfB)), sub(a, mul(n, halfA))];
}

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------

function buildSash(spec: GraphicSpec, shape: RegionShape): GraphicPolygon[] {
  const from = shape.anchors[spec.from || 'left-shoulder'];
  const to = shape.anchors[spec.to || 'right-hem'];
  const a = toPx(shape, from);
  const b = toPx(shape, to);
  const dir = unit(sub(b, a));
  const length = len(sub(b, a)) || 1;
  // Extend well past both anchors; the garment outline clips the excess,
  // so the band always runs edge to edge.
  const ext = Math.max(length * 0.6, shape.width * 0.5);
  const start = sub(a, mul(dir, ext));
  const end = add(b, mul(dir, ext));
  const half = ((spec.width ?? 0.16) * shape.width) / 2;
  const taper = spec.taper ?? 0;
  const halfAt = (t: number) => Math.max(0, half * (1 - taper * t));
  const tStart = -ext / length;
  const tEnd = 1 + ext / length;

  const polygons: GraphicPolygon[] = [{
    points: band(start, end, halfAt(tStart), halfAt(tEnd)).map((p) => fromPx(shape, p)),
    fill: spec.color,
    role: 'band',
  }];

  const lines = spec.accentLines ?? (spec.secondaryColor ? 1 : 0);
  if (lines > 0) {
    const thickness = Math.max(shape.width * 0.006, half * 0.12);
    const gap = Math.max(shape.width * 0.008, half * 0.3);
    const n = unit({ x: -dir.y, y: dir.x });
    const sidesToDraw = lines === 1 ? [1] : [1, -1];
    for (const side of sidesToDraw) {
      const offsetAt = (t: number) => halfAt(t) + gap + thickness / 2;
      const s = add(start, mul(n, side * offsetAt(tStart)));
      const e = add(end, mul(n, side * offsetAt(tEnd)));
      polygons.push({
        points: band(s, e, thickness / 2, thickness / 2).map((p) => fromPx(shape, p)),
        fill: spec.secondaryColor || spec.color,
        role: 'accent-line',
      });
    }
  }
  return polygons;
}

function buildPinstripes(spec: GraphicSpec, shape: RegionShape): GraphicPolygon[] {
  const count = spec.count ?? 9;
  const xStart = spec.xStart ?? 0.04;
  const xEnd = spec.xEnd ?? 0.96;
  const half = ((spec.width ?? 0.012) * shape.width) / 2;
  const rad = ((spec.angle ?? 0) * Math.PI) / 180;
  const dir = { x: Math.sin(rad), y: Math.cos(rad) };
  const reach = shape.height * 0.9;
  const polygons: GraphicPolygon[] = [];
  for (let i = 0; i < count; i += 1) {
    const cx = count === 1 ? (xStart + xEnd) / 2 : xStart + ((xEnd - xStart) * i) / (count - 1);
    const center = { x: cx * shape.width, y: shape.height * 0.5 };
    const a = sub(center, mul(dir, reach));
    const b = add(center, mul(dir, reach));
    polygons.push({ points: band(a, b, half, half).map((p) => fromPx(shape, p)), fill: spec.color, role: 'stripe' });
  }
  return polygons;
}

function buildSidePanels(spec: GraphicSpec, shape: RegionShape): GraphicPolygon[] {
  const startAt = spec.startAt || 'armpit';
  const y0 = startAt === 'waist'
    ? shape.anchors['left-waist'].y
    : startAt === 'chest'
      ? shape.anchors['left-chest'].y
      : shape.armpitY - 0.015;
  const wTop = spec.width ?? 0.14;
  const taper = spec.taper ?? 0;
  const wBottom = Math.max(0.01, wTop * (1 + taper));
  const angled = spec.cut === 'angled';
  const steps = 10;
  const ys: number[] = [];
  for (let i = 0; i <= steps; i += 1) ys.push(y0 + ((1.02 - y0) * i) / steps);
  const widthAt = (y: number) => wTop + (wBottom - wTop) * ((y - y0) / (1.02 - y0));
  // Angled cut: the inner edge starts lower, giving a sharp diagonal top.
  const innerStartY = angled ? Math.min(0.95, y0 + 0.12) : y0;
  // Above the armpit the outline curves inward (armhole). Measuring the panel
  // from that curve made the top bulge into a spike, so measure from the side
  // seam just below the armpit; the region clip trims anything above it.
  const seamAt = (y: number) => edgesAt(shape, Math.max(y, shape.armpitY + 0.005));

  const make = (side: 'left' | 'right'): GraphicPolygon => {
    const outer: Point[] = [];
    const inner: Point[] = [];
    const sign = side === 'left' ? 1 : -1;
    for (const y of ys) {
      const e = seamAt(y);
      const edge = side === 'left' ? e.left : e.right;
      outer.push({ x: edge - sign * 0.05, y });
      if (y >= innerStartY - 1e-9) inner.push({ x: edge + sign * widthAt(y), y });
    }
    if (angled) {
      const e = seamAt(innerStartY);
      const edge = side === 'left' ? e.left : e.right;
      inner.unshift({ x: edge + sign * widthAt(innerStartY), y: innerStartY });
    }
    return { points: [...outer, ...inner.reverse()], fill: spec.color, role: `${side}-panel` };
  };

  const sides = spec.sides || 'both';
  const polygons: GraphicPolygon[] = [];
  if (sides === 'both' || sides === 'left') polygons.push(make('left'));
  if (sides === 'both' || sides === 'right') polygons.push(make('right'));
  return polygons;
}

function buildHemBands(spec: GraphicSpec, shape: RegionShape): GraphicPolygon[] {
  const count = Math.min(3, spec.count ?? 1);
  // Models sometimes pass the band thickness as `width`.
  const height = spec.height ?? (spec.width !== undefined && spec.width <= 0.3 ? spec.width : 0.05);
  const gap = spec.gap ?? 0.025;
  // Default: sit flush on the hem. A floating band leaves a strip of base color below it.
  // A gap of a few percent reads as a misplacement, so small offsets snap flush.
  const offset = spec.offset ?? 0;
  const flush = offset < 0.04;
  const rad = ((spec.angle ?? 0) * Math.PI) / 180;
  const dir = { x: Math.cos(rad), y: -Math.sin(rad) }; // positive angle rises to the right
  const polygons: GraphicPolygon[] = [];
  for (let i = 0; i < count; i += 1) {
    const baseOffset = flush ? 0 : offset;
    let bottom = shape.hemY - baseOffset - i * (height + gap);
    const top = bottom - height;
    // The band touching the hem extends past it; the region clip gives a clean edge.
    if (flush && i === 0) bottom = 1.06;
    const centerY = (top + bottom) / 2;
    const center = { x: shape.width * 0.5, y: centerY * shape.height };
    const a = sub(center, mul(dir, shape.width * 0.9));
    const b = add(center, mul(dir, shape.width * 0.9));
    const half = ((bottom - top) * shape.height) / 2;
    polygons.push({ points: band(a, b, half, half).map((p) => fromPx(shape, p)), fill: spec.color, role: 'band' });
  }
  return polygons;
}

function buildChevrons(spec: GraphicSpec, shape: RegionShape): GraphicPolygon[] {
  const count = Math.min(3, spec.count ?? 1);
  const thick = (spec.width ?? 0.05) * shape.width;
  const gap = (spec.gap ?? 0.025) * shape.height;
  const rad = (Math.min(40, Math.max(8, Math.abs(spec.angle ?? 22))) * Math.PI) / 180;
  // down: apex is the lowest point; up: apex is the highest point.
  const sign = spec.direction === 'up' ? -1 : 1;
  const apexY = (spec.y ?? 0.55) * shape.height;
  const cx = shape.width / 2;
  const reach = shape.width * 0.62; // past both side seams; the outline clips it
  const rise = Math.tan(rad) * reach;
  const vThick = thick / Math.cos(rad); // constant perpendicular thickness
  // A V band whose apex sits at ay and extends away from the apex by vt.
  const vBand = (ay: number, vt: number): V[] => [
    { x: cx - reach, y: ay - sign * rise },
    { x: cx, y: ay },
    { x: cx + reach, y: ay - sign * rise },
    { x: cx + reach, y: ay - sign * (rise + vt) },
    { x: cx, y: ay - sign * vt },
    { x: cx - reach, y: ay - sign * (rise + vt) },
  ];
  const polygons: GraphicPolygon[] = [];
  for (let i = 0; i < count; i += 1) {
    const ay = apexY - sign * i * (vThick + gap);
    polygons.push({ points: vBand(ay, vThick).map((p) => fromPx(shape, p)), fill: spec.color, role: 'chevron' });
  }
  const lines = spec.accentLines ?? (spec.secondaryColor ? 1 : 0);
  if (lines > 0) {
    const lineT = Math.max(shape.width * 0.006, thick * 0.25) / Math.cos(rad);
    const lineGap = Math.max(shape.height * 0.008, vThick * 0.35);
    const accent = spec.secondaryColor || spec.color;
    // 1st line follows the apex side, 2nd line the far side of the stack.
    polygons.push({
      points: vBand(apexY + sign * (lineGap + lineT), lineT).map((p) => fromPx(shape, p)),
      fill: accent,
      role: 'chevron-accent',
    });
    if (lines > 1) {
      const farEdge = apexY - sign * ((count - 1) * (vThick + gap) + vThick);
      polygons.push({
        points: vBand(farEdge - sign * lineGap, lineT).map((p) => fromPx(shape, p)),
        fill: accent,
        role: 'chevron-accent',
      });
    }
  }
  return polygons;
}

function buildShoulderYoke(spec: GraphicSpec, shape: RegionShape): GraphicPolygon[] {
  const depth = spec.depth ?? Math.min(0.6, shape.armpitY + 0.06);
  const edge = spec.edgeShape || 'arc';
  const curve = edge === 'flat' ? 0 : spec.curve ?? 0.08;
  const n = 12;
  const edgeAt = (x: number) => {
    const t = (x - 0.5) / 0.55; // -1..1 across the panel
    const drop = edge === 'v' ? curve * (1 - Math.abs(t)) : curve * (1 - t * t);
    return depth + drop;
  };
  const xs: number[] = [];
  for (let i = 0; i <= n; i += 1) xs.push(1.05 - (1.1 * i) / n);
  if (edge === 'v' && !xs.includes(0.5)) xs.splice(n / 2, 1, 0.5);

  const polygons: GraphicPolygon[] = [{
    points: [{ x: -0.05, y: -0.05 }, { x: 1.05, y: -0.05 }, ...xs.map((x) => ({ x, y: edgeAt(x) }))],
    fill: spec.color,
    role: 'yoke',
  }];
  if ((spec.accentLines ?? (spec.secondaryColor ? 1 : 0)) > 0) {
    const gap = 0.012;
    const thickness = 0.012;
    const upper = xs.map((x) => ({ x, y: edgeAt(x) + gap }));
    const lower = [...xs].reverse().map((x) => ({ x, y: edgeAt(x) + gap + thickness }));
    polygons.push({ points: [...upper, ...lower], fill: spec.secondaryColor || spec.color, role: 'yoke-trim' });
  }
  return polygons;
}

/** Axis frame for effects that grow from one panel edge (pixels). */
function edgeFrame(shape: RegionShape, solidEdge: GraphicSpec['solidEdge'], angleDeg = 0) {
  const W = shape.width;
  const H = shape.height;
  let origin: V;
  let axis: V;
  let full: number;
  let across: number;
  switch (solidEdge) {
    case 'top': origin = { x: W / 2, y: 0 }; axis = { x: 0, y: 1 }; full = H; across = W; break;
    case 'left': origin = { x: 0, y: H / 2 }; axis = { x: 1, y: 0 }; full = W; across = H; break;
    case 'right': origin = { x: W, y: H / 2 }; axis = { x: -1, y: 0 }; full = W; across = H; break;
    default: origin = { x: W / 2, y: H }; axis = { x: 0, y: -1 }; full = H; across = W;
  }
  const r = (angleDeg * Math.PI) / 180;
  axis = { x: axis.x * Math.cos(r) - axis.y * Math.sin(r), y: axis.x * Math.sin(r) + axis.y * Math.cos(r) };
  const perp = { x: -axis.y, y: axis.x };
  return { origin, axis, perp, full, across };
}

function buildGradientFade(spec: GraphicSpec, shape: RegionShape): GraphicPolygon[] {
  const steps = spec.steps ?? 7;
  const { origin, axis, perp, full, across } = edgeFrame(shape, spec.solidEdge, spec.angle ?? 0);
  const length = (spec.extent ?? 0.45) * full;
  const bandLength = length / steps;
  const polygons: GraphicPolygon[] = [];
  for (let i = 0; i < steps; i += 1) {
    // The first band also covers a little outside the solid edge.
    const start = i === 0 ? -0.05 * full : bandLength * i;
    const end = bandLength * (i + 1);
    const centre = add(origin, mul(axis, (start + end) / 2));
    const a = sub(centre, mul(perp, across));
    const b = add(centre, mul(perp, across));
    const half = (end - start) / 2;
    polygons.push({
      points: band(a, b, half, half).map((p) => fromPx(shape, p)),
      fill: spec.color,
      role: 'fade-step',
      opacity: 1 - i / steps,
    });
  }
  return polygons;
}

function buildHalftone(spec: GraphicSpec, shape: RegionShape): GraphicPolygon[] {
  const columns = spec.columns ?? 9;
  const rows = spec.rows ?? 5;
  if (columns * rows > MAX_HALFTONE_DOTS) {
    throw new Error(`halftone columns x rows = ${columns * rows} exceeds ${MAX_HALFTONE_DOTS}; reduce columns or rows.`);
  }
  const { origin, axis, perp, full, across } = edgeFrame(shape, spec.solidEdge, spec.angle ?? 0);
  const length = (spec.extent ?? 0.45) * full;
  const rowStep = length / rows;
  const colStep = across / columns;
  const maxDiameter = spec.dotSize ? spec.dotSize * shape.width : Math.min(rowStep, colStep) * 0.9;
  const polygons: GraphicPolygon[] = [];
  for (let r = 0; r < rows; r += 1) {
    const diameter = maxDiameter * (1 - r / rows);
    if (diameter < maxDiameter * 0.18) continue;
    const stagger = r % 2 ? colStep / 2 : 0;
    for (let c = 0; c < columns; c += 1) {
      const offset = -across / 2 + colStep * (c + 0.5) + stagger;
      if (offset > across / 2) continue;
      const centre = add(add(origin, mul(axis, rowStep * (r + 0.5))), mul(perp, offset));
      const points: V[] = [];
      for (let k = 0; k < 8; k += 1) {
        const t = (Math.PI * 2 * k) / 8 + Math.PI / 8;
        points.push({ x: centre.x + (Math.cos(t) * diameter) / 2, y: centre.y + (Math.sin(t) * diameter) / 2 });
      }
      polygons.push({ points: points.map((p) => fromPx(shape, p)), fill: spec.color, role: 'dot' });
    }
  }
  return polygons;
}

const DEFAULT_Z: Record<GraphicPrimitive, number> = {
  'gradient-fade': 0,
  pinstripes: 1,
  halftone: 1,
  'side-panel': 2,
  'hem-band': 3,
  'shoulder-yoke': 2,
  chevron: 4,
  sash: 4,
};

const BUILDERS: Record<GraphicPrimitive, (spec: GraphicSpec, shape: RegionShape) => GraphicPolygon[]> = {
  sash: buildSash,
  pinstripes: buildPinstripes,
  'side-panel': buildSidePanels,
  'hem-band': buildHemBands,
  chevron: buildChevrons,
  'shoulder-yoke': buildShoulderYoke,
  'gradient-fade': buildGradientFade,
  halftone: buildHalftone,
};

export function buildGraphicPolygons(spec: GraphicSpec, shape: RegionShape): GraphicPolygon[] {
  const raw = BUILDERS[spec.primitive](spec, shape);
  return raw.flatMap((polygon) => {
    if ((polygon.opacity ?? 1) * (spec.opacity ?? 1) < 0.03) return [];
    const points = finalizePolygon(polygon.points);
    return points ? [{ ...polygon, points }] : [];
  });
}

/** Overlays for one region. Ids: `${spec.id}-${suffix}${n}`; all share groupId = spec.id. */
export function buildGraphicOverlays(spec: GraphicSpec, shape: RegionShape, suffix = '') {
  const zIndex = spec.zIndex ?? DEFAULT_Z[spec.primitive];
  return buildGraphicPolygons(spec, shape).map((polygon, index) => ({
    id: `${spec.id}-${suffix}${index + 1}`,
    groupId: spec.id,
    type: 'shape' as const,
    shape: 'polygon' as const,
    regionId: shape.id,
    description: `${spec.primitive} ${polygon.role}`,
    position: { x: 0, y: 0, width: 1, height: 1 },
    points: polygon.points,
    fill: polygon.fill,
    strokeWidth: 0,
    rotation: 0,
    opacity: Math.round((spec.opacity ?? 1) * (polygon.opacity ?? 1) * 1000) / 1000,
    zIndex,
  }));
}

/** The same graphic as it should appear on the counterpart panel, left/right flipped. */
export function mirrorGraphicSpec(spec: GraphicSpec): GraphicSpec {
  const flip = (anchor?: GraphicAnchor): GraphicAnchor | undefined => {
    if (!anchor) return anchor;
    if (anchor.startsWith('left-')) return anchor.replace('left-', 'right-') as GraphicAnchor;
    if (anchor.startsWith('right-')) return anchor.replace('right-', 'left-') as GraphicAnchor;
    return anchor;
  };
  const hasRange = spec.xStart !== undefined || spec.xEnd !== undefined;
  return {
    ...spec,
    from: flip(spec.from || 'left-shoulder'),
    to: flip(spec.to || 'right-hem'),
    angle: spec.angle === undefined ? undefined : -spec.angle,
    sides: spec.sides === 'left' ? 'right' : spec.sides === 'right' ? 'left' : spec.sides,
    solidEdge: spec.solidEdge === 'left' ? 'right' : spec.solidEdge === 'right' ? 'left' : spec.solidEdge,
    xStart: hasRange ? 1 - (spec.xEnd ?? 0.96) : undefined,
    xEnd: hasRange ? 1 - (spec.xStart ?? 0.04) : undefined,
  };
}

/** Fraction of a rectangle (region-normalized) covered by any of the polygons. */
export function coverageOfRect(
  polygons: Array<{ points: Point[] }>,
  rect: { x: number; y: number; width: number; height: number },
): number {
  let hit = 0;
  let total = 0;
  for (let i = 0; i < 8; i += 1) {
    for (let j = 0; j < 6; j += 1) {
      const x = rect.x + (rect.width * (i + 0.5)) / 8;
      const y = rect.y + (rect.height * (j + 0.5)) / 6;
      total += 1;
      if (polygons.some((p) => pointInPolygon(x, y, p.points))) hit += 1;
    }
  }
  return total ? hit / total : 0;
}

function pointInPolygon(x: number, y: number, polygon: Point[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i];
    const b = polygon[j];
    if ((a.y > y) !== (b.y > y) && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y || 1e-9) + a.x) inside = !inside;
  }
  return inside;
}



