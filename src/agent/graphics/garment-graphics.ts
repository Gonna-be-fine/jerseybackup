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

export const GRAPHIC_PRIMITIVES = ['sash', 'pinstripes', 'side-panel', 'hem-band'] as const;
export type GraphicPrimitive = (typeof GRAPHIC_PRIMITIVES)[number];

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
    .describe('sash band width / pinstripe line width / side-panel width, as a fraction of region width.'),
  taper: z.number().min(-0.9).max(0.9).optional()
    .describe('sash: >0 narrows toward "to" (blade look). side-panel: >0 wider at hem.'),
  accentLines: z.number().int().min(0).max(2).optional().describe('sash: thin parallel lines beside the band (0-2).'),
  // pinstripes
  count: z.number().int().min(1).max(16).optional().describe('pinstripes line count / hem-band band count (max 3).'),
  angle: z.number().min(-40).max(40).optional()
    .describe('Degrees. pinstripes: 0 = vertical. hem-band: 0 = horizontal.'),
  xStart: z.number().min(0).max(1).optional().describe('pinstripes coverage start (default 0.04).'),
  xEnd: z.number().min(0).max(1).optional().describe('pinstripes coverage end (default 0.96).'),
  // side panel
  sides: z.enum(['both', 'left', 'right']).optional(),
  startAt: z.enum(['armpit', 'chest', 'waist']).optional(),
  cut: z.enum(['straight', 'angled']).optional().describe('side-panel top edge: straight or a sharp diagonal cut.'),
  // hem band
  height: z.number().min(0.01).max(0.3).optional().describe('hem-band band height, fraction of region height.'),
  gap: z.number().min(0).max(0.2).optional().describe('hem-band gap between bands, fraction of region height.'),
  offset: z.number().min(0).max(0.5).optional().describe('hem-band distance from the hem, fraction of region height.'),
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

  const lines = spec.accentLines ?? 0;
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

  const make = (side: 'left' | 'right'): GraphicPolygon => {
    const outer: Point[] = [];
    const inner: Point[] = [];
    for (const y of ys) {
      const e = edgesAt(shape, y);
      const edge = side === 'left' ? e.left : e.right;
      const sign = side === 'left' ? 1 : -1;
      outer.push({ x: edge - sign * 0.05, y });
      if (y >= innerStartY - 1e-9) inner.push({ x: edge + sign * widthAt(y), y });
    }
    if (angled) {
      const e = edgesAt(shape, innerStartY);
      const edge = side === 'left' ? e.left : e.right;
      inner.unshift({ x: edge + (side === 'left' ? 1 : -1) * widthAt(innerStartY), y: innerStartY });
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
  const height = spec.height ?? 0.05;
  const gap = spec.gap ?? 0.025;
  const offset = spec.offset ?? 0.03;
  const rad = ((spec.angle ?? 0) * Math.PI) / 180;
  const dir = { x: Math.cos(rad), y: -Math.sin(rad) }; // positive angle rises to the right
  const polygons: GraphicPolygon[] = [];
  for (let i = 0; i < count; i += 1) {
    const bottom = shape.hemY - offset - i * (height + gap);
    const centerY = bottom - height / 2;
    const center = { x: shape.width * 0.5, y: centerY * shape.height };
    const a = sub(center, mul(dir, shape.width * 0.9));
    const b = add(center, mul(dir, shape.width * 0.9));
    const half = (height * shape.height) / 2;
    polygons.push({ points: band(a, b, half, half).map((p) => fromPx(shape, p)), fill: spec.color, role: 'band' });
  }
  return polygons;
}

const DEFAULT_Z: Record<GraphicPrimitive, number> = {
  pinstripes: 1,
  'side-panel': 2,
  'hem-band': 2,
  sash: 3,
};

export function buildGraphicPolygons(spec: GraphicSpec, shape: RegionShape): GraphicPolygon[] {
  const raw = spec.primitive === 'sash'
    ? buildSash(spec, shape)
    : spec.primitive === 'pinstripes'
      ? buildPinstripes(spec, shape)
      : spec.primitive === 'side-panel'
        ? buildSidePanels(spec, shape)
        : buildHemBands(spec, shape);
  return raw.flatMap((polygon) => {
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
    opacity: spec.opacity ?? 1,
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
