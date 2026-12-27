import { svgPathProperties } from 'svg-path-properties';
import { z } from 'zod';
import type { PanelOverlayV2 } from '../schemas/jersey-design-document-v2.schema';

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
  'side-shards',
  'flank-sweep',
  'hem-band',
  'chevron',
  'shoulder-yoke',
  'gradient-fade',
  'halftone',
  'chest-band',
  'slash-strokes',
  'side-symbols',
  'geometric-mosaic',
  'color-split',
  'side-stripes',
  'symbol-row',
  // Surface textures and ornaments (samples/1216).
  'stripe-fade',
  'wave-lines',
  'scale-pattern',
  'sunburst',
  'ornament-band',
  // Painted brush-stroke band with frayed edges and splatter (samples/1213).
  'paint-band',
  // Lower-garment primitives: they need a template seam line (pant profiles).
  'seam-stripes',
  'seam-panel',
  'waistband',
  'leg-sash',
  'leg-chevron',
  'seam-symbols',
] as const;
export type GraphicPrimitive = (typeof GRAPHIC_PRIMITIVES)[number];

/** Primitives that follow the outer side seam of a leg piece (template seamLines). */
export const SEAM_PRIMITIVES: GraphicPrimitive[] = ['seam-stripes', 'seam-panel', 'leg-sash', 'leg-chevron', 'seam-symbols'];

/** Surface textures: they may sit under typography and are judged by contrast only. */
export const TEXTURE_PRIMITIVES: GraphicPrimitive[] = ['pinstripes', 'gradient-fade', 'halftone', 'geometric-mosaic', 'stripe-fade', 'wave-lines', 'scale-pattern', 'sunburst'];

/** Primitives drawn directly as one SVG layer (strokes / circles, no polygons). */
export const SVG_PRIMITIVES: GraphicPrimitive[] = ['gradient-fade', 'wave-lines', 'scale-pattern'];

/** Halftone dots are one overlay each; keep a single graphic reasonable. */
export const MAX_HALFTONE_DOTS = 900;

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

/** Motifs shared by side-symbols, symbol-row and side-panel ornaments. */
export const GRAPHIC_SYMBOLS = ['star', 'bolt', 'triangle', 'chevron', 'diamond', 'slash', 'circle'] as const;
export type GraphicSymbol = (typeof GRAPHIC_SYMBOLS)[number];

/** Edge profiles for dividing lines (color-split, shoulder-yoke, chest-band). */
export const EDGE_SHAPES = ['flat', 'arc', 'v', 'wave', 'zigzag', 'torn', 'spikes'] as const;
export type EdgeShape = (typeof EDGE_SHAPES)[number];

/** Repeating units of an ornament-band (tribal / aztec / folk borders). */
export const ORNAMENT_MOTIFS = ['diamond-chain', 'zigzag', 'triangles', 'stepped', 'greek-key', 'arrows', 'flames', 'clover', 'houndstooth', 'slashes'] as const;
export type OrnamentMotif = (typeof ORNAMENT_MOTIFS)[number];

export const HALFTONE_SHAPES = ['circle', 'diamond', 'square', 'hexagon', 'star', 'triangle', 'cross', 'checker'] as const;

const HexColor = z.string().regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/);

export const GraphicSpecSchema = z.object({
  id: z.string().min(1).max(30).regex(/^[a-z0-9_-]+$/)
    .describe('Stable lowercase id. Re-use the same id to adjust an existing graphic.'),
  primitive: z.enum(GRAPHIC_PRIMITIVES),
  regionId: z.string().min(1).max(80).describe('Physical region, usually FRONT_BODY or BACK_BODY.'),
  color: HexColor,
  secondaryColor: HexColor.optional().describe('sash accent lines / flank-sweep outer wedge fill color (defaults to color; the wedge is omitted for sash).'),
  opacity: z.number().min(0.05).max(1).default(1),
  zIndex: z.number().int().min(-1000).max(1000).optional(),
  counterpart: z.enum(['none', 'mirror', 'same']).default('none')
    .describe('Also build it on the paired region (front<->back). mirror = left/right flipped, same = identical.'),
  // sash
  from: z.enum(GRAPHIC_ANCHORS).optional().describe('sash start anchor (default left-shoulder).'),
  to: z.enum(GRAPHIC_ANCHORS).optional().describe('sash end anchor (default right-hem).'),
  // shared size parameter
  width: z.number().min(0.003).max(0.6).optional()
    .describe('sash band width / pinstripe line width / side-panel, side-shards or flank-sweep band width / chevron band thickness, as a fraction of region width.'),
  taper: z.number().min(-0.9).max(0.9).optional()
    .describe('sash: >0 narrows toward "to" (blade look). side-panel / side-shards / flank-sweep: >0 wider at hem.'),
  accentLines: z.number().int().min(0).max(2).optional()
    .describe('sash / chevron: thin parallel accent lines in secondaryColor (0-2; defaults to 1 when secondaryColor is set). shoulder-yoke: 1 = thin trim line under the yoke edge (default when secondaryColor is set).'),
  // pinstripes
  count: z.number().int().min(1).max(40).optional()
    .describe('pinstripes line count (max 16) / hem-band or chevron band count (max 3) / chest-band stacked stripes (max 5) / side-stripes lines per side (max 6) / symbols in a side-symbols column or symbol-row (max 12 / 16) / side-shards major spikes per side (2-6, default 4) / flank-sweep fine fan lines in the outer wedge (1-40, default 12) / color-split waves, zigzag teeth or spikes (max 40) / paint-band splatter droplets (1-40, default 16).'),
  angle: z.number().min(-80).max(80).optional()
    .describe('Degrees. pinstripes: 0 = vertical (max 40). hem-band / gradient-fade / halftone / paint-band: tilt, 0 = straight (max 40). chevron: arm angle from horizontal (default 22). slash-strokes: angle from horizontal, positive rises to the right (default 55).'),
  xStart: z.number().min(0).max(1).optional().describe('pinstripes coverage start (default 0.04). halftone: only draw motifs at or right of this fraction of region width (default 0 = no limit).'),
  xEnd: z.number().min(0).max(1).optional().describe('pinstripes coverage end (default 0.96). halftone: only draw motifs at or left of this fraction of region width (default 1 = no limit).'),
  // side panel
  sides: z.enum(['both', 'left', 'right']).optional().describe('side-panel / side-shards / flank-sweep / side-stripes: which flank(s) to draw (default both).'),
  startAt: z.enum(['armpit', 'chest', 'waist']).optional().describe('side-panel / side-shards / side-stripes / flank-sweep / ornament-band: where the graphic starts (default armpit; flank-sweep default chest).'),
  cut: z.enum(['straight', 'angled', 'pointed']).optional().describe('side-panel / side-shards top edge: straight or a sharp diagonal cut (pointed not supported). flank-sweep: straight (flat cut), angled (slanted diagonal cut), or pointed (the band opens from a sharp tip at the seam into full width, instead of being cut off blunt).'),
  reach: z.number().min(0.08).max(0.95).optional()
    .describe('flank-sweep: how far inward the centre of the diagonal band reaches at the hem, fraction of region width (default 0.52 = just past the centre of the body).'),
  // hem band
  height: z.number().min(0.01).max(0.4).optional().describe('hem-band band height / chest-band stripe height / paint-band brush-stroke thickness, fraction of region height.'),
  gap: z.number().min(0).max(0.2).optional().describe('hem-band / chevron / stacked chest-band gap between bands and color-split gap between edge stripes (fraction of region height); side-stripes gap between lines (fraction of region width).'),
  offset: z.number().min(0).max(0.5).optional()
    .describe('hem-band distance from the hem, fraction of region height. Default 0 = flush with the hem edge; values below 0.04 are snapped flush. Use >= 0.06 only for a stripe deliberately floating above the hem.'),
  // chevron
  x: z.number().min(0).max(1).optional().describe('slash-strokes / side-symbols: horizontal centre of the group, fraction of region width (slash default 0.25, symbols default 0.07 = on the side seam). side-stripes: inset of the first line from the seam (default 0.02). color-split with solidEdge left/right: x of the dividing line (default 0.5).'),
  symbol: z.enum(GRAPHIC_SYMBOLS).optional()
    .describe('side-symbols / symbol-row motif (default star). triangle in side-symbols = sawtooth tooth whose base sits on the side seam and points inward; chevron = V arrow; slash = short diagonal bar (hatching); circle = dot.'),
  y: z.number().min(0).max(1).optional().describe('chevron apex / chest-band centre (first stripe) / paint-band centre / slash-strokes group centre / symbol-row centre line / color-split dividing line (solidEdge top/bottom, default 0.55), fraction of region height.'),
  length: z.number().min(0.03).max(0.9).optional().describe('slash-strokes: stroke length; side-symbols: length of the column the symbols are spread over (fraction of region height, default 0.5); color-split spikes: longest spike (default 0.18).'),
  direction: z.enum(['down', 'up']).optional().describe('chevron: V points down (default) or up. seam-symbols: up flips the symbols vertically (a bolt shooting up).'),
  // shoulder yoke
  depth: z.number().min(0.05).max(0.7).optional()
    .describe('shoulder-yoke lower edge height, fraction of region height (default just below the armpit).'),
  edgeShape: z.enum(EDGE_SHAPES).optional()
    .describe('Dividing edge profile. shoulder-yoke lower edge (default arc), color-split edge (default flat), chest-band edges (default flat). flat/arc/v use curve; wave/zigzag/torn use amplitude + count; spikes (color-split) = streaks/flames shooting from the solid area into the other color (count, length). side-panel inner edge / seam-panel both edges (default flat): wave, zigzag (sawtooth teeth), spikes (flame tongues pointing up into the body), torn (ragged brush edge); amplitude + count.'),
  amplitude: z.number().min(0).max(0.2).optional()
    .describe('wave / zigzag / torn edge depth, fraction of region height (default 0.035 wave, 0.03 zigzag, 0.02 torn). side-panel / seam-panel edges: how far the teeth / flames / brush strokes reach into the body, fraction of region width (default 0.035). side-shards: how far each shard tooth pulls back toward the seam between sharp tips, fraction of region width (default about 0.55 of width). paint-band: how ragged / frayed the brush edges are, fraction of region height (default 0.022).'),
  curve: z.number().min(-0.3).max(0.3).optional()
    .describe('shoulder-yoke: how far the centre of the arc/V drops below its ends (default 0.08; negative bulges up). side-panel: bend of the inner edge at mid height (fraction of region width; >0 bulges toward the centre, <0 pinches). flank-sweep: bow of the diagonal band at mid height (>0 bows toward the body centre, <0 toward the side seam; 0 = straight). sash: bow of the band between its anchors (0.05-0.25; >0 the arc sags toward the hem, <0 it bulges toward the shoulders; 0 = straight). paint-band: arch of the brush stroke (>0 rises in the middle).'),
  // gradient fade / halftone
  solidEdge: z.enum(['bottom', 'top', 'left', 'right']).optional()
    .describe('gradient-fade / halftone: edge where the color is strongest (default bottom). color-split: the side of the dividing line that gets the color (default bottom). halftone with sides both + left/right = dots strongest at both side seams. Ignored when seamCentered is true.'),
  extent: z.number().min(0.1).max(1).optional()
    .describe('gradient-fade / halftone: how far the effect reaches from solidEdge, fraction of the region (default 0.45). halftone with seamCentered: half-width of the field on EACH side of the outer side seam, fraction of region width (default 0.2).'),
  steps: z.number().int().min(3).max(12).optional().describe('deprecated: gradients are now smooth.'),
  colors: z.array(HexColor).min(1).max(6).optional()
    .describe('gradient-fade: multi-color gradient stops, listed from solidEdge outward (overrides color). geometric-mosaic: tile colors. side-panel: colors blended from the top of the panel to the hem. side-shards: 2-6 nested layer colors from the outer silhouette inward (e.g. green outer, white middle, black core), cycled through layers. color-split: thin stripes following the dividing edge, from the edge outward. chest-band / hem-band / waistband / seam-stripes: one color per stacked band or stripe, cycled. side-stripes: line colors from the seam inward. side-symbols / symbol-row: symbol fills, cycled. ornament-band: motif fills, cycled per unit / row. paint-band: 2-4 paint colors layered top to bottom in one multi-color brush stroke.'),
  hold: z.number().min(0).max(0.9).optional()
    .describe('gradient-fade: fraction of the extent that stays fully solid before the fade starts (default 0; 0.5 = solid block with a soft edge).'),
  columns: z.number().int().min(3).max(48).optional().describe('halftone dots per row (default 9; 12-16 for an all-over print). columns x rows <= 900.'),
  rows: z.number().int().min(2).max(48).optional().describe('halftone rows (default: a tight lattice over the extent).'),
  dotShape: z.enum(HALFTONE_SHAPES).optional()
    .describe('halftone motif shape (default circle; hexagon = honeycomb dots; star / triangle / cross = small repeated motifs; checker = touching squares on alternate cells, a checkerboard that breaks up away from solidEdge).'),
  minDotScale: z.number().min(0.05).max(1).optional()
    .describe('halftone size of the smallest dots relative to the largest (default 0.15; 1 = uniform repeat).'),
  boundaryCurve: z.number().min(-0.3).max(0.3).optional()
    .describe('halftone with solidEdge top: bend the far boundary like a shoulder-yoke arc edge (same meaning as the yoke curve: >0 the middle reaches lower, <0 the body arches up in the middle). extent is the deepest point. Used to keep a texture inside a curved yoke.'),
  edgeWidth: z.number().min(0.004).max(0.05).optional()
    .describe('side-panel: thickness of the inner edge piping in secondaryColor (default 0.012). color-split: thickness of each edge stripe (default 0.014).'),
  panelShape: z.enum(['straight', 'bow', 'flare', 'crescent', 'hourglass']).optional()
    .describe('side-panel inner edge: straight (default), bow = smooth arc bulging toward the centre, flare = narrow at the armpit curving wider toward the hem, crescent = wide under the armpit curving narrower toward the hem, hourglass = pinched at the waist. curve overrides the bend amount.'),
  dotSize: z.number().min(0.01).max(0.1).optional()
    .describe('halftone largest dot diameter, fraction of region width (default fills ~90% of the grid cell). paint-band: largest splatter droplet diameter, fraction of region width (default 0.014).'),
  // geometric mosaic
  tileShape: z.enum(['diamond', 'triangle', 'hexagon', 'shard']).optional()
    .describe('geometric-mosaic: tile shape (default diamond).'),
  tileAspect: z.number().min(0.4).max(3).optional()
    .describe('geometric-mosaic: tile height / width (default 1.6 for diamonds = tall argyle, 1 otherwise).'),
  overlap: z.number().min(0).max(0.8).optional()
    .describe('geometric-mosaic: how much neighbouring tiles overlap (0 = edge to edge, 0.25 default, 0.5 heavy layering).'),
  sizeJitter: z.number().min(0).max(0.6).optional()
    .describe('geometric-mosaic: random size variation between tiles (0 = uniform, default 0.25). halftone: dissolve, motifs randomly drop out and vary in size, more away from solidEdge (0.3-0.6 = pixelated / disintegrating look, default 0). wave-lines contour: how irregular the lines are (default 0.35).'),
  minOpacity: z.number().min(0.05).max(1).optional()
    .describe('geometric-mosaic: lowest tile opacity; tiles vary between this and 1 (1 = opaque, default 0.35 = translucent layers).'),
  seed: z.number().int().min(0).max(99999).optional()
    .describe('geometric-mosaic / paint-band / side-shards: random seed; same seed = same layout (default derived from id).'),
  // side-panel ornaments
  ornament: z.enum(['none', 'circle', 'medallion', 'star', 'diamond', 'bar', 'chevron', 'slash']).optional()
    .describe('side-panel: a column of small motifs inside the panel (medallion = ring with a centre dot, bar = short horizontal dash / ladder, chevron = stacked V arrows, slash = diagonal hatching bars).'),
  ornamentColor: HexColor.optional().describe('side-panel: ornament color (defaults to secondaryColor, then white).'),
  ornamentCount: z.number().int().min(1).max(16).optional()
    .describe('side-panel: ornaments per side (default: as many as fit).'),
  ornamentSize: z.number().min(0.2).max(0.95).optional()
    .describe('side-panel: ornament diameter relative to the panel width (default 0.6).'),
  bandCount: z.number().int().min(2).max(48).optional()
    .describe('side-panel: split the panel into this many stacked bars whose fills cycle through colors in order (barber / regimental bars, e.g. red-yellow-navy repeating down the seam) instead of blending them. colors defaults to [color, secondaryColor].'),
  bandAngle: z.number().min(-45).max(45).optional()
    .describe('side-panel with bandCount: slant of the bars in degrees (0 = horizontal, positive = the inner end sits lower; the right side is mirrored).'),
  // stripe-fade / wave-lines / scale-pattern / sunburst / ornament-band
  orientation: z.enum(['across', 'along']).optional()
    .describe('stripe-fade: across (default) = lines parallel to solidEdge that get thinner away from it (horizontal fade stripes when solidEdge is bottom); along = lines running away from solidEdge that taper to a point (speed lines).'),
  frequency: z.number().min(0.5).max(12).optional()
    .describe('wave-lines: number of wave crests across the panel (default 2.5).'),
  lineStyle: z.enum(['wave', 'contour', 'zigzag']).optional()
    .describe('wave-lines: wave = smooth parallel waves (op-art), contour = irregular nested topographic lines, zigzag = sharp parallel zigzags (default wave).'),
  motif: z.enum(ORNAMENT_MOTIFS).optional()
    .describe('ornament-band: repeating unit (default diamond-chain). stepped = aztec stepped pyramids, greek-key = meander, arrows = stacked chevrons, flames = flame tongues / claw flames, clover = four-leaf clovers, houndstooth = stepped checks, slashes = repeated diagonal bars.'),
  layout: z.enum(['side-bands', 'rows']).optional()
    .describe('ornament-band: side-bands (default) = a vertical border along each side seam; rows = horizontal ornament rows across the body from solidEdge over extent (all-over tribal print).'),
  yStart: z.number().min(0).max(1).optional()
    .describe('halftone: motifs only below this height (fraction of region height), e.g. 0.7 = a checkerboard / dot field that exists only on the lower part of the side seams. With seamCentered, the top of the vertical band.'),
  yEnd: z.number().min(0).max(1).optional()
    .describe('halftone: motifs only above this height (fraction of region height). With seamCentered, the bottom of the vertical band.'),
  seamCentered: z.boolean().optional()
    .describe('halftone on lower-garment leg pieces (pant templates with a side seam): centre the field on the outer side seam of each unfolded leg (wraps front + back) instead of growing from a panel edge. extent = half-width on each side of the seam (fraction of region width), yStart / yEnd = vertical band, columns = motif density across the region width, sizeJitter / minDotScale = dissolve and shrink away from the seam. Use for checkerboard patches / dot fields on the hip or down the side of shorts.'),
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
  /**
   * Outer side seam of a leg piece, region-normalized polyline sorted by y
   * (from the template profile). Only lower-garment templates define it.
   */
  seamLine?: Point[];
}

export interface RegionGeometryInput {
  id: string;
  geometry: string;
  matrix: { a: number; b: number; c: number; d: number; e: number; f: number };
  geometryBounds: { x: number; y: number; width: number; height: number } | null;
}

/** Overlays produced by the graphics library (a subset of the V2 overlay union). */
export type GraphicOverlay = Extract<PanelOverlayV2, { type: 'shape' | 'svg' }>;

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
  if (spec.curve) return buildCurvedSash(spec, shape);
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

/** Samples per edge of a curved band; 2 x 13 points stays under the 32-point limit after clipping. */
const CURVED_BAND_SAMPLES = 13;

/**
 * Curved sash: the centre line is a quadratic curve between the two anchors,
 * bowed by `curve` (fraction of region width). curve > 0 bulges toward the
 * hem (the arc sags), curve < 0 bulges toward the shoulders. The sign is
 * defined in image space, so a mirrored counterpart keeps the same sign.
 * Ends are extended along the curve tangents so the band runs edge to edge.
 */
function buildCurvedSash(spec: GraphicSpec, shape: RegionShape): GraphicPolygon[] {
  const a = toPx(shape, shape.anchors[spec.from || 'left-shoulder']);
  const b = toPx(shape, shape.anchors[spec.to || 'right-hem']);
  const chord = sub(b, a);
  const length = len(chord) || 1;
  let n = unit({ x: -chord.y, y: chord.x });
  if (n.y < 0 || (Math.abs(n.y) < 1e-6 && n.x < 0)) n = mul(n, -1);
  // The control point sits at twice the wanted mid-curve offset.
  const control = add(mul(add(a, b), 0.5), mul(n, 2 * (spec.curve ?? 0) * shape.width));
  const ext = Math.max(length * 0.35, shape.width * 0.35);
  const start = sub(a, mul(unit(sub(control, a)), ext));
  const end = add(b, mul(unit(sub(b, control)), ext));
  // Total parameter range: extension segment + quadratic + extension segment.
  const point = (u: number): V => {
    if (u < 0) return add(a, mul(sub(start, a), -u));
    if (u > 1) return add(b, mul(sub(end, b), u - 1));
    const v = 1 - u;
    return add(add(mul(a, v * v), mul(control, 2 * u * v)), mul(b, u * u));
  };
  const tangent = (u: number): V => {
    if (u < 0) return unit(sub(a, start));
    if (u > 1) return unit(sub(end, b));
    return unit(add(mul(sub(control, a), 2 * (1 - u)), mul(sub(b, control), 2 * u)));
  };
  const us: number[] = [-1];
  for (let i = 0; i < CURVED_BAND_SAMPLES - 2; i += 1) us.push(i / (CURVED_BAND_SAMPLES - 3));
  us.push(2);
  const half = ((spec.width ?? 0.16) * shape.width) / 2;
  const taper = spec.taper ?? 0;
  const halfAt = (u: number) => Math.max(0, half * (1 - taper * Math.max(0, Math.min(1, u))));
  const ribbon = (offset: (u: number) => number, halfWidth: (u: number) => number): Point[] => {
    const left: V[] = [];
    const right: V[] = [];
    for (const u of us) {
      const p = point(u);
      const t = tangent(u);
      const normal = { x: -t.y, y: t.x };
      const c = add(p, mul(normal, offset(u)));
      left.push(add(c, mul(normal, halfWidth(u))));
      right.push(sub(c, mul(normal, halfWidth(u))));
    }
    return [...left, ...right.reverse()].map((p) => fromPx(shape, p));
  };

  const polygons: GraphicPolygon[] = [{ points: ribbon(() => 0, halfAt), fill: spec.color, role: 'band' }];
  const lines = spec.accentLines ?? (spec.secondaryColor ? 1 : 0);
  if (lines > 0) {
    const thickness = Math.max(shape.width * 0.006, half * 0.12);
    const gap = Math.max(shape.width * 0.008, half * 0.3);
    for (const side of lines === 1 ? [1] : [1, -1]) {
      polygons.push({
        points: ribbon((u) => side * (halfAt(u) + gap + thickness / 2), () => thickness / 2),
        fill: spec.secondaryColor || spec.color,
        role: 'accent-line',
      });
    }
  }
  return polygons;
}

function buildPinstripes(spec: GraphicSpec, shape: RegionShape): GraphicPolygon[] {
  const count = Math.min(16, spec.count ?? 9);
  const xStart = spec.xStart ?? 0.04;
  const xEnd = spec.xEnd ?? 0.96;
  const half = ((spec.width ?? 0.012) * shape.width) / 2;
  const rad = (clampAngle(spec.angle) * Math.PI) / 180;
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

/** Side / seam panel edges drawn as a profile instead of a smooth line. */
const JAGGED_PANEL_EDGES: EdgeShape[] = ['wave', 'zigzag', 'spikes', 'torn'];

function isJaggedPanelEdge(spec: GraphicSpec): boolean {
  return Boolean(spec.edgeShape && JAGGED_PANEL_EDGES.includes(spec.edgeShape));
}

/**
 * Extra panel width along its height: t = 0 at the top of the panel, 1 at
 * the hem; d >= 0 is how far the edge reaches into the body (fraction of
 * region width). zigzag = sawtooth teeth, spikes = flame tongues with a sharp
 * tip near their top, wave = smooth bumps, torn = ragged brush strokes.
 */
function panelEdgeProfile(spec: GraphicSpec): Array<{ t: number; d: number }> {
  const a = spec.amplitude ?? (spec.edgeShape === 'spikes' ? 0.07 : spec.edgeShape === 'zigzag' ? 0.03 : 0.035);
  const edge = spec.edgeShape;
  const out: Array<{ t: number; d: number }> = [];
  if (edge === 'zigzag') {
    const count = Math.max(2, Math.min(16, spec.count ?? 9));
    for (let k = 0; k <= count * 2; k += 1) out.push({ t: k / (count * 2), d: k % 2 ? a : 0 });
  } else if (edge === 'spikes') {
    const count = Math.max(2, Math.min(12, spec.count ?? 7));
    const rand = seededRandom(hashString(`${spec.id}-spikes`));
    for (let k = 0; k < count; k += 1) {
      const t0 = k / count;
      const reach = a * (0.55 + 0.45 * rand());
      out.push({ t: t0, d: 0 }, { t: t0 + 0.18 / count, d: reach }, { t: t0 + 0.97 / count, d: reach * 0.08 });
    }
    out.push({ t: 1, d: 0 });
  } else if (edge === 'wave') {
    const count = Math.max(1, Math.min(10, spec.count ?? 4));
    const n = count * 10;
    for (let i = 0; i <= n; i += 1) out.push({ t: i / n, d: a * (0.5 - 0.5 * Math.cos(2 * Math.PI * count * (i / n))) });
  } else if (edge === 'torn') {
    const rand = seededRandom(hashString(`${spec.id}-torn`));
    const n = 48;
    let prev = 0;
    for (let i = 0; i <= n; i += 1) {
      const r = rand();
      const notch = rand() < 0.18 ? 0.5 + rand() * 0.6 : 0;
      out.push({ t: i / n, d: Math.max(0, a * (0.25 + 0.45 * r + 0.2 * prev + notch)) });
      prev = r;
    }
  }
  return out;
}

function edgeOffsetAt(profile: Array<{ t: number; d: number }>, t: number): number {
  if (!profile.length) return 0;
  if (t <= profile[0].t) return profile[0].d;
  for (let i = 1; i < profile.length; i += 1) {
    const a = profile[i - 1];
    const b = profile[i];
    if (t <= b.t) return b.t - a.t < 1e-9 ? b.d : a.d + ((b.d - a.d) * (t - a.t)) / (b.t - a.t);
  }
  return profile[profile.length - 1].d;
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
  const panelShape = spec.panelShape || 'straight';
  // flare = narrow at the armpit, curving wider toward the hem (default 2.2x).
  const effectiveTaper = spec.taper !== undefined ? taper : panelShape === 'flare' ? 1.2 : panelShape === 'crescent' ? -0.75 : taper;
  const wBottom = Math.max(0.01, wTop * (1 + effectiveTaper));
  const angled = spec.cut === 'angled';
  // Curved edges need more samples; keep each polygon within 32 points.
  const steps = panelShape === 'straight' ? 10 : 14;
  const ys: number[] = [];
  for (let i = 0; i <= steps; i += 1) ys.push(y0 + ((1.02 - y0) * i) / steps);
  // Bow / hourglass: the inner edge bends by `curve` (fraction of region width)
  // at mid height; positive bulges toward the centre, negative pinches in.
  const bend = spec.curve ?? (panelShape === 'bow' ? 0.06 : panelShape === 'crescent' ? 0.03 : panelShape === 'hourglass' ? -0.035 : 0);
  const widthAt = (y: number) => {
    const t = Math.max(0, Math.min(1, (y - y0) / (1.02 - y0)));
    // flare widens late (ease-in), crescent narrows early (ease-out).
    const along = panelShape === 'flare' ? t * t : panelShape === 'crescent' ? 1 - (1 - t) * (1 - t) : t;
    const w = wTop + (wBottom - wTop) * along + bend * Math.sin(Math.PI * t);
    return Math.max(0.006, Math.min(0.45, w));
  };
  // Angled cut: the inner edge starts lower, giving a sharp diagonal top.
  const innerStartY = angled ? Math.min(0.95, y0 + 0.12) : y0;
  // Above the armpit the outline curves inward (armhole). Measuring the panel
  // from that curve made the top bulge into a spike, so measure from the side
  // seam just below the armpit; the region clip trims anything above it.
  const seamAt = (y: number) => edgesAt(shape, Math.max(y, shape.armpitY + 0.005));
  // Optional piping along the inner edge (e.g. white panel with a red edge).
  const edgeLines = spec.accentLines ?? (spec.secondaryColor ? 1 : 0);
  const edgeThickness = spec.edgeWidth ?? 0.012;
  // Banded panel: stacked bars cycling through the colors (no blending, no piping by default).
  const bandColors = spec.bandCount
    ? (spec.colors && spec.colors.length >= 2 ? spec.colors : [spec.color, spec.secondaryColor || '#FFFFFF'])
    : undefined;
  const bandFill = (k: number) => bandColors![k % bandColors!.length];
  // Inner end of a bar drops by tan(angle) * panel width (region units, y is a fraction of height).
  const bandTilt = (y: number) => (spec.bandAngle ? Math.tan((spec.bandAngle * Math.PI) / 180) * widthAt(y) * (shape.width / shape.height) : 0);

  const innerEdge = (side: 'left' | 'right', extra: number): Point[] => {
    const sign = side === 'left' ? 1 : -1;
    const pts: Point[] = [];
    if (angled) {
      const e = seamAt(innerStartY);
      pts.push({ x: (side === 'left' ? e.left : e.right) + sign * (widthAt(innerStartY) + extra), y: innerStartY });
    }
    for (const y of ys) {
      if (y < innerStartY - 1e-9) continue;
      const e = seamAt(y);
      pts.push({ x: (side === 'left' ? e.left : e.right) + sign * (widthAt(y) + extra), y });
    }
    return pts;
  };

  const make = (side: 'left' | 'right'): GraphicPolygon[] => {
    if (isJaggedPanelEdge(spec)) return makeJagged(side);
    const outer: Point[] = [];
    const sign = side === 'left' ? 1 : -1;
    for (const y of ys) {
      const e = seamAt(y);
      outer.push({ x: (side === 'left' ? e.left : e.right) - sign * 0.05, y });
    }
    const panels: GraphicPolygon[] = [];
    if (bandColors) {
      const top = Math.min(y0, innerStartY);
      const n = spec.bandCount!;
      // One extra bar above and below so slanted bars still reach the armhole and the hem (the region clip trims them).
      const pitch = (1.02 - top) / n;
      for (let k = -1; k <= n; k += 1) {
        const ya = top + pitch * k;
        const yb = ya + pitch + 0.001;
        const at = (y: number) => {
          const e = seamAt(Math.max(top, Math.min(1.02, y)));
          const seam = side === 'left' ? e.left : e.right;
          const iy = Math.max(top, Math.min(1.02, y + bandTilt(y)));
          const ie = seamAt(Math.max(iy, innerStartY));
          return { o: { x: seam - sign * 0.05, y }, i: { x: (side === 'left' ? ie.left : ie.right) + sign * widthAt(Math.max(iy, innerStartY)), y: y + bandTilt(y) } };
        };
        const a = at(ya);
        const b = at(yb);
        panels.push({ points: [a.o, b.o, b.i, a.i], fill: bandFill(k + 1), role: `${side}-panel-band` });
      }
    } else if (spec.colors && spec.colors.length >= 2) {
      // Multi-color panel: stacked slices blending the colors top -> hem.
      const slices = 18;
      const top = Math.min(y0, innerStartY);
      for (let k = 0; k < slices; k += 1) {
        const ya = top + ((1.02 - top) * k) / slices;
        const yb = top + ((1.02 - top) * (k + 1)) / slices + 0.002;
        const at = (y: number) => {
          const e = seamAt(y);
          const seam = side === 'left' ? e.left : e.right;
          const iy = Math.max(y, innerStartY);
          const ie = seamAt(iy);
          return { o: { x: seam - sign * 0.05, y }, i: { x: (side === 'left' ? ie.left : ie.right) + sign * widthAt(iy), y: iy } };
        };
        const a = at(ya);
        const b = at(yb);
        panels.push({ points: [a.o, b.o, b.i, a.i], fill: blendStops(spec.colors, (k + 0.5) / slices), role: `${side}-panel` });
      }
    } else {
      panels.push({
        points: [...outer, ...innerEdge(side, 0).reverse()],
        fill: spec.color,
        role: `${side}-panel`,
      });
    }
    if (edgeLines < 1) return panels;
    const a = innerEdge(side, 0);
    const b = innerEdge(side, edgeThickness).reverse();
    const lines: GraphicPolygon[] = [{ points: [...a, ...b], fill: spec.secondaryColor || spec.color, role: `${side}-panel-edge` }];
    if (edgeLines >= 2) {
      // A second parallel piping line inside the body, following the same curve.
      const gap = edgeThickness * 1.6;
      const c = innerEdge(side, edgeThickness + gap);
      const d = innerEdge(side, edgeThickness * 2 + gap).reverse();
      lines.push({ points: [...c, ...d], fill: spec.secondaryColor || spec.color, role: `${side}-panel-edge-2` });
    }
    return [...panels, ...lines];
  };

  // Wave / sawtooth / flame / brush inner edge: the panel is cut into
  // horizontal slices (each polygon stays under the 32-point limit).
  const profile = isJaggedPanelEdge(spec) ? panelEdgeProfile(spec) : [];
  const span = 1.02 - innerStartY;
  const makeJagged = (side: 'left' | 'right'): GraphicPolygon[] => {
    const sign = side === 'left' ? 1 : -1;
    const seamX = (y: number) => (side === 'left' ? seamAt(y).left : seamAt(y).right);
    const innerX = (y: number, extra: number) => {
      const iy = Math.max(y, innerStartY);
      return seamX(iy) + sign * (widthAt(iy) + edgeOffsetAt(profile, (iy - innerStartY) / span) + extra);
    };
    const top = Math.min(y0, innerStartY);
    const multi = Boolean(spec.colors && spec.colors.length >= 2);
    const slices = bandColors ? spec.bandCount! : multi ? 18 : 8;
    const breaks = [...profile.map((p) => innerStartY + p.t * span), ...ys];
    const innerLine = (ya: number, yb: number, extra: number): Point[] =>
      [ya, ...breaks.filter((y) => y > ya + 1e-6 && y < yb - 1e-6).sort((a, b) => a - b), yb].map((y) => ({ x: innerX(y, extra), y }));
    const out: GraphicPolygon[] = [];
    for (let k = 0; k < slices; k += 1) {
      const ya = top + ((1.02 - top) * k) / slices;
      const yb = top + ((1.02 - top) * (k + 1)) / slices + 0.002;
      out.push({
        points: [{ x: seamX(ya) - sign * 0.05, y: ya }, { x: seamX(yb) - sign * 0.05, y: yb }, ...innerLine(ya, yb, 0).reverse()],
        fill: bandColors ? bandFill(k) : multi ? blendStops(spec.colors!, (k + 0.5) / slices) : spec.color,
        role: `${side}-panel`,
      });
    }
    for (let n = 0; n < Math.min(2, edgeLines); n += 1) {
      const offset = n * edgeThickness * 2.6;
      for (let k = 0; k < slices; k += 1) {
        const ya = top + ((1.02 - top) * k) / slices;
        const yb = top + ((1.02 - top) * (k + 1)) / slices + 0.002;
        out.push({
          points: [...innerLine(ya, yb, offset), ...innerLine(ya, yb, offset + edgeThickness).reverse()],
          fill: spec.secondaryColor || spec.color,
          role: `${side}-panel-edge${n ? '-2' : ''}`,
        });
      }
    }
    return out;
  };

  const sides = spec.sides || 'both';
  const polygons: GraphicPolygon[] = [];
  const ornaments = (side: 'left' | 'right'): GraphicPolygon[] => {
    if (!spec.ornament || spec.ornament === 'none') return [];
    const sign = side === 'left' ? 1 : -1;
    const color = spec.ornamentColor || spec.secondaryColor || '#FFFFFF';
    const top = Math.max(y0, innerStartY) + 0.03;
    const bottom = 0.97;
    const midW = widthAt((top + bottom) / 2);
    const diameter = Math.min(midW * shape.width * (spec.ornamentSize ?? 0.6), (bottom - top) * shape.height / 2);
    const spanPx = (bottom - top) * shape.height;
    const count = spec.ornamentCount ?? Math.max(1, Math.min(16, Math.floor(spanPx / (diameter * 1.5))));
    const out: GraphicPolygon[] = [];
    for (let i = 0; i < count; i += 1) {
      const y = count === 1 ? (top + bottom) / 2 : top + ((bottom - top) * (i + 0.5)) / count;
      const e = seamAt(y);
      const cx = ((side === 'left' ? e.left : e.right) + sign * widthAt(y) / 2) * shape.width;
      const cy = y * shape.height;
      out.push(...ornamentPolygons(spec.ornament, cx, cy, diameter, color, spec.color, sign).map((p) => ({ ...p, points: p.points.map((q) => fromPx(shape, q)) })));
    }
    return out;
  };
  if (sides === 'both' || sides === 'left') polygons.push(...make('left'), ...ornaments('left'));
  if (sides === 'both' || sides === 'right') polygons.push(...make('right'), ...ornaments('right'));
  return polygons;
}

/**
 * Diagonal flank sweep ("斜跨侧带"): a bold diagonal band leaving the side
 * seam at `startAt` (default chest) and sweeping inward down to the hem.
 * `reach` = distance of the band centre from the seam at the hem (fraction of
 * region width; default just past the body centre). `curve` bows the band
 * (>0 toward the body centre, <0 toward the seam). With secondaryColor an
 * outer flank wedge between the seam and the band's outer edge is filled
 * (e.g. white) and `count` fine fan lines radiate across that wedge from a
 * focus near the lower side corner. Unlike side-panel (which hugs the seam
 * vertically), the whole band leaves the seam diagonally.
 */
function buildFlankSweep(spec: GraphicSpec, shape: RegionShape): GraphicPolygon[] {
  const sides = spec.sides || 'both';
  const startAt = spec.startAt || 'chest';
  const rawY0 = startAt === 'waist'
    ? shape.anchors['left-waist'].y
    : startAt === 'chest'
      ? shape.anchors['left-chest'].y
      : shape.armpitY;
  const y0 = Math.max(shape.armpitY, Math.min(0.88, rawY0));
  const hem = 1.02;
  const width = Math.max(0.01, Math.min(0.4, spec.width ?? 0.09));
  const taper = spec.taper ?? 0;
  const reach = Math.max(0.08, Math.min(0.95, spec.reach ?? 0.52));
  const curve = spec.curve ?? 0;
  // On an unfolded leg piece (basketball-pant) the outline's own left/right
  // edges are the crotch/inseam curves, not the side seam: the real outer
  // side seam runs INSIDE the piece (see template seamLines). When the
  // template defines one, anchor the sweep to it instead of the outline so
  // the wedge sits on the actual seam; both "sides" then read off the same
  // seam line and the inward direction (left/right) picks which half of the
  // leg (front or back) the wedge sweeps across.
  const hasOuterSeam = !!(shape.seamLine && shape.seamLine.length >= 2);
  const seamAt = (y: number) => {
    const yy = Math.max(y, shape.armpitY + 0.005);
    if (hasOuterSeam) {
      const sx = seamXAt(shape, yy);
      return { left: sx, right: sx };
    }
    return edgesAt(shape, yy);
  };
  const hemSeamY = shape.hemY - 0.001;
  const steps = 12;
  // 'pointed' opens the band from a sharp tip at the seam instead of either
  // cut; it takes over the top-edge shaping so the slanted-cut drop is unused.
  const pointed = spec.cut === 'pointed';
  const pointFrac = 0.1;
  const cutDrop = (spec.cut === 'straight' || pointed) ? 0 : Math.min(0.1, (hem - y0) * 0.12);

  const make = (side: 'left' | 'right'): GraphicPolygon[] => {
    const inward = side === 'left' ? 1 : -1;
    const seamX = (y: number) => (side === 'left' ? seamAt(y).left : seamAt(y).right);
    const widthAt = (t: number) => {
      const base = Math.max(0.012, Math.min(0.5, width * (1 + taper * Math.max(0, Math.min(1, t)))));
      if (!pointed) return base;
      // Ramp from a point (0 width) up to the full band width over the
      // first pointFrac of the sweep, instead of starting at full width.
      return base * Math.max(0, Math.min(1, t / pointFrac));
    };
    const startOffset = widthAt(0) / 2;
    const centerOffset = (t: number) => startOffset + (reach - startOffset) * t + curve * Math.sin(Math.PI * t);
    const yAt = (t: number) => y0 + (hem - y0) * t;
    const pointAt = (t: number, offset: number): Point => {
      const y = yAt(t);
      return { x: seamX(Math.min(y, hemSeamY)) + inward * offset, y };
    };
    const outerOffset = (t: number) => Math.max(0, centerOffset(t) - widthAt(t) / 2);
    const innerOffset = (t: number) => Math.max(0.005, centerOffset(t) + widthAt(t) / 2);
    // Inner-edge point at parameter t, starting lower than the seam point when
    // the band has an angled (slanted) top cut.
    const innerAt = (t: number): Point => {
      const y = yAt(t) + cutDrop * (1 - t);
      const tt = Math.max(0, Math.min(1, (y - y0) / (hem - y0)));
      return { x: seamX(Math.min(y, hemSeamY)) + inward * innerOffset(tt), y };
    };
    const outerAt = (t: number): Point => pointAt(t, outerOffset(t));

    // Outer wedge bounded by the side seam, the hem and the band's outer edge.
    const wedgeOuter: Point[] = [];
    for (let i = steps; i >= 0; i -= 1) wedgeOuter.push(outerAt(i / steps));
    const wedge: Point[] = [
      { x: seamX(y0), y: y0 },
      { x: seamX(hemSeamY), y: hem },
      ...wedgeOuter,
    ];

    const polygons: GraphicPolygon[] = [];
    const wedgeFill = spec.secondaryColor && spec.secondaryColor !== spec.color ? spec.secondaryColor : undefined;
    if (wedgeFill) polygons.push({ points: wedge, fill: wedgeFill, role: `${side}-sweep-wedge` });

    // Fine fan lines radiating across the wedge from a focus near the lower
    // side corner: their outer ends slide evenly along the band's outer edge.
    const fanCount = Math.max(0, Math.min(40, Math.round(spec.count ?? 12)));
    if (wedgeFill && fanCount > 0 && wedge.length >= 4) {
      const yFocus = y0 + (hem - y0) * 0.9;
      const focus = { x: seamX(Math.min(yFocus, hemSeamY)), y: yFocus };
      const slot = 1 / fanCount;
      const half = slot * 0.075;
      for (let i = 0; i < fanCount; i += 1) {
        const tc = slot * (i + 0.5);
        const p1 = outerAt(Math.max(0, tc - half));
        const p2 = outerAt(Math.min(1, tc + half));
        polygons.push({
          points: [focus, p1, p2],
          fill: spec.color,
          role: `${side}-sweep-ray`,
          opacity: 0.36,
        });
      }
    }

    // Diagonal band: full width at the seam top (outer edge on the seam),
    // sliding inward to `reach` at the hem.
    const inner: Point[] = [];
    const outer: Point[] = [];
    for (let i = 0; i <= steps; i += 1) {
      const t = i / steps;
      inner.push(innerAt(t));
      outer.push(outerAt(t));
    }
    polygons.push({ points: [...inner, ...outer.reverse()], fill: spec.color, role: `${side}-sweep-band` });

    // Optional thin piping along the band's inner edge.
    const accent = spec.accentLines ?? 0;
    if (accent > 0) {
      const thickness = spec.edgeWidth ?? 0.008;
      for (let n = 0; n < Math.min(2, accent); n += 1) {
        const lineA: Point[] = [];
        const lineB: Point[] = [];
        for (let i = 0; i <= steps; i += 1) {
          const t = i / steps;
          const base = innerAt(t);
          const off = thickness * (1 + n * 2.2);
          lineA.push({ x: base.x + inward * off, y: base.y });
          lineB.push({ x: base.x + inward * (off + thickness), y: base.y });
        }
        polygons.push({
          points: [...lineA, ...lineB.reverse()],
          fill: spec.secondaryColor || spec.color,
          role: `${side}-sweep-trim`,
        });
      }
    }
    return polygons;
  };

  const polygons: GraphicPolygon[] = [];
  if (sides === 'both' || sides === 'left') polygons.push(...make('left'));
  if (sides === 'both' || sides === 'right') polygons.push(...make('right'));
  return polygons;
}

/**
 * Layered shard side panel: a stack of nested, sharp-edged lightning / crystal
 * shards running down each side seam. width = deepest reach into the body
 * (fraction of region width), colors = layer colors from the outer silhouette
 * inward (2-6 nested panels; fallback color + secondaryColor), count = major
 * shard teeth per side (2-6), amplitude = how far the teeth pull back toward
 * the seam between sharp tips (fraction of region width), taper > 0 widens
 * toward the hem, cut angled = sharp diagonal top, seed changes the
 * deterministic tooth layout.
 */
function buildSideShards(spec: GraphicSpec, shape: RegionShape): GraphicPolygon[] {
  const sides = spec.sides || 'both';
  const startAt = spec.startAt || 'armpit';
  const y0 = startAt === 'waist'
    ? shape.anchors['left-waist'].y
    : startAt === 'chest'
      ? shape.anchors['left-chest'].y
      : shape.armpitY - 0.015;
  const width = Math.max(0.03, Math.min(0.42, spec.width ?? 0.14));
  const count = Math.max(2, Math.min(6, Math.round(spec.count ?? 4)));
  const amplitude = Math.max(0.01, Math.min(width * 0.95, spec.amplitude ?? Math.max(0.035, width * 0.55)));
  const angled = spec.cut === 'angled';
  const innerStartY = angled ? Math.min(0.94, y0 + 0.12) : y0;
  const top = innerStartY;
  const bottom = 1.02;
  const span = bottom - top;
  const rand = seededRandom(spec.seed ?? hashString(spec.id));
  const valleyBase = Math.max(0.008, width - amplitude);
  const taper = Math.max(-0.6, Math.min(0.6, spec.taper ?? 0));
  const depthScale = (y: number) => {
    const t = Math.max(0, Math.min(1, (y - y0) / Math.max(0.01, bottom - y0)));
    return Math.max(0.2, 1 + taper * t);
  };
  // Inner edge profile from top to bottom: each pitch carries a long sharp
  // spike near its top, a notch and a shorter secondary shard.
  const profile: Array<{ y: number; d: number }> = [];
  let valley = valleyBase * (0.85 + rand() * 0.3);
  profile.push({ y: top, d: valley });
  for (let k = 0; k < count; k += 1) {
    const yStart = top + (span * k) / count;
    const pitch = span / count;
    const mainReach = Math.max(valley + amplitude * 0.55, width * (0.86 + rand() * 0.14));
    profile.push({ y: yStart + pitch * (0.09 + rand() * 0.08), d: mainReach });
    const notchD = valley + (mainReach - valley) * (0.32 + rand() * 0.16);
    profile.push({ y: yStart + pitch * (0.31 + rand() * 0.08), d: notchD });
    const secondD = Math.min(mainReach, notchD + (mainReach - notchD) * (0.45 + rand() * 0.25));
    profile.push({ y: yStart + pitch * (0.43 + rand() * 0.09), d: secondD });
    const endValley = valleyBase * (0.8 + rand() * 0.45);
    profile.push({ y: yStart + pitch * 0.985, d: endValley });
    valley = valleyBase * (0.82 + rand() * 0.36);
  }
  profile.push({ y: bottom, d: valley });

  const layers = spec.colors?.length && spec.colors.length >= 2
    ? spec.colors.slice(0, 6)
    : spec.secondaryColor && spec.secondaryColor !== spec.color
      ? [spec.color, spec.secondaryColor]
      : [spec.color];
  // Same outer-side-seam awareness as flank-sweep: on an unfolded leg piece
  // the outline edges are the crotch/inseam curves, not the side seam.
  const hasOuterSeam = !!(shape.seamLine && shape.seamLine.length >= 2);
  const seamAt = (y: number) => {
    const yy = Math.max(y, shape.armpitY + 0.005);
    if (hasOuterSeam) {
      const sx = seamXAt(shape, yy);
      return { left: sx, right: sx };
    }
    return edgesAt(shape, yy);
  };
  const seamYs: number[] = [];
  for (let i = 0; i <= 4; i += 1) seamYs.push(y0 + ((bottom - y0) * i) / 4);
  const polygons: GraphicPolygon[] = [];
  const make = (side: 'left' | 'right'): GraphicPolygon[] => {
    const sign = side === 'left' ? 1 : -1;
    const seamX = (y: number) => {
      const e = seamAt(y);
      return side === 'left' ? e.left : e.right;
    };
    const outer = seamYs.map((y) => ({ x: seamX(y) - sign * 0.05, y }));
    const out: GraphicPolygon[] = [];
    for (let k = 0; k < layers.length; k += 1) {
      const scale = layers.length === 1 ? 1 : 1 - (k / (layers.length - 1)) * 0.76;
      const inner = [...profile].reverse().map((p) => ({
        x: seamX(Math.max(p.y, innerStartY)) + sign * p.d * depthScale(p.y) * scale,
        y: p.y,
      }));
      out.push({ points: [...outer, ...inner], fill: layers[k], role: `${side}-shard-layer-${k + 1}` });
    }
    return out;
  };
  if (sides === 'both' || sides === 'left') polygons.push(...make('left'));
  if (sides === 'both' || sides === 'right') polygons.push(...make('right'));
  return polygons;
}

function circlePoints(cx: number, cy: number, r: number, n = 20): V[] {
  const pts: V[] = [];
  for (let k = 0; k < n; k += 1) {
    const a = (Math.PI * 2 * k) / n;
    pts.push({ x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r });
  }
  return pts;
}

/** One ornament in root-space pixels (points still in px). */
function ornamentPolygons(kind: NonNullable<GraphicSpec['ornament']>, cx: number, cy: number, d: number, color: string, panelColor: string, sign = 1): Array<{ points: V[]; fill: string; role: string }> {
  const r = d / 2;
  switch (kind) {
    case 'medallion':
      return [
        { points: circlePoints(cx, cy, r), fill: color, role: 'ornament' },
        { points: circlePoints(cx, cy, r * 0.68), fill: panelColor, role: 'ornament-inner' },
        { points: circlePoints(cx, cy, r * 0.32, 12), fill: color, role: 'ornament-centre' },
      ];
    case 'star':
      return [{ points: symbolPoints('star', cx, cy, d, d, 0), fill: color, role: 'ornament' }];
    case 'diamond':
      return [{ points: [{ x: cx, y: cy - r * 1.3 }, { x: cx + r, y: cy }, { x: cx, y: cy + r * 1.3 }, { x: cx - r, y: cy }], fill: color, role: 'ornament' }];
    case 'bar':
      return [{ points: [{ x: cx - r * 1.1, y: cy - r * 0.28 }, { x: cx + r * 1.1, y: cy - r * 0.28 }, { x: cx + r * 1.1, y: cy + r * 0.28 }, { x: cx - r * 1.1, y: cy + r * 0.28 }], fill: color, role: 'ornament' }];
    case 'chevron':
      return [{ points: symbolPoints('chevron', cx, cy, d * 1.1, d * 0.6, 0), fill: color, role: 'ornament' }];
    case 'slash':
      // Diagonal hatching bar; the right-hand panel leans the other way.
      return [{ points: symbolPoints('slash', cx, cy, d * 1.5, d * 0.32, 40 * sign), fill: color, role: 'ornament' }];
    default:
      return [{ points: circlePoints(cx, cy, r), fill: color, role: 'ornament' }];
  }
}

/** Color at t (0..1) along evenly spaced hex stops. */
export function blendStops(stops: string[], t: number): string {
  const parse = (hex: string) => {
    const h = hex.replace('#', '');
    const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
    return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16));
  };
  if (stops.length === 1) return stops[0];
  const pos = Math.max(0, Math.min(1, t)) * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(pos));
  const f = pos - i;
  const a = parse(stops[i]);
  const b = parse(stops[i + 1]);
  return '#' + a.map((v, k) => Math.round(v + (b[k] - v) * f).toString(16).padStart(2, '0')).join('').toUpperCase();
}

/** Small deterministic PRNG (mulberry32) so a mosaic is reproducible. */
function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashString(value: string): number {
  let h = 2166136261;
  for (let i = 0; i < value.length; i += 1) h = Math.imul(h ^ value.charCodeAt(i), 16777619);
  return h >>> 0;
}

export const MAX_MOSAIC_TILES = 900;

/**
 * All-over field of geometric tiles (argyle diamonds, triangles, hexagons,
 * shards) that may overlap, vary in size, use 2-5 tone-on-tone colors and
 * translucent layering, and optionally fade away from solidEdge. Generic:
 * every look is a parameter, no reference image is special-cased.
 */
function buildGeometricMosaic(spec: GraphicSpec, shape: RegionShape): GraphicPolygon[] {
  const tile = spec.tileShape || 'diamond';
  const columns = spec.columns ?? 7;
  const aspect = spec.tileAspect ?? (tile === 'diamond' ? 1.6 : 1);
  const overlap = spec.overlap ?? 0.25;
  const jitter = spec.sizeJitter ?? 0.25;
  const minOpacity = spec.minOpacity ?? 0.35;
  const palette = spec.colors?.length ? spec.colors : [spec.color];
  const rand = seededRandom(spec.seed ?? hashString(spec.id));
  const W = shape.width;
  const H = shape.height;
  const colStep = W / columns;
  const tileH = colStep * aspect;
  const hexR = colStep / Math.sqrt(3);
  const rowStep = tile === 'hexagon' ? hexR * 1.5 * aspect : tile === 'triangle' ? tileH : tileH / 2;
  const rows = spec.rows ?? Math.max(2, Math.min(48, Math.ceil(H / rowStep) + 1));
  if (rows * (columns + 2) > MAX_MOSAIC_TILES) {
    throw new Error(`geometric-mosaic needs ${rows * (columns + 2)} tiles (max ${MAX_MOSAIC_TILES}); use fewer columns or a taller tileAspect.`);
  }
  const extent = spec.extent ?? 1;
  const fade = (x: number, y: number) => {
    if (!spec.solidEdge) return 1;
    const d = spec.solidEdge === 'top' ? y / H : spec.solidEdge === 'bottom' ? 1 - y / H : spec.solidEdge === 'left' ? x / W : 1 - x / W;
    return Math.max(0, 1 - d / extent);
  };
  const polygons: GraphicPolygon[] = [];
  for (let r = 0; r < rows; r += 1) {
    const cy = r * rowStep;
    const stagger = (tile === 'diamond' || tile === 'hexagon') && r % 2 ? colStep / 2 : 0;
    for (let c = -1; c <= columns; c += 1) {
      const cx = (c + 0.5) * colStep + stagger;
      const s = (1 + overlap) * (1 - jitter / 2 + rand() * jitter);
      const w = colStep * s;
      const h = tileH * s;
      let points: V[];
      if (tile === 'triangle') {
        const up = (c + r) % 2 === 0;
        points = up
          ? [{ x: cx, y: cy - h / 2 }, { x: cx + w, y: cy + h / 2 }, { x: cx - w, y: cy + h / 2 }]
          : [{ x: cx - w, y: cy - h / 2 }, { x: cx + w, y: cy - h / 2 }, { x: cx, y: cy + h / 2 }];
      } else if (tile === 'hexagon') {
        points = [];
        for (let k = 0; k < 6; k += 1) {
          const a = Math.PI / 6 + (Math.PI * k) / 3;
          points.push({ x: cx + Math.cos(a) * hexR * s, y: cy + Math.sin(a) * hexR * s * aspect });
        }
      } else if (tile === 'shard') {
        const n = 3 + Math.floor(rand() * 2);
        const start = rand() * Math.PI * 2;
        points = [];
        for (let k = 0; k < n; k += 1) {
          const a = start + (Math.PI * 2 * k) / n + (rand() - 0.5) * 0.9;
          const radius = (0.45 + rand() * 0.55) * Math.max(w, h) * 0.6;
          points.push({ x: cx + Math.cos(a) * radius, y: cy + Math.sin(a) * radius * aspect });
        }
      } else {
        points = [{ x: cx, y: cy - h / 2 }, { x: cx + w / 2, y: cy }, { x: cx, y: cy + h / 2 }, { x: cx - w / 2, y: cy }];
      }
      const opacity = (minOpacity + (1 - minOpacity) * rand()) * fade(cx, cy);
      polygons.push({
        points: points.map((p) => fromPx(shape, p)),
        fill: palette[Math.floor(rand() * palette.length) % palette.length],
        role: 'tile',
        opacity,
      });
    }
  }
  return polygons;
}

function buildHemBands(spec: GraphicSpec, shape: RegionShape): GraphicPolygon[] {
  const palette = spec.colors?.length ? spec.colors : [spec.color];
  const count = Math.min(3, spec.count ?? palette.length);
  // Models sometimes pass the band thickness as `width`.
  const height = spec.height ?? (spec.width !== undefined && spec.width <= 0.3 ? spec.width : 0.05);
  const gap = spec.gap ?? 0.025;
  // Default: sit flush on the hem. A floating band leaves a strip of base color below it.
  // A gap of a few percent reads as a misplacement, so small offsets snap flush.
  const offset = spec.offset ?? 0;
  const flush = offset < 0.04;
  const rad = (clampAngle(spec.angle) * Math.PI) / 180;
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
    polygons.push({ points: band(a, b, half, half).map((p) => fromPx(shape, p)), fill: palette[i % palette.length], role: 'band' });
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
  if (edge === 'wave' || edge === 'zigzag' || edge === 'torn' || edge === 'spikes') {
    // Same geometry as a top color-split whose dividing line sits at depth.
    const split = buildColorSplit({
      ...spec,
      primitive: 'color-split',
      solidEdge: 'top',
      y: depth,
      angle: 0,
      colors: undefined,
      edgeWidth: spec.edgeWidth ?? 0.012,
      accentLines: Math.min(1, spec.accentLines ?? (spec.secondaryColor ? 1 : 0)),
    }, shape);
    return split.map((p) => ({ ...p, role: p.role === 'split-stripe' ? 'yoke-trim' : 'yoke' }));
  }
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

/** Polygon points of one halftone motif centred at `centre` with half-size `half` (px). */
function halftoneMotifPoints(dotShape: GraphicSpec['dotShape'], centre: V, half: number): V[] {
  if (dotShape === 'star' || dotShape === 'triangle') {
    return dotShape === 'star'
      ? symbolPoints('star', centre.x, centre.y, half * 2.2, half * 2.2, 0)
      : [{ x: centre.x, y: centre.y - half }, { x: centre.x + half, y: centre.y + half * 0.8 }, { x: centre.x - half, y: centre.y + half * 0.8 }];
  }
  if (dotShape === 'cross') {
    const a = half;
    const b = half * 0.34;
    return [
      { x: centre.x - b, y: centre.y - a }, { x: centre.x + b, y: centre.y - a }, { x: centre.x + b, y: centre.y - b },
      { x: centre.x + a, y: centre.y - b }, { x: centre.x + a, y: centre.y + b }, { x: centre.x + b, y: centre.y + b },
      { x: centre.x + b, y: centre.y + a }, { x: centre.x - b, y: centre.y + a }, { x: centre.x - b, y: centre.y + b },
      { x: centre.x - a, y: centre.y + b }, { x: centre.x - a, y: centre.y - b }, { x: centre.x - b, y: centre.y - b },
    ];
  }
  if (dotShape === 'diamond') {
    return [
      { x: centre.x, y: centre.y - half },
      { x: centre.x + half, y: centre.y },
      { x: centre.x, y: centre.y + half },
      { x: centre.x - half, y: centre.y },
    ];
  }
  if (dotShape === 'square' || dotShape === 'checker') {
    const s = half * 0.8;
    return [
      { x: centre.x - s, y: centre.y - s },
      { x: centre.x + s, y: centre.y - s },
      { x: centre.x + s, y: centre.y + s },
      { x: centre.x - s, y: centre.y + s },
    ];
  }
  if (dotShape === 'hexagon') {
    // Pointy-top hexagon: staggered rows then read as a honeycomb.
    const points: V[] = [];
    for (let k = 0; k < 6; k += 1) {
      const a = -Math.PI / 2 + (Math.PI * k) / 3;
      points.push({ x: centre.x + Math.cos(a) * half, y: centre.y + Math.sin(a) * half });
    }
    return points;
  }
  const points: V[] = [];
  for (let k = 0; k < 8; k += 1) {
    const a = (Math.PI * 2 * k) / 8 + Math.PI / 8;
    points.push({ x: centre.x + Math.cos(a) * half, y: centre.y + Math.sin(a) * half });
  }
  return points;
}

/**
 * Size / dropout of one halftone motif at dissolve amount t (0 = strongest,
 * 1 = far edge). Returns 0 when the motif vanishes, else a scale for its size.
 * Checkerboards stay a full touching grid in the core (t < 0.35) and then
 * break up progressively: squares shrink and drop out with rising chance,
 * with a few tiny residual pixels left in the outer fade zone.
 */
function dissolveScale(checker: boolean, jitter: number, t: number, rand: () => number): number {
  if (jitter <= 0) return 1;
  if (checker) {
    const fade = Math.max(0, Math.min(1, (t - 0.35) / 0.65));
    if (fade <= 0) return 1;
    const dropChance = Math.min(0.88, jitter * 2.6 * fade * fade);
    if (rand() < dropChance) {
      // Most dropped cells vanish; a share leaves a tiny pixel block behind so
      // the outer edge reads as a pixelated fade rather than a clean cut.
      if (rand() < 0.3) return 0.34 + rand() * 0.22;
      return 0;
    }
    // Survivors shrink toward the far edge, breaking the grid into small pixels.
    return 1 - Math.min(0.5, jitter * 1.5) * Math.pow(fade, 1.5);
  }
  const roll = rand();
  const size = rand();
  if (roll < jitter * (0.25 + 1.5 * t)) return 0;
  return 1 - jitter * 0.6 * size;
}

/**
 * Halftone field centred on the outer side seam of an unfolded leg piece
 * (shorts / pants). Squares are strongest at the seam and shrink / dissolve
 * toward both sides of it; yStart / yEnd confine it to a vertical band.
 */
function buildSeamCenteredHalftone(spec: GraphicSpec, shape: RegionShape): GraphicPolygon[] {
  if (!shape.seamLine || shape.seamLine.length < 2) {
    throw new Error(`halftone seamCentered needs a template outer side seam; ${shape.id} has none.`);
  }
  const dotShape = spec.dotShape || 'circle';
  const checker = dotShape === 'checker';
  const columns = spec.columns ?? 9;
  const colStep = shape.width / columns;
  const halfWidth = (spec.extent ?? 0.2) * shape.width;
  // Number of cells on EACH side of the seam; at least one so a narrow field still draws.
  const nCols = Math.max(1, Math.round(halfWidth / colStep));
  const y0 = (spec.yStart ?? 0) * shape.height;
  const y1 = (spec.yEnd ?? 1) * shape.height;
  const band = y1 - y0;
  if (band <= 0) return [];
  const latticeStep = dotShape === 'diamond' ? colStep / 2 : checker ? colStep * 0.98 : colStep;
  const rows = spec.rows ?? Math.max(2, Math.min(48, Math.round(band / latticeStep)));
  if (columns * rows > MAX_HALFTONE_DOTS) {
    throw new Error(`halftone columns x rows = ${columns * rows} exceeds ${MAX_HALFTONE_DOTS}; reduce columns or rows.`);
  }
  const rowStep = band / rows;
  const maxDiameter = spec.dotSize
    ? spec.dotSize * shape.width
    : dotShape === 'diamond'
      ? Math.min(colStep, rowStep * 2) * 0.72
      : checker ? Math.min(rowStep, colStep) * 1.25 : Math.min(rowStep, colStep) * 0.9;
  const minScale = spec.minDotScale ?? 0.2;
  const jitter = spec.sizeJitter ?? 0;
  const rand = seededRandom(spec.seed ?? hashString(`${spec.id}-dots`));
  const palette = spec.colors?.length ? spec.colors : [spec.color];
  // Hip patches sit against the waistband (strongest at the TOP of the band,
  // fading down); hem-side patches are strongest at the BOTTOM. A band in the
  // middle of the leg fades toward both ends.
  const yStartFrac = spec.yStart ?? 0;
  const yEndFrac = spec.yEnd ?? 1;
  const strongAtTop = yStartFrac <= 0.12 && yEndFrac < 0.85;
  const strongAtBottom = yEndFrac >= 0.85 && yStartFrac > 0.12;
  const polygons: GraphicPolygon[] = [];
  for (let r = 0; r < rows; r += 1) {
    const cy = y0 + rowStep * (r + 0.5);
    const seamPx = seamXAt(shape, Math.max(0, Math.min(1, cy / shape.height))) * shape.width;
    // Vertical dissolve gradient: 0 = strongest end, 1 = dissolved end.
    // Checker hip patches fade directionally (down from the waistband or up
    // from the hem); other motifs fade softly toward both ends of the band.
    const edgeT = checker
      ? strongAtTop
        ? Math.max(0, Math.min(1, (cy - y0) / (0.9 * band)))
        : strongAtBottom
          ? Math.max(0, Math.min(1, (y1 - cy) / (0.9 * band)))
          : Math.max(0, Math.min(1, 1 - Math.min(cy - y0, y1 - cy) / (0.45 * band)))
      : Math.max(0, Math.min(1, 1 - Math.min(cy - y0, y1 - cy) / (0.45 * band)));
    for (let c = -nCols; c < nCols; c += 1) {
      // Classic checkerboard: alternate cells, so filled squares touch corner to corner.
      if (checker && (((r + c) % 2) + 2) % 2 !== 0) continue;
      const local = (c + 0.5) * colStep;
      const dist = Math.abs(local) / halfWidth;
      const t = Math.min(1, Math.max(0, dist, edgeT));
      const diameter = maxDiameter * (1 - (1 - minScale) * t);
      if (diameter < shape.width * 0.003) continue;
      const scale = dissolveScale(checker, jitter, t, rand);
      if (scale <= 0) continue;
      const centre = { x: seamPx + local, y: cy };
      const half = (diameter * scale) / 2;
      const points = halftoneMotifPoints(dotShape, centre, half);
      const fill = palette[((r + c) % palette.length + palette.length) % palette.length];
      polygons.push({ points: points.map((p) => fromPx(shape, p)), fill, role: 'dot' });
    }
  }
  return polygons;
}

function buildHalftone(spec: GraphicSpec, shape: RegionShape): GraphicPolygon[] {
  if (spec.seamCentered) return buildSeamCenteredHalftone(spec, shape);
  // Dots strongest along BOTH side seams, fading toward the centre.
  if (spec.sides === 'both' && (spec.solidEdge === 'left' || spec.solidEdge === 'right')) {
    const half = { ...spec, sides: undefined };
    const range = spec.xStart !== undefined || spec.xEnd !== undefined;
    const leftRange = range ? { xStart: spec.xStart, xEnd: spec.xEnd } : {};
    const rightRange = range ? { xStart: 1 - (spec.xEnd ?? 1), xEnd: 1 - (spec.xStart ?? 0) } : {};
    return [
      ...buildHalftone({ ...half, ...leftRange, solidEdge: 'left' }, shape),
      ...buildHalftone({ ...half, ...rightRange, solidEdge: 'right', angle: spec.angle === undefined ? undefined : -spec.angle }, shape),
    ];
  }
  const { origin, axis, perp, full, across } = edgeFrame(shape, spec.solidEdge, clampAngle(spec.angle));
  const length = (spec.extent ?? 0.45) * full;
  // `columns` always means motifs across the panel WIDTH: a field rising
  // from a side seam runs along the (much taller) panel height, and taking
  // columns along that axis made every dot huge.
  const sideways = spec.solidEdge === 'left' || spec.solidEdge === 'right';
  const colStep = (sideways ? shape.width : across) / (spec.columns ?? 9);
  const columns = Math.max(1, Math.round(across / colStep));
  const dotShape = spec.dotShape || 'circle';
  const checker = dotShape === 'checker';
  // Diamonds tile as a 45-degree lattice: staggered rows half a column apart,
  // so neighbouring diamonds almost touch edge to edge (classic sublimated print).
  const latticeStep = dotShape === 'diamond' ? colStep / 2 : checker ? colStep * 0.98 : colStep;
  const rows = spec.rows ?? Math.max(2, Math.min(48, Math.round(length / latticeStep)));
  if (columns * rows > MAX_HALFTONE_DOTS) {
    throw new Error(`halftone columns x rows = ${columns * rows} exceeds ${MAX_HALFTONE_DOTS}; reduce columns or rows.`);
  }
  const rowStep = length / rows;
  const maxDiameter = spec.dotSize
    ? spec.dotSize * shape.width
    : dotShape === 'diamond'
      ? Math.min(colStep, rowStep * 2) * 0.72
      : checker ? Math.min(rowStep, colStep) * 1.25 : Math.min(rowStep, colStep) * 0.9;
  const minScale = spec.minDotScale ?? 0.2;
  // Dissolve: motifs drop out (and vary in size) more and more away from solidEdge.
  const jitter = spec.sizeJitter ?? 0;
  const rand = seededRandom(spec.seed ?? hashString(`${spec.id}-dots`));
  const palette = spec.colors?.length ? spec.colors : [spec.color];
  const xMin = (spec.xStart ?? 0) * shape.width;
  const xMax = (spec.xEnd ?? 1) * shape.width;
  const yStartPx = spec.yStart !== undefined ? spec.yStart * shape.height : undefined;
  const yEndPx = spec.yEnd !== undefined ? spec.yEnd * shape.height : undefined;
  // Cell spacing along the vertical axis of the panel (rows for top/bottom fields,
  // columns for fields growing in from a side seam).
  const verticalStep = sideways ? colStep : rowStep;
  const polygons: GraphicPolygon[] = [];
  for (let r = 0; r < rows; r += 1) {
    // Eased: motifs stay large near the solid edge, then shrink faster.
    const t = rows > 1 ? Math.pow(r / (rows - 1), 1.15) : 0;
    const stagger = checker ? 0 : r % 2 ? colStep / 2 : 0;
    // One extra column so the staggered rows still reach both side seams.
    for (let c = -1; c <= columns; c += 1) {
      if (checker && (r + c + 2) % 2) continue;
      const offset = -across / 2 + colStep * (c + 0.5) + stagger;
      if (offset < -across / 2 - colStep || offset > across / 2 + colStep) continue;
      const centre = add(add(origin, mul(axis, rowStep * (r + 0.5))), mul(perp, offset));
      if (centre.x < xMin || centre.x > xMax) continue;
      if (yStartPx !== undefined && centre.y < yStartPx) continue;
      if (yEndPx !== undefined && centre.y > yEndPx) continue;
      if (spec.boundaryCurve !== undefined && spec.solidEdge === 'top') {
        // Same edge formula as buildShoulderYoke: depth + curve * (1 - t^2), t = -1..1 across the panel.
        const tx = (centre.x / shape.width - 0.5) / 0.55;
        const cv = spec.boundaryCurve;
        const limit = ((spec.extent ?? 0.45) - Math.max(0, cv) + cv * (1 - tx * tx)) * shape.height;
        // The whole motif stays inside the curved edge, not just its centre.
        if (centre.y + maxDiameter * 0.45 > limit) continue;
      }
      // A checker band cropped by an internal yStart / yEnd dissolves over
      // several rows instead of stopping on a hard horizontal line.
      let tCell = t;
      if (checker) {
        const fadeSpan = 8 * verticalStep;
        if (yStartPx !== undefined && spec.yStart !== undefined && spec.yStart > 0) {
          const topEdge = Math.max(0, 1 - (centre.y - yStartPx) / fadeSpan);
          tCell = Math.max(tCell, topEdge);
        }
        if (yEndPx !== undefined && spec.yEnd !== undefined && spec.yEnd < 1) {
          const bottomEdge = Math.max(0, 1 - (yEndPx - centre.y) / fadeSpan);
          tCell = Math.max(tCell, bottomEdge);
        }
        tCell = Math.min(1, tCell);
      }
      const diameter = maxDiameter * (1 - (1 - minScale) * tCell);
      if (diameter < shape.width * 0.003) continue;
      const scale = dissolveScale(checker, jitter, tCell, rand);
      if (scale <= 0) continue;
      const half = (diameter * scale) / 2;
      const points = halftoneMotifPoints(dotShape, centre, half);
      polygons.push({ points: points.map((p) => fromPx(shape, p)), fill: palette[((r + c + 2) % palette.length + palette.length) % palette.length], role: 'dot' });
    }
  }
  return polygons;
}

// ---------------------------------------------------------------------------
// Surface textures and ornaments (samples/1216)
// ---------------------------------------------------------------------------

/**
 * Fading stripes. across (default): `count` lines parallel to solidEdge, the
 * thickest at the edge and thinner (minDotScale) toward `extent` - the
 * classic horizontal "fade stripes" rising from the hem. along: lines that
 * start at solidEdge and taper to a point at `extent` (speed lines, a
 * pinstripe field fading out). width = thickest line (fraction of region
 * width), angle tilts the field, colors are cycled per line.
 */
function buildStripeFade(spec: GraphicSpec, shape: RegionShape): GraphicPolygon[] {
  const { origin, axis, perp, full, across } = edgeFrame(shape, spec.solidEdge, clampAngle(spec.angle));
  const length = (spec.extent ?? 0.5) * full;
  const count = Math.max(2, Math.min(40, spec.count ?? 10));
  const minScale = spec.minDotScale ?? 0.15;
  const palette = spec.colors?.length ? spec.colors : [spec.color];
  const polygons: GraphicPolygon[] = [];
  if (spec.orientation === 'along') {
    const half = ((spec.width ?? 0.014) * shape.width) / 2;
    const pitch = (across * 0.98) / count;
    for (let i = 0; i < count; i += 1) {
      const offset = -across * 0.49 + pitch * (i + 0.5);
      const base = add(add(origin, mul(axis, -0.05 * full)), mul(perp, offset));
      const tip = add(add(origin, mul(axis, length)), mul(perp, offset));
      polygons.push({ points: band(base, tip, half, Math.max(0.2, half * minScale)).map((p) => fromPx(shape, p)), fill: palette[i % palette.length], role: 'stripe' });
    }
    return polygons;
  }
  const pitch = length / count;
  const maxThick = Math.min(pitch * 0.92, spec.width !== undefined ? spec.width * shape.width : pitch * 0.62);
  for (let i = 0; i < count; i += 1) {
    const t = count > 1 ? i / (count - 1) : 0;
    const thick = maxThick * (1 - (1 - minScale) * t);
    // The first line hugs the edge itself.
    // The first line hugs the edge and extends past it (the region clip trims it).
    const centre = add(origin, mul(axis, i === 0 ? thick / 2 - 0.025 * full : pitch * i + thick / 2));
    const half = (i === 0 ? thick + 0.05 * full : thick) / 2;
    const c = centre;
    polygons.push({ points: band(sub(c, mul(perp, across)), add(c, mul(perp, across)), half, half).map((p) => fromPx(shape, p)), fill: palette[i % palette.length], role: 'stripe' });
  }
  return polygons;
}

/** Triangle wave in -1..1 with period 1. */
const triangleWave = (u: number) => 1 - 4 * Math.abs(u - Math.floor(u + 0.5));

/**
 * Many parallel wavy lines as SVG strokes: op-art waves (wave), sharp
 * zigzags (zigzag) or irregular nested topographic lines (contour). Lines run
 * parallel to solidEdge over `extent`, `count` lines, `frequency` crests
 * across, `amplitude` = wave depth (fraction of region height), width =
 * stroke (fraction of region width), minDotScale < 1 thins the lines away
 * from solidEdge, sizeJitter = contour irregularity, colors cycled.
 */
function buildWaveLinesSvg(spec: GraphicSpec, shape: RegionShape): string {
  const w = Math.max(1, Math.round(shape.width));
  const h = Math.max(1, Math.round(shape.height));
  const { origin, axis, perp, full, across } = edgeFrame(shape, spec.solidEdge, clampAngle(spec.angle));
  const extent = spec.extent ?? 1;
  const length = extent * full;
  const count = Math.max(2, Math.min(60, spec.count ?? 16));
  const pitch = length / count;
  const freq = spec.frequency ?? 2.5;
  const style = spec.lineStyle || 'wave';
  const amp = Math.min((spec.amplitude ?? 0.035) * shape.height, pitch * (style === 'contour' ? 2.5 : 4));
  const stroke = Math.max(0.6, (spec.width ?? 0.006) * shape.width);
  const minScale = spec.minDotScale ?? 1;
  const irregular = spec.sizeJitter ?? 0.35;
  const rand = seededRandom(spec.seed ?? hashString(`${spec.id}-waves`));
  const phases = [rand() * 6.28, rand() * 6.28, rand() * 6.28];
  const palette = spec.colors?.length ? spec.colors : [spec.color];
  const steps = 72;
  const paths: string[] = [];
  for (let i = 0; i < count + 2; i += 1) {
    const t = Math.min(1, i / Math.max(1, count - 1));
    const sw = stroke * (1 - (1 - minScale) * t);
    if (sw < 0.3) continue;
    const d = pitch * (i - 0.5);
    const pts: string[] = [];
    for (let k = 0; k <= steps; k += 1) {
      const u = -0.6 + (1.2 * k) / steps;
      let off: number;
      if (style === 'zigzag') off = amp * triangleWave(freq * u);
      else if (style === 'contour') {
        // Two drifting sines + a slow per-line modulation: lines stay nested but never parallel.
        const drift = i * 0.22 * irregular;
        off = amp * (0.65 * Math.sin(2 * Math.PI * freq * u + phases[0] + drift)
          + 0.35 * irregular * 2 * Math.sin(2 * Math.PI * freq * 2.3 * u + phases[1] - drift * 1.7))
          * (0.75 + 0.25 * Math.sin(i * 0.5 + phases[2]));
      } else off = amp * Math.sin(2 * Math.PI * freq * u);
      const p = add(add(origin, mul(axis, d + off)), mul(perp, u * across));
      pts.push(`${p.x.toFixed(1)},${p.y.toFixed(1)}`);
    }
    const opacity = extent < 1 && minScale >= 1 ? Math.max(0.15, 1 - 0.85 * t) : 1;
    paths.push(`<polyline points="${pts.join(' ')}" stroke="${palette[i % palette.length]}" stroke-width="${sw.toFixed(2)}"${opacity < 0.999 ? ` stroke-opacity="${opacity.toFixed(3)}"` : ''}/>`);
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">${svgFrameRect(w, h)}<g fill="none" stroke-linejoin="round" stroke-linecap="round">${paths.join('')}</g></svg>`;
}

/**
 * Fish-scale / seigaiha waves: rows of concentric circles, each lower row
 * overlapping the one above so only the upper fans show. color = ring color,
 * secondaryColor = the gaps between rings (use the body base color), count =
 * rings per scale (default 3), columns = scales across (default 8),
 * solidEdge/extent = the part of the panel covered (scalloped top edge).
 */
function buildScalePatternSvg(spec: GraphicSpec, shape: RegionShape): string {
  const w = Math.max(1, Math.round(shape.width));
  const h = Math.max(1, Math.round(shape.height));
  const columns = Math.max(3, Math.min(24, spec.columns ?? 8));
  const rings = Math.max(1, Math.min(5, spec.count ?? 3));
  const r = shape.width / columns / 2 * 1.02;
  const rowStep = r * 0.5;
  const gap = spec.secondaryColor || '#FFFFFF';
  const palette = spec.colors?.length ? spec.colors : [spec.color];
  const extent = spec.extent ?? 1;
  const edge = spec.solidEdge || 'bottom';
  const inside = (x: number, y: number) => {
    const d = edge === 'top' ? y / shape.height : edge === 'bottom' ? 1 - y / shape.height : edge === 'left' ? x / shape.width : 1 - x / shape.width;
    return d <= extent + 0.002;
  };
  // One group per ring color, reused with <use>: a full panel stays small.
  const defs: string[] = [];
  const groups = new Map<string, string>();
  const scale = (color: string) => {
    const known = groups.get(color);
    if (known) return known;
    const id = `s${groups.size}`;
    const discs: string[] = [];
    for (let k = 0; k < rings * 2 - 1; k += 1) {
      discs.push(`<circle r="${(r * (1 - k / (rings * 2 - 0.4))).toFixed(1)}" fill="${k % 2 ? gap : color}"/>`);
    }
    defs.push(`<g id="${id}">${discs.join('')}</g>`);
    groups.set(color, id);
    return id;
  };
  const rows = Math.ceil(shape.height / rowStep) + 2;
  const uses: string[] = [];
  // Top to bottom: every lower row covers the bottom half of the row above.
  for (let row = 0; row < rows; row += 1) {
    const cy = (row - 0.5) * rowStep;
    const stagger = row % 2 ? r : 0;
    for (let c = -1; c <= columns; c += 1) {
      const cx = c * 2 * r + stagger;
      if (!inside(cx, cy)) continue;
      uses.push(`<use href="#${scale(palette[(row + c + 1) % palette.length])}" x="${cx.toFixed(1)}" y="${cy.toFixed(1)}"/>`);
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}"><defs>${defs.join('')}</defs>${svgFrameRect(w, h)}${uses.join('')}</svg>`;
}

/**
 * Radial rays (sunburst) fanning out from a focus anchor (`from`, default
 * center-hem) toward the panel centre. count rays, width = filled part of
 * each ray slot (0.1-0.9, default 0.5), length = reach (fraction of region
 * height), extent = fan spread (1 = half circle; default 0.55 from a corner),
 * sides both = two mirrored fans from left-hem and right-hem. colors cycled.
 */
function buildSunburst(spec: GraphicSpec, shape: RegionShape): GraphicPolygon[] {
  const W = shape.width;
  const H = shape.height;
  const foci: GraphicAnchor[] = spec.sides === 'both' ? ['left-hem', 'right-hem'] : [spec.from || (spec.sides === 'right' ? 'right-hem' : spec.sides === 'left' ? 'left-hem' : 'center-hem')];
  const count = Math.max(3, Math.min(40, spec.count ?? 12));
  const duty = Math.max(0.1, Math.min(0.9, spec.width ?? 0.5));
  const palette = spec.colors?.length ? spec.colors : [spec.color];
  const polygons: GraphicPolygon[] = [];
  for (const anchorName of foci) {
    const focus = toPx(shape, shape.anchors[anchorName]);
    const corner = Math.abs(focus.x - W / 2) > W * 0.2;
    // A corner fan opens upward and slightly inward, so two mirrored fans do
    // not cross; a centred focus fans toward the panel centre.
    const inward = focus.x < W / 2 ? 1 : -1;
    const target = corner ? { x: focus.x + inward * 0.2 * W, y: focus.y - 0.8 * H } : { x: 0.5 * W, y: 0.45 * H };
    const spread = Math.PI * Math.max(0.1, Math.min(1, spec.extent ?? (corner ? 0.3 : 1)));
    const dir = Math.atan2(target.y - focus.y, target.x - focus.x);
    // A corner fan stops before the centre line (the mirrored fan owns the other half).
    const innermost = Math.abs(Math.cos(dir + inward * spread / 2));
    const reachLimit = corner ? (0.46 * W) / Math.max(0.05, innermost) : Infinity;
    const reach = Math.min(reachLimit, (spec.length ?? (corner ? 0.5 : 0.7)) * H);
    const slot = spread / count;
    for (let i = 0; i < count; i += 1) {
      const a0 = dir - spread / 2 + slot * i + (slot * (1 - duty)) / 2;
      const a1 = a0 + slot * duty;
      // Start slightly behind the focus so the rays meet cleanly at the hem.
      const back = add(focus, mul({ x: Math.cos((a0 + a1) / 2), y: Math.sin((a0 + a1) / 2) }, -W * 0.01));
      polygons.push({
        points: [back, add(focus, mul({ x: Math.cos(a0), y: Math.sin(a0) }, reach)), add(focus, mul({ x: Math.cos(a1), y: Math.sin(a1) }, reach))].map((p) => fromPx(shape, p)),
        fill: palette[i % palette.length],
        role: 'ray',
      });
    }
  }
  return polygons;
}

/** One ornament unit in a box (px), motif drawn in `color`, holes in `hole`. */
function ornamentUnit(motif: OrnamentMotif, cx: number, cy: number, w: number, h: number, color: string, hole: string | undefined, vertical: boolean, flip = false): Array<{ points: V[]; fill: string }> {
  const hw = w / 2;
  const hh = h / 2;
  // flip mirrors the unit left/right (the right-hand side band).
  const P = (x: number, y: number): V => ({ x: cx + (flip ? -x : x) * hw, y: cy + y * hh });
  // Unit coordinates are written for a horizontal band; a vertical band swaps the axes.
  const Q = (x: number, y: number): V => (vertical ? P(y, x) : P(x, y));
  switch (motif) {
    case 'zigzag': {
      // One tooth of a continuous zigzag line (units touch along the band).
      const t = 0.32;
      return [{ fill: color, points: vertical
        ? [P(-1, -1), P(1, 0), P(-1, 1), P(-1, 1 - t * 2), P(1 - t * 2.4, 0), P(-1, -1 + t * 2)]
        : [P(-1, 1), P(0, -1), P(1, 1), P(1 - t * 2, 1), P(0, -1 + t * 2.4), P(-1 + t * 2, 1)] }];
    }
    case 'triangles':
      return vertical
        ? [{ fill: color, points: [P(-1, -1), P(0.1, 0), P(-1, 1)] }, { fill: color, points: [P(1, -1), P(-0.1, 0), P(1, 1)] }]
        : [{ fill: color, points: [P(-1, 1), P(0, -0.1), P(1, 1)] }, { fill: color, points: [P(-1, -1), P(0, 0.1), P(1, -1)] }];
    case 'stepped': {
      // Aztec stepped pyramid (3 steps), base on the band edge.
      const s = [[-1, 1], [-1, 0.33], [-0.66, 0.33], [-0.66, -0.33], [-0.33, -0.33], [-0.33, -1], [0.33, -1], [0.33, -0.33], [0.66, -0.33], [0.66, 0.33], [1, 0.33], [1, 1]];
      const out = [{ fill: color, points: s.map(([x, y]) => Q(x, y)) }];
      if (hole) out.push({ fill: hole, points: [Q(0, -0.45), Q(0.22, 0.1), Q(0, 0.65), Q(-0.22, 0.1)] });
      return out;
    }
    case 'greek-key': {
      const k = [[-1, 1], [-1, -1], [1, -1], [1, 0.5], [-0.4, 0.5], [-0.4, -0.4], [0.4, -0.4], [0.4, 0], [0, 0], [0, 0.1], [0.65, 0.1], [0.65, -0.65], [-0.65, -0.65], [-0.65, 0.75], [1, 0.75], [1, 1]];
      return [{ fill: color, points: k.map(([x, y]) => Q(x, y)) }];
    }
    case 'arrows':
      return [{ fill: color, points: (vertical ? CHEVRON_SHAPE : CHEVRON_SHAPE.map((p) => ({ x: p.y, y: p.x }))).map((p) => P(p.x * 2, p.y * 2)) }];
    case 'flames': {
      // Flame tongues: base at the bottom in horizontal rows (pointing up),
      // base at the outer seam in vertical side bands (licking inward).
      const F = (u: number, v: number) => (vertical ? Q(u, v) : P(u, -v));
      const outer = [
        [-1, -0.85], [-0.9, -0.25], [-0.74, -0.46], [-0.58, 0.12], [-0.4, -0.12],
        [-0.2, 0.5], [-0.06, 0.24], [0.08, 1], [0.22, 0.4], [0.38, 0.62],
        [0.46, 0.02], [0.62, 0.28], [0.72, -0.4], [0.86, -0.22], [0.94, -0.85],
      ];
      const out = [{ fill: color, points: outer.map(([u, v]) => F(u, v)) }];
      if (hole) {
        const inner = [[-0.32, -0.6], [-0.34, -0.12], [-0.14, 0.04], [0.06, 0.48], [0.18, 0.04], [0.34, -0.14], [0.22, -0.6]];
        out.push({ fill: hole, points: inner.map(([u, v]) => F(u, v)) });
      }
      return out;
    }
    case 'clover': {
      // Quatrefoil / four-leaf clover repeated along the band.
      const pts: V[] = [];
      const n = 24;
      for (let k = 0; k < n; k += 1) {
        const a = (Math.PI * 2 * k) / n;
        const r = 0.82 * (0.72 + 0.32 * Math.cos(4 * a));
        pts.push(Q(Math.cos(a) * r, Math.sin(a) * r));
      }
      const out = [{ fill: color, points: pts }];
      if (hole) out.push({ fill: hole, points: [[0, -0.24], [0.24, 0], [0, 0.24], [-0.24, 0]].map(([x, y]) => Q(x, y)) });
      return out;
    }
    case 'houndstooth': {
      // Stepped check unit that tiles into a houndstooth / plaid band.
      const s = [[-1, -1], [0.45, -1], [0.45, 0.15], [1, 0.15], [1, 1], [-0.45, 1], [-0.45, -0.15], [-1, -0.15]];
      return [{ fill: color, points: s.map(([x, y]) => Q(x, y)) }];
    }
    case 'slashes': {
      // Repeated diagonal hatched slash bars.
      return [{ fill: color, points: [[-0.62, 0.92], [-0.16, 0.92], [0.62, -0.92], [0.16, -0.92]].map(([x, y]) => Q(x, y)) }];
    }
    default: {
      const out = [{ fill: color, points: [P(0, -1), P(1, 0), P(0, 1), P(-1, 0)] }];
      if (hole) {
        out.push({ fill: hole, points: [P(0, -0.55), P(0.55, 0), P(0, 0.55), P(-0.55, 0)] });
        out.push({ fill: color, points: [P(0, -0.22), P(0.22, 0), P(0, 0.22), P(-0.22, 0)] });
      }
      return out;
    }
  }
}

/**
 * Tribal / aztec / folk ornament: repeating geometric units in bands.
 * side-bands (default): a vertical border following each side seam from
 * startAt (default armpit) to the hem, width = band width (fraction of region
 * width, default 0.09). rows: horizontal ornament rows across the panel from
 * solidEdge over extent, rows alternate the motif with zigzag / triangle rows
 * unless colors say otherwise. color = motif, secondaryColor = band
 * background (omit for motifs straight on the body), colors = motif colors
 * cycled per unit / row, tileAspect = unit height / width.
 */
function buildOrnamentBand(spec: GraphicSpec, shape: RegionShape): GraphicPolygon[] {
  const W = shape.width;
  const H = shape.height;
  const motif = spec.motif || 'diamond-chain';
  const palette = spec.colors?.length ? spec.colors : [spec.color];
  const background = spec.secondaryColor;
  const hole = background || (palette.length > 1 ? palette[1] : undefined);
  const polygons: GraphicPolygon[] = [];
  const push = (parts: Array<{ points: V[]; fill: string }>, role: string) => {
    for (const part of parts) polygons.push({ points: part.points.map((p) => fromPx(shape, p)), fill: part.fill, role });
  };
  if (spec.layout === 'rows') {
    const rowH = (spec.height ?? 0.06) * H;
    const extent = spec.extent ?? 1;
    const fromTop = spec.solidEdge === 'top';
    const total = extent * H;
    const rows = Math.max(1, Math.min(30, Math.floor(total / (rowH * 1.25))));
    // Flame / clover / houndstooth / slash rows repeat the same motif like a
    // printed fabric; the geometric folk motifs alternate with zigzag / triangle rows.
    const pureRow = motif === 'flames' || motif === 'clover' || motif === 'houndstooth' || motif === 'slashes';
    const sequence: OrnamentMotif[] = pureRow ? [motif] : [motif, motif === 'zigzag' ? 'triangles' : 'zigzag', motif, 'triangles'];
    for (let r = 0; r < rows; r += 1) {
      const cy = fromTop ? rowH * 1.25 * (r + 0.5) : H - rowH * 1.25 * (r + 0.5);
      const unitMotif = sequence[r % sequence.length];
      const unitW = rowH * (spec.tileAspect ? 1 / spec.tileAspect : unitMotif === 'zigzag' ? 0.9 : 1.3);
      const color = palette[r % palette.length];
      if (background) polygons.push({ points: band({ x: -W * 0.1, y: cy }, { x: W * 1.1, y: cy }, rowH * 0.62, rowH * 0.62).map((p) => fromPx(shape, p)), fill: background, role: 'band' });
      const n = Math.ceil(W / unitW) + 2;
      for (let i = -1; i < n; i += 1) push(ornamentUnit(unitMotif, (i + 0.5) * unitW, cy, unitW * 0.96, rowH, color, background || palette[(r + 1) % palette.length], false), 'ornament');
    }
    return polygons;
  }
  const bandW = (spec.width ?? 0.09) * W;
  const unitH = bandW * (spec.tileAspect ?? (motif === 'zigzag' ? 0.8 : 1.15));
  const y0 = (spec.startAt === 'waist' ? shape.anchors['left-waist'].y : spec.startAt === 'chest' ? shape.anchors['left-chest'].y : shape.armpitY) * H;
  const y1 = shape.hemY * H + unitH;
  const sides = spec.sides === 'left' ? ['left'] : spec.sides === 'right' ? ['right'] : ['left', 'right'];
  const hasOuterSeam = !!(shape.seamLine && shape.seamLine.length >= 2);
  for (const side of sides) {
    const sign = side === 'left' ? 1 : -1;
    const seam = (y: number) => {
      const yy = Math.min(shape.hemY - 0.002, Math.max(y / H, shape.armpitY + 0.004));
      if (hasOuterSeam) return seamXAt(shape, yy) * W;
      const e = edgesAt(shape, yy);
      return (side === 'left' ? e.left : e.right) * W;
    };
    if (background) {
      // Background strip as stacked quads so it follows the seam curve.
      for (let y = y0; y < y1; y += unitH) {
        const a = seam(y) + sign * bandW / 2;
        const b = seam(y + unitH) + sign * bandW / 2;
        polygons.push({ points: band({ x: a, y: y - 1 }, { x: b, y: y + unitH + 1 }, bandW * 0.62, bandW * 0.62).map((p) => fromPx(shape, p)), fill: background, role: 'band' });
      }
    }
    let i = 0;
    for (let y = y0 + unitH / 2; y < y1; y += unitH, i += 1) {
      push(ornamentUnit(motif, seam(y) + sign * bandW * 0.55, y, bandW * 0.82, unitH * 0.96, palette[i % palette.length], hole, true, side === 'right'), 'ornament');
    }
  }
  return polygons;
}

/**
 * Painted brush-stroke band: a thick hand-painted stroke across the panel
 * with ragged dry-brush edges, bristle streak gaps, stray edge wisps and
 * splatter droplets. y = centre line, height = stroke thickness, angle tilts
 * it, curve arches it upward in the middle (>0), amplitude = how ragged the
 * edges are, colors (2-4) are layered top to bottom in one stroke, count =
 * number of splatter droplets, dotSize = largest droplet diameter, seed =
 * random layout.
 */
function buildPaintBand(spec: GraphicSpec, shape: RegionShape): GraphicPolygon[] {
  const W = shape.width;
  const H = shape.height;
  const yPx = (spec.y ?? 0.5) * H;
  const heightPx = Math.max(0.012, Math.min(0.4, spec.height ?? 0.07)) * H;
  const baseHalf = heightPx / 2;
  const amp = Math.max(0.001, (spec.amplitude ?? 0.022) * H);
  // Inward nicks can never eat through the stroke.
  const inAmp = Math.min(amp, heightPx * 0.42);
  const curve = Math.max(-0.3, Math.min(0.3, spec.curve ?? 0));
  const seed = ((spec.seed ?? hashString(spec.id)) >>> 0) || 1;
  const rand = seededRandom(seed);
  const palette = (spec.colors?.length ? spec.colors : [spec.color]).slice(0, 4);
  const { frame, distance: centreD0 } = centredFrame(shape, 'top', -clampAngle(spec.angle), { x: W / 2, y: yPx });
  // Extend past both panel edges; the garment clip trims the excess.
  const S0 = EDGE_S0 - 0.02;
  const S1 = EDGE_S1 + 0.02;
  const span = S1 - S0;
  const N = 64;
  const ss: number[] = [];
  for (let i = 0; i <= N; i += 1) ss.push(S0 + (span * i) / N);
  const uOf = (s: number) => (s - S0) / span;
  const centreD = (s: number) => {
    const t = (s - 0.5) / 0.55;
    return centreD0 - curve * H * (1 - t * t);
  };

  // Smooth random profile in 0..1 (0 = smooth medium bumps, 1 = every sample random).
  const profileNoise = (smooth = 0.45): number[] => {
    const raw = Array.from({ length: N + 1 }, () => rand());
    const out = raw.slice();
    for (let pass = 0; pass < 2; pass += 1) {
      for (let i = 0; i <= N; i += 1) {
        const a = raw[Math.max(0, i - 1)];
        const b = raw[i];
        const c = raw[Math.min(N, i + 1)];
        out[i] = b * (1 - smooth) + ((a + c) / 2) * smooth;
      }
    }
    return out;
  };

  // Ragged outer edges: normalised offsets around [-0.6 .. 1.4] * amp.
  const edgeNoise = (): number[] => {
    const base = profileNoise(0.5);
    return base.map((v) => {
      let r = 0.15 + 0.9 * v;
      const roll = rand();
      if (roll < 0.09) r = -0.45 - 0.5 * rand(); // inward nick
      else if (roll > 0.93) r += 0.45 + 0.45 * rand(); // outward tuft
      return r;
    });
  };
  const topR = edgeNoise();
  const botR = edgeNoise();
  const topD = ss.map((s, i) => {
    const r = topR[i];
    return centreD(s) - baseHalf - (r >= 0 ? r * amp : r * inAmp);
  });
  const botD = ss.map((s, i) => {
    const r = botR[i];
    return centreD(s) + baseHalf + (r >= 0 ? r * amp : r * inAmp);
  });

  const polygons: GraphicPolygon[] = [];

  // Color layers from top to bottom (ragged boundaries when 2+ colors).
  const L = palette.length;
  const bounds: number[][] = Array.from({ length: L + 1 }, () => new Array(N + 1).fill(0));
  bounds[0] = topD;
  bounds[L] = botD;
  if (L > 1) {
    const noises = Array.from({ length: L - 1 }, () => profileNoise(0.4));
    for (let i = 0; i <= N; i += 1) {
      const th = Math.max(1e-6, botD[i] - topD[i]);
      const vals: number[] = [0];
      for (let k = 1; k < L; k += 1) vals.push(k / L + (noises[k - 1][i] - 0.5) * 0.22);
      vals.push(1);
      // Keep every layer at least 14% of the total thickness at this sample.
      const minF = 0.14;
      for (let k = 1; k < L; k += 1) vals[k] = Math.max(vals[k], vals[k - 1] + minF);
      for (let k = L - 1; k >= 1; k -= 1) vals[k] = Math.min(vals[k], vals[k + 1] - minF);
      for (let k = 1; k < L; k += 1) bounds[k][i] = topD[i] + th * Math.max(0, Math.min(1, vals[k]));
    }
  }

  const totalLanes = Math.max(4, Math.min(9, Math.round((heightPx / H) / 0.013)));
  const lanesPerLayer = Math.max(2, Math.min(5, Math.round(totalLanes / L)));
  const overlapD = Math.max(0.35, heightPx * 0.012);
  const CHUNK = 8;

  for (let layer = 0; layer < L; layer += 1) {
    const layerTop = bounds[layer];
    const layerBot = bounds[layer + 1];
    const fill = palette[layer];
    // Slightly ragged lane boundaries inside the layer.
    const laneBounds: number[][] = [layerTop];
    for (let j = 1; j < lanesPerLayer; j += 1) {
      const jitter = profileNoise(0.35);
      const f = j / lanesPerLayer;
      laneBounds.push(ss.map((_, i) => {
        const th = Math.max(0, layerBot[i] - layerTop[i]);
        const d = layerTop[i] + th * (f + (jitter[i] - 0.5) * 0.28 / lanesPerLayer);
        return Math.max(layerTop[i], Math.min(layerBot[i], d));
      }));
    }
    laneBounds.push(layerBot);

    for (let lane = 0; lane < lanesPerLayer; lane += 1) {
      const laneTop = laneBounds[lane];
      const laneBot = laneBounds[lane + 1];
      // Dry-brush gaps: each bristle streak is broken by 0-2 tapered gaps.
      const gapRoll = rand();
      const gapCount = gapRoll < 0.22 ? 0 : gapRoll < 0.76 ? 1 : 2;
      const gaps: Array<[number, number]> = [];
      for (let g = 0; g < gapCount; g += 1) {
        const width = 0.025 + 0.13 * rand() * rand();
        const a = 0.06 + rand() * (0.88 - width);
        gaps.push([a, a + width]);
      }
      const taper = 0.018;
      const factorAt = (u: number): number => {
        let f = 1;
        for (const [ga, gb] of gaps) {
          if (u > ga - taper && u < gb + taper) {
            if (u >= ga && u <= gb) return 0;
            const edge = u < ga ? (ga - u) / taper : (u - gb) / taper;
            f = Math.min(f, edge * edge * (3 - 2 * edge));
          }
        }
        return f;
      };
      const factors = ss.map((s) => factorAt(uOf(s)));
      const adjust = (i: number, which: 'top' | 'bottom'): V => {
        const f = Math.max(0.04, factors[i]);
        const mid = (laneTop[i] + laneBot[i]) / 2;
        const half = Math.max(0, laneBot[i] - laneTop[i]) / 2;
        // Overlap neighbouring lanes of the same color so no hairline seam shows.
        const grow = which === 'top'
          ? (lane > 0 ? overlapD : 0)
          : (lane < lanesPerLayer - 1 ? overlapD : 0);
        const d = which === 'top' ? mid - half * f - grow : mid + half * f + grow;
        return framePoint(frame, ss[i], d);
      };
      // Turn each run of visible samples into polygon chunks (max 2*(CHUNK+1) points).
      let i = 0;
      while (i <= N) {
        if (factors[i] <= 0.05) { i += 1; continue; }
        let end = i;
        while (end + 1 <= N && factors[end + 1] > 0.05) end += 1;
        if (end > i) {
          let a = i;
          while (a < end) {
            const b = Math.min(end, a + CHUNK);
            const pts: V[] = [];
            for (let k = a; k <= b; k += 1) pts.push(adjust(k, 'top'));
            for (let k = b; k >= a; k -= 1) pts.push(adjust(k, 'bottom'));
            polygons.push({ points: pts.map((p) => fromPx(shape, p)), fill, role: 'paint-band' });
            if (b >= end) break;
            a = b - 1; // one-sample overlap hides anti-alias seams between chunks
          }
        }
        i = end + 1;
      }
    }
  }

  // Stray bristle wisps trailing along the outer edges (tapered paint streaks).
  const wisps = 2 + Math.floor(rand() * 3);
  for (let k = 0; k < wisps; k += 1) {
    const side = k % 2 === 0 ? -1 : 1;
    const lengthS = 0.09 + rand() * 0.24;
    const start = S0 + 0.04 + rand() * Math.max(0.01, span - 0.08 - lengthS);
    const end = start + lengthS;
    const fill = palette[Math.floor(rand() * palette.length)];
    const offset = baseHalf + amp * (0.45 + 0.85 * rand());
    const thick = Math.max(0.0025, (0.004 + 0.005 * rand()) * H);
    const steps = 7;
    const top: V[] = [];
    const bot: V[] = [];
    let prevMid = 0;
    for (let i = 0; i <= steps; i += 1) {
      const t = i / steps;
      const s = start + (end - start) * t;
      const taper = Math.sin(Math.PI * t) ** 0.7;
      // Wander slightly along the edge for a dry-brush trail.
      const wander = (rand() - 0.5) * 0.008 * H;
      const mid = centreD(s) + side * (offset + wander * 0.4 + prevMid * 0.3);
      prevMid = wander * 0.6;
      const half = (thick * (0.35 + 0.65 * taper)) / 2;
      top.push(framePoint(frame, s, mid - half));
      bot.push(framePoint(frame, s, mid + half));
    }
    polygons.push({
      points: [...top, ...bot.reverse()].map((p) => fromPx(shape, p)),
      fill,
      role: 'paint-wisp',
    });
  }

  // Splatter droplets scattered around both edges of the stroke.
  const count = Math.max(0, Math.min(40, spec.count ?? 16));
  const dotSizePx = Math.max(0.004, Math.min(0.1, spec.dotSize ?? 0.014)) * W;
  const maxR = dotSizePx / 2;
  const minR = Math.max(1.15, Math.min(W, H) * 0.0018);
  const tilt = (clampAngle(spec.angle) * Math.PI) / 180;
  for (let i = 0; i < count; i += 1) {
    const s = S0 + span * (0.03 + 0.94 * rand());
    const side = rand() < 0.5 ? -1 : 1;
    const reach = Math.pow(rand(), 1.6);
    const dist = baseHalf + amp * 0.45 + heightPx * (0.03 + 0.52 * reach);
    const d = centreD(s) + side * dist;
    const p = framePoint(frame, s, d);
    const sizeFade = 1 - 0.45 * reach;
    const r = Math.max(minR, maxR * (0.28 + 0.72 * rand() * rand()) * sizeFade);
    const rx = r * (1 + 0.55 * rand());
    const ry = r * (1 - 0.22 * rand());
    const rot = tilt + (rand() - 0.5) * 0.5;
    const cosR = Math.cos(rot);
    const sinR = Math.sin(rot);
    const pts: V[] = [];
    const vertices = 9;
    for (let k = 0; k < vertices; k += 1) {
      const a = (Math.PI * 2 * k) / vertices;
      const wobble = 0.82 + 0.36 * rand();
      const lx = Math.cos(a) * rx * wobble;
      const ly = Math.sin(a) * ry * wobble;
      pts.push({ x: p.x + lx * cosR - ly * sinR, y: p.y + lx * sinR + ly * cosR });
    }
    polygons.push({
      points: pts.map((q) => fromPx(shape, q)),
      fill: palette[Math.floor(rand() * palette.length)],
      role: 'paint-splatter',
    });
  }
  return polygons;
}

/**
 * Horizontal (optionally arched) band across the chest, e.g. the classic
 * white yoke stripe under the neckline. y = band centre, height = thickness,
 * curve > 0 arches the band upward in the middle.
 */
function buildChestBand(spec: GraphicSpec, shape: RegionShape): GraphicPolygon[] {
  const stacked = (spec.count ?? 1) > 1 || Boolean(spec.colors?.length) || Boolean(spec.angle)
    || (spec.edgeShape !== undefined && spec.edgeShape !== 'flat' && spec.edgeShape !== 'arc');
  if (stacked) return buildChestBandStack(spec, shape);
  const y = spec.y ?? Math.min(0.5, shape.armpitY + 0.02);
  const height = spec.height ?? 0.045;
  const curve = spec.curve ?? 0.04;
  const n = 12;
  const xs: number[] = [];
  for (let i = 0; i <= n; i += 1) xs.push(-0.05 + (1.1 * i) / n);
  const centreAt = (x: number) => {
    const t = (x - 0.5) / 0.55;
    return y - curve * (1 - t * t);
  };
  const strip = (offset: number, thickness: number, fill: string, role: string): GraphicPolygon => {
    const top = xs.map((x) => ({ x, y: centreAt(x) + offset - thickness / 2 }));
    const bottom = [...xs].reverse().map((x) => ({ x, y: centreAt(x) + offset + thickness / 2 }));
    return { points: [...top, ...bottom], fill, role };
  };
  const polygons = [strip(0, height, spec.color, 'band')];
  const lines = spec.accentLines ?? (spec.secondaryColor ? 1 : 0);
  if (lines > 0) {
    const t = Math.max(0.008, height * 0.22);
    const gap = Math.max(0.006, height * 0.18);
    const accent = spec.secondaryColor || spec.color;
    polygons.push(strip(height / 2 + gap + t / 2, t, accent, 'band-accent'));
    if (lines > 1) polygons.push(strip(-(height / 2 + gap + t / 2), t, accent, 'band-accent'));
  }
  return polygons;
}

const clampAngle = (deg: number | undefined, max = 40) => Math.max(-max, Math.min(max, deg ?? 0));

/**
 * Invisible full-size rect. The frontend groups a loaded SVG by the bounds of
 * its contents, not by the viewBox, and then fits that group into the panel:
 * a layer covering only the hem or the side seams would be stretched and
 * centred. This rect pins the group bounds to the whole region.
 */
export const svgFrameRect = (w: number, h: number) => `<rect x="0" y="0" width="${w}" height="${h}" fill="#ffffff" fill-opacity="0"/>`;

/** Smooth gradient as one SVG layer (linearGradient in region pixels). */
function buildGradientSvg(spec: GraphicSpec, shape: RegionShape): string {
  const w = Math.max(1, Math.round(shape.width));
  const h = Math.max(1, Math.round(shape.height));
  const { origin, axis, full } = edgeFrame(shape, spec.solidEdge, clampAngle(spec.angle));
  const length = (spec.extent ?? 0.45) * full;
  const end = add(origin, mul(axis, length));
  const hold = Math.min(0.9, Math.max(0, spec.hold ?? 0));
  let stops: string;
  if (spec.colors && spec.colors.length >= 2) {
    const n = spec.colors.length;
    stops = spec.colors
      .map((c, i) => `<stop offset="${(hold + ((1 - hold) * i) / (n - 1)).toFixed(3)}" stop-color="${c}"/>`)
      .join('');
    if (hold > 0) stops = `<stop offset="0" stop-color="${spec.colors[0]}"/>` + stops;
  } else {
    // Single color: solid for `hold`, then an eased fade (no visible bands).
    const fade = [0, 0.25, 0.5, 0.75, 1].map((t) => {
      const offset = hold + (1 - hold) * t;
      const alpha = Math.pow(1 - t, 1.6);
      return `<stop offset="${offset.toFixed(3)}" stop-color="${spec.color}" stop-opacity="${alpha.toFixed(3)}"/>`;
    }).join('');
    stops = `<stop offset="0" stop-color="${spec.color}" stop-opacity="1"/>` + fade;
  }
  const grad = `<linearGradient id="g" gradientUnits="userSpaceOnUse" x1="${origin.x.toFixed(1)}" y1="${origin.y.toFixed(1)}" x2="${end.x.toFixed(1)}" y2="${end.y.toFixed(1)}">${stops}</linearGradient>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}"><defs>${grad}</defs><rect x="0" y="0" width="${w}" height="${h}" fill="url(#g)"/></svg>`;
}

/**
 * Claw / slash marks: `count` parallel pointed strokes. x/y = group centre,
 * length = fraction of region height, width = thickness (fraction of width),
 * angle = from horizontal, taper = tip sharpness, sides both = mirrored pair.
 */
function buildSlashStrokes(spec: GraphicSpec, shape: RegionShape): GraphicPolygon[] {
  const count = Math.min(5, spec.count ?? 3);
  const thick = (spec.width ?? 0.03) * shape.width;
  const gap = (spec.gap ?? 0.025) * shape.width;
  const len = (spec.length ?? 0.3) * shape.height;
  const rawAngle = spec.angle ?? 55;
  const angle = Math.max(10, Math.min(80, Math.abs(rawAngle))) * (rawAngle < 0 ? -1 : 1);
  const taper = Math.max(0, Math.min(0.95, spec.taper ?? 0.8));
  const groups: Array<{ cx: number; deg: number; side: string }> = [];
  const cx = spec.x ?? 0.25;
  if (spec.sides === 'both') {
    groups.push({ cx, deg: angle, side: 'a' }, { cx: 1 - cx, deg: -angle, side: 'b' });
  } else {
    groups.push({ cx: spec.sides === 'right' ? 1 - cx : cx, deg: spec.sides === 'right' ? -angle : angle, side: 'a' });
  }
  const polygons: GraphicPolygon[] = [];
  for (const group of groups) {
    const rad = (group.deg * Math.PI) / 180;
    const dir = { x: Math.cos(rad), y: -Math.sin(rad) }; // positive angle rises to the right
    const normal = { x: -dir.y, y: dir.x };
    const centre = { x: group.cx * shape.width, y: (spec.y ?? 0.6) * shape.height };
    for (let i = 0; i < count; i += 1) {
      const offset = (i - (count - 1) / 2) * (thick + gap);
      // Outer strokes slightly shorter, like a claw.
      const l = len * (count > 2 && (i === 0 || i === count - 1) ? 0.85 : 1);
      const mid = add(centre, mul(normal, offset));
      const n = 8;
      const left: V[] = [];
      const right: V[] = [];
      for (let k = 0; k <= n; k += 1) {
        const t = k / n;
        const p = add(mid, mul(dir, (t - 0.5) * l));
        const halfW = (thick / 2) * ((1 - taper) + taper * Math.sin(Math.PI * t));
        left.push(add(p, mul(normal, halfW)));
        right.push(sub(p, mul(normal, halfW)));
      }
      polygons.push({ points: [...left, ...right.reverse()].map((p) => fromPx(shape, p)), fill: spec.color, role: `slash-${group.side}${i + 1}` });
    }
  }
  return polygons;
}

/** Unit lightning bolt (0..1 box), drawn clockwise. */
const BOLT_SHAPE: Point[] = [
  { x: 0.58, y: 0 }, { x: 0.12, y: 0.56 }, { x: 0.46, y: 0.56 }, { x: 0.3, y: 1 },
  { x: 0.88, y: 0.4 }, { x: 0.54, y: 0.4 }, { x: 0.76, y: 0 },
];

/** Unit V arrow centred on 0,0 (box -0.5..0.5), apex at the bottom. */
const CHEVRON_SHAPE: Point[] = [
  { x: -0.5, y: -0.5 }, { x: 0, y: 0.5 }, { x: 0.5, y: -0.5 },
  { x: 0.18, y: -0.5 }, { x: 0, y: -0.14 }, { x: -0.18, y: -0.5 },
];

/** Symbol height / width when only a size is given. */
const SYMBOL_ASPECT: Record<GraphicSymbol, number> = {
  star: 1, bolt: 1.7, triangle: 1, chevron: 0.6, diamond: 1.4, slash: 0.3, circle: 1,
};

function symbolPoints(symbol: GraphicSymbol, cx: number, cy: number, w: number, h: number, rotDeg: number): V[] {
  let pts: V[];
  switch (symbol) {
    case 'bolt':
      pts = BOLT_SHAPE.map((p) => ({ x: cx + (p.x - 0.5) * w, y: cy + (p.y - 0.5) * h }));
      break;
    case 'triangle':
      // Points toward +x (a tooth whose base is the left edge of the box).
      pts = [{ x: cx - w / 2, y: cy - h / 2 }, { x: cx + w / 2, y: cy }, { x: cx - w / 2, y: cy + h / 2 }];
      break;
    case 'chevron':
      // V arrow pointing down; arm thickness is about a third of the height.
      pts = CHEVRON_SHAPE.map((p) => ({ x: cx + p.x * w, y: cy + p.y * h }));
      break;
    case 'diamond':
      pts = [{ x: cx, y: cy - h / 2 }, { x: cx + w / 2, y: cy }, { x: cx, y: cy + h / 2 }, { x: cx - w / 2, y: cy }];
      break;
    case 'slash':
      // A bar of length w and thickness h; rotation makes it diagonal.
      pts = [{ x: cx - w / 2, y: cy - h / 2 }, { x: cx + w / 2, y: cy - h / 2 }, { x: cx + w / 2, y: cy + h / 2 }, { x: cx - w / 2, y: cy + h / 2 }];
      break;
    case 'circle':
      pts = circlePoints(cx, cy, w / 2, 16).map((p) => ({ x: p.x, y: cy + (p.y - cy) * (h / Math.max(1e-6, w)) }));
      break;
    default: {
      pts = [];
      const outer = w / 2;
      const inner = outer * 0.42;
      for (let k = 0; k < 10; k += 1) {
        const a = -Math.PI / 2 + (Math.PI * k) / 5;
        const r = k % 2 === 0 ? outer : inner;
        pts.push({ x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r });
      }
    }
  }
  // Slash bars: positive rotation rises to the right (screen y points down).
  const deg = symbol === 'slash' ? -rotDeg : rotDeg;
  if (!deg) return pts;
  const r = (deg * Math.PI) / 180;
  return pts.map((p) => ({
    x: cx + (p.x - cx) * Math.cos(r) - (p.y - cy) * Math.sin(r),
    y: cy + (p.x - cx) * Math.sin(r) + (p.y - cy) * Math.cos(r),
  }));
}

/**
 * Stars or lightning bolts placed along the side seams (or anywhere via x).
 * count = symbols in the column, width = symbol size (fraction of region
 * width), y/length = column centre and span, angle = rotation, sides both =
 * mirrored pair, secondaryColor = outline. A single bolt with a long length
 * becomes one tall jagged bolt running down the flank.
 */
function buildSideSymbols(spec: GraphicSpec, shape: RegionShape): GraphicPolygon[] {
  const symbol = spec.symbol || 'star';
  const count = Math.max(1, Math.min(16, spec.count ?? (symbol === 'triangle' ? 8 : 5)));
  if (symbol === 'triangle') return buildSeamTeeth(spec, shape, count);
  const size = (spec.width ?? 0.07) * shape.width;
  const span = (spec.length ?? 0.5) * shape.height;
  const cy = (spec.y ?? 0.62) * shape.height;
  const rot = spec.angle ?? (symbol === 'slash' ? 40 : 0);
  const xs = spec.sides === 'both'
    ? [spec.x ?? 0.07, 1 - (spec.x ?? 0.07)]
    : [spec.sides === 'right' ? 1 - (spec.x ?? 0.07) : spec.x ?? 0.07];
  const outline = spec.secondaryColor && spec.secondaryColor !== spec.color ? spec.secondaryColor : undefined;
  const palette = spec.colors?.length ? spec.colors : [spec.color];
  const polygons: GraphicPolygon[] = [];
  xs.forEach((fx) => {
    const cx = fx * shape.width;
    // Symbols on the right half are the mirror image of the left ones.
    const r = fx > 0.5 ? -rot : rot;
    for (let i = 0; i < count; i += 1) {
      const y = count === 1 ? cy : cy - span / 2 + (span * i) / (count - 1);
      // A lone bolt stretches over the whole span; otherwise symbols stay square-ish.
      const w = size;
      const h = symbol === 'bolt' ? (count === 1 ? span : size * 1.7) : size * SYMBOL_ASPECT[symbol];
      if (outline) {
        const grow = Math.max(shape.width * 0.008, size * 0.12);
        polygons.push({ points: symbolPoints(symbol, cx, y, w + grow * 2, h + grow * 2, r).map((p) => fromPx(shape, p)), fill: outline, role: `${symbol}-outline` });
      }
      polygons.push({ points: symbolPoints(symbol, cx, y, w, h, r).map((p) => fromPx(shape, p)), fill: palette[i % palette.length], role: symbol });
    }
  });
  return polygons;
}

/**
 * Sawtooth teeth along the side seams: triangles whose base sits on the
 * seam and whose tip points into the body. width = tooth depth (fraction of
 * region width), y/length = column centre and span, count = teeth per side
 * (they touch each other), angle tilts the tips (positive = up), colors are
 * cycled for multi-color shards.
 */
function buildSeamTeeth(spec: GraphicSpec, shape: RegionShape, count: number): GraphicPolygon[] {
  const W = shape.width;
  const H = shape.height;
  const depth = (spec.width ?? 0.07) * W;
  const span = spec.length ?? 0.5;
  const top = (spec.y ?? 0.62) - span / 2;
  const pitch = span / count;
  const lift = Math.tan((clampAngle(spec.angle, 60) * Math.PI) / 180) * depth;
  const palette = spec.colors?.length ? spec.colors : [spec.color];
  const sides = spec.sides === 'both' ? ['left', 'right'] as const : [spec.sides === 'right' ? 'right' : 'left'] as const;
  const seamX = (y: number, side: 'left' | 'right') => {
    const e = edgesAt(shape, Math.max(y, shape.armpitY + 0.005));
    return (side === 'left' ? e.left : e.right) * W;
  };
  const polygons: GraphicPolygon[] = [];
  for (const side of sides) {
    const sign = side === 'left' ? 1 : -1;
    for (let i = 0; i < count; i += 1) {
      const ya = top + pitch * i;
      const yb = ya + pitch;
      const ym = (ya + yb) / 2;
      // The base starts just outside the seam so no sliver of base color shows.
      const out = sign * W * 0.012;
      polygons.push({
        points: [
          { x: seamX(ya, side) - out, y: ya * H },
          { x: seamX(ym, side) + sign * depth, y: ym * H - lift },
          { x: seamX(yb, side) - out, y: yb * H },
        ].map((p) => fromPx(shape, p)),
        fill: palette[i % palette.length],
        role: `${side}-tooth`,
      });
    }
  }
  return polygons;
}

/**
 * A horizontal row of small symbols (stars across a chest band, a line of
 * diamonds...). count symbols spread evenly from xStart to xEnd at height y,
 * width = symbol size, curve > 0 arches the row upward in the middle,
 * secondaryColor = outline, colors cycled per symbol.
 */
function buildSymbolRow(spec: GraphicSpec, shape: RegionShape): GraphicPolygon[] {
  const symbol = spec.symbol || 'star';
  const count = Math.max(1, Math.min(16, spec.count ?? 5));
  const size = (spec.width ?? 0.05) * shape.width;
  const x0 = spec.xStart ?? 0.25;
  const x1 = spec.xEnd ?? 0.75;
  const y = spec.y ?? 0.42;
  const curve = spec.curve ?? 0;
  const rot = spec.angle ?? (symbol === 'slash' ? 40 : 0);
  const outline = spec.secondaryColor && spec.secondaryColor !== spec.color ? spec.secondaryColor : undefined;
  const palette = spec.colors?.length ? spec.colors : [spec.color];
  const h = size * SYMBOL_ASPECT[symbol];
  const polygons: GraphicPolygon[] = [];
  for (let i = 0; i < count; i += 1) {
    const fx = count === 1 ? (x0 + x1) / 2 : x0 + ((x1 - x0) * i) / (count - 1);
    const t = (fx - 0.5) / 0.55;
    const cx = fx * shape.width;
    const cy = (y - curve * (1 - t * t)) * shape.height;
    if (outline) {
      const grow = Math.max(shape.width * 0.006, size * 0.12);
      polygons.push({ points: symbolPoints(symbol, cx, cy, size + grow * 2, h + grow * 2, rot).map((p) => fromPx(shape, p)), fill: outline, role: `${symbol}-outline` });
    }
    polygons.push({ points: symbolPoints(symbol, cx, cy, size, h, rot).map((p) => fromPx(shape, p)), fill: palette[i % palette.length], role: symbol });
  }
  return polygons;
}

/**
 * Parallel lines running down along the side seams (racing stripes,
 * multi-line piping). count lines per side, width = line thickness, gap =
 * space between lines, x = inset of the first line from the seam (all
 * fractions of region width). The lines follow the real seam curve from
 * startAt (armpit/chest/waist) to the hem. colors are listed from the seam
 * inward; without colors, color and secondaryColor alternate.
 */
function buildSideStripes(spec: GraphicSpec, shape: RegionShape): GraphicPolygon[] {
  const count = Math.max(1, Math.min(6, spec.count ?? (spec.colors?.length || 2)));
  const thick = spec.width ?? 0.014;
  const gap = spec.gap ?? 0.012;
  const inset = spec.x ?? 0.02;
  const startAt = spec.startAt || 'armpit';
  const y0 = startAt === 'waist'
    ? shape.anchors['left-waist'].y
    : startAt === 'chest'
      ? shape.anchors['left-chest'].y
      : shape.armpitY - 0.015;
  const palette = spec.colors?.length ? spec.colors : spec.secondaryColor ? [spec.color, spec.secondaryColor] : [spec.color];
  const steps = 10;
  const ys: number[] = [];
  for (let i = 0; i <= steps; i += 1) ys.push(y0 + ((1.02 - y0) * i) / steps);
  const seamAt = (y: number) => edgesAt(shape, Math.max(y, shape.armpitY + 0.005));
  const sides = spec.sides === 'left' ? ['left'] as const : spec.sides === 'right' ? ['right'] as const : ['left', 'right'] as const;
  const polygons: GraphicPolygon[] = [];
  for (const side of sides) {
    const sign = side === 'left' ? 1 : -1;
    for (let i = 0; i < count; i += 1) {
      const a = inset + i * (thick + gap);
      const b = a + thick;
      const outer = ys.map((y) => ({ x: (side === 'left' ? seamAt(y).left : seamAt(y).right) + sign * a, y }));
      const inner = ys.map((y) => ({ x: (side === 'left' ? seamAt(y).left : seamAt(y).right) + sign * b, y })).reverse();
      polygons.push({ points: [...outer, ...inner], fill: palette[i % palette.length], role: `${side}-stripe-${i + 1}` });
    }
  }
  return polygons;
}

// ---------------------------------------------------------------------------
// Lower-garment primitives (leg pieces with a template seam line)
// ---------------------------------------------------------------------------

/** x of the outer side seam at height y (linear along the template polyline, extrapolated at the ends). */
export function seamXAt(shape: RegionShape, y: number): number {
  const line = shape.seamLine;
  if (!line || line.length < 2) {
    throw new Error(`Region ${shape.id} has no outer side seam; seam-stripes / seam-panel only work on pant templates.`);
  }
  let i = 0;
  while (i < line.length - 2 && y > line[i + 1].y) i += 1;
  const a = line[i];
  const b = line[i + 1];
  const t = (y - a.y) / ((b.y - a.y) || 1e-9);
  return a.x + (b.x - a.x) * t;
}

/** Start of a seam graphic; 0 means "from the waistband", drawn from above the top so the clip gives the edge. */
function seamStartY(spec: GraphicSpec): number {
  const y = spec.y ?? 0;
  return y <= 0.001 ? -0.04 : y;
}

/** Width multiplier along a seam graphic: taper toward the hem and an optional pointed top (cut angled). */
function seamScale(spec: GraphicSpec, y: number, y0: number): number {
  const t = Math.max(0, Math.min(1, (y - y0) / (1.02 - y0)));
  let s = 1 + (spec.taper ?? 0) * t;
  if (spec.cut === 'angled') s *= Math.min(1, Math.max(0.02, (y - y0) / 0.09));
  return Math.max(0.02, s);
}

/**
 * seam-stripes: 1-6 parallel lines running down the outer side seam of each
 * leg (classic shorts side stripes / piping). The group is centred on the
 * seam: count lines of `width`, `gap` apart; colors cycle (or color +
 * secondaryColor alternate). y = start height, taper widens toward the hem,
 * cut angled gives pointed tips at the top.
 */
function buildSeamStripes(spec: GraphicSpec, shape: RegionShape): GraphicPolygon[] {
  const count = Math.max(1, Math.min(6, spec.count ?? (spec.colors?.length || 2)));
  const thick = spec.width ?? 0.012;
  const gap = spec.gap ?? 0.006;
  const palette = spec.colors?.length ? spec.colors : spec.secondaryColor ? [spec.color, spec.secondaryColor] : [spec.color];
  const y0 = seamStartY(spec);
  const steps = 12;
  const ys: number[] = [];
  for (let i = 0; i <= steps; i += 1) ys.push(y0 + ((1.03 - y0) * i) / steps);
  const total = count * thick + (count - 1) * gap;
  const polygons: GraphicPolygon[] = [];
  for (let i = 0; i < count; i += 1) {
    const a = -total / 2 + i * (thick + gap);
    const b = a + thick;
    const left = ys.map((y) => ({ x: seamXAt(shape, y) + a * seamScale(spec, y, y0), y }));
    const right = ys.map((y) => ({ x: seamXAt(shape, y) + b * seamScale(spec, y, y0), y })).reverse();
    polygons.push({ points: [...left, ...right], fill: palette[i % palette.length], role: `seam-stripe-${i + 1}` });
  }
  return polygons;
}

/**
 * seam-panel: a wide contrast panel centred on the outer side seam (side
 * insert of basketball shorts). width = total panel width, taper / panelShape
 * (straight, flare, bow, crescent, hourglass) / curve shape it like
 * side-panel, cut angled = pointed top, colors (2-5) blend top -> hem,
 * secondaryColor + accentLines 1-2 add piping on both edges (edgeWidth).
 */
function buildSeamPanel(spec: GraphicSpec, shape: RegionShape): GraphicPolygon[] {
  const y0 = seamStartY(spec);
  const wTop = spec.width ?? 0.12;
  const panelShape = spec.panelShape || 'straight';
  const taper = spec.taper !== undefined ? spec.taper : panelShape === 'flare' ? 0.8 : panelShape === 'crescent' ? -0.6 : 0;
  const wBottom = Math.max(0.01, wTop * (1 + taper));
  const bend = spec.curve ?? (panelShape === 'bow' ? 0.04 : panelShape === 'crescent' ? 0.02 : panelShape === 'hourglass' ? -0.03 : 0);
  const widthAt = (y: number) => {
    const t = Math.max(0, Math.min(1, (y - y0) / (1.03 - y0)));
    const along = panelShape === 'flare' ? t * t : panelShape === 'crescent' ? 1 - (1 - t) * (1 - t) : t;
    let w = wTop + (wBottom - wTop) * along + bend * Math.sin(Math.PI * t);
    if (spec.cut === 'angled') w *= Math.min(1, Math.max(0.02, (y - y0) / 0.12));
    return Math.max(0.004, Math.min(0.5, w));
  };
  const steps = 12;
  const ys: number[] = [];
  for (let i = 0; i <= steps; i += 1) ys.push(y0 + ((1.03 - y0) * i) / steps);
  const edge = (sign: 1 | -1, extra: number) => ys.map((y) => ({ x: seamXAt(shape, y) + sign * (widthAt(y) / 2 + extra), y }));

  const polygons: GraphicPolygon[] = [];
  if (isJaggedPanelEdge(spec)) {
    // Teeth / flames / brush strokes on both edges, mirrored around the seam;
    // sliced so each polygon stays under the 32-point limit.
    const profile = panelEdgeProfile(spec);
    const span = 1.03 - y0;
    const breaks = [...profile.map((p) => y0 + p.t * span), ...ys];
    const at = (y: number, sign: 1 | -1, extra: number) => ({
      x: seamXAt(shape, y) + sign * (widthAt(y) / 2 + edgeOffsetAt(profile, (y - y0) / span) + extra),
      y,
    });
    const line = (ya: number, yb: number, sign: 1 | -1, extra: number) =>
      [ya, ...breaks.filter((y) => y > ya + 1e-6 && y < yb - 1e-6).sort((p, q) => p - q), yb].map((y) => at(y, sign, extra));
    const multi = Boolean(spec.colors && spec.colors.length >= 2);
    const slices = multi ? 16 : 8;
    const lines = spec.accentLines ?? (spec.secondaryColor ? 1 : 0);
    const thick = spec.edgeWidth ?? 0.01;
    for (let k = 0; k < slices; k += 1) {
      const ya = y0 + (span * k) / slices;
      const yb = y0 + (span * (k + 1)) / slices + 0.002;
      polygons.push({ points: [...line(ya, yb, -1, 0), ...line(ya, yb, 1, 0).reverse()], fill: multi ? blendStops(spec.colors!, (k + 0.5) / slices) : spec.color, role: 'seam-panel' });
      for (let n = 0; n < Math.min(2, lines); n += 1) {
        const offset = n * thick * 2.6;
        for (const sign of [-1, 1] as const) {
          polygons.push({ points: [...line(ya, yb, sign, offset), ...line(ya, yb, sign, offset + thick).reverse()], fill: spec.secondaryColor || spec.color, role: `seam-panel-edge-${n + 1}` });
        }
      }
    }
    return polygons;
  }
  if (spec.colors && spec.colors.length >= 2) {
    const slices = 16;
    for (let k = 0; k < slices; k += 1) {
      const ya = y0 + ((1.03 - y0) * k) / slices;
      const yb = y0 + ((1.03 - y0) * (k + 1)) / slices + 0.002;
      const at = (y: number, sign: number) => ({ x: seamXAt(shape, y) + sign * widthAt(y) / 2, y });
      polygons.push({ points: [at(ya, -1), at(yb, -1), at(yb, 1), at(ya, 1)], fill: blendStops(spec.colors, (k + 0.5) / slices), role: 'seam-panel' });
    }
  } else {
    polygons.push({ points: [...edge(-1, 0), ...edge(1, 0).reverse()], fill: spec.color, role: 'seam-panel' });
  }

  const lines = spec.accentLines ?? (spec.secondaryColor ? 1 : 0);
  const thick = spec.edgeWidth ?? 0.01;
  for (let n = 0; n < Math.min(2, lines); n += 1) {
    const offset = n * thick * 2.6;
    for (const sign of [-1, 1] as const) {
      polygons.push({
        points: [...edge(sign, offset), ...edge(sign, offset + thick).reverse()],
        fill: spec.secondaryColor || spec.color,
        role: `seam-panel-edge-${n + 1}`,
      });
    }
  }
  return polygons;
}

/** Top-most outline crossing at column x (region-normalized), or null when the column misses the region. */
function topEdgeAt(shape: RegionShape, x: number): number | null {
  let top: number | null = null;
  const o = shape.outline;
  for (let i = 0; i < o.length - 1; i += 1) {
    const p = o[i];
    const q = o[i + 1];
    if (Number.isNaN(p.x) || Number.isNaN(q.x)) continue;
    if ((p.x <= x && q.x > x) || (q.x <= x && p.x > x)) {
      const y = p.y + ((x - p.x) / (q.x - p.x)) * (q.y - p.y);
      if (top === null || y < top) top = y;
    }
  }
  return top;
}

/**
 * waistband: 1-3 bands following the top (waist) edge of each leg piece.
 * height = band height, gap between bands, colors one per band (else color /
 * secondaryColor alternate). The first band sits flush on the waist edge.
 */
function buildWaistband(spec: GraphicSpec, shape: RegionShape): GraphicPolygon[] {
  const count = Math.max(1, Math.min(3, spec.count ?? 1));
  const height = spec.height ?? 0.06;
  const gap = spec.gap ?? 0.015;
  const palette = spec.colors?.length ? spec.colors : spec.secondaryColor ? [spec.color, spec.secondaryColor] : [spec.color];
  // Columns that reach the waist edge; the leg flares far below it at the crotch curves.
  const probes: Array<{ x: number; y: number }> = [];
  for (let i = 0; i <= 80; i += 1) {
    const x = i / 80;
    const y = topEdgeAt(shape, x);
    if (y !== null) probes.push({ x, y });
  }
  if (!probes.length) return [];
  const minTop = Math.min(...probes.map((p) => p.y));
  const waist = probes.filter((p) => p.y <= minTop + 0.2);
  const xL = Math.max(0, waist[0].x - 0.03);
  const xR = Math.min(1, waist[waist.length - 1].x + 0.03);
  const steps = 13;
  const xs: number[] = [];
  for (let i = 0; i <= steps; i += 1) xs.push(xL + ((xR - xL) * i) / steps);
  const clampTop = (x: number) => {
    const y = topEdgeAt(shape, Math.min(waist[waist.length - 1].x, Math.max(waist[0].x, x)));
    return y === null || y > minTop + 0.2 ? minTop : y;
  };
  const polygons: GraphicPolygon[] = [];
  for (let i = 0; i < count; i += 1) {
    const a = i * (height + gap);
    const b = a + height;
    // The band touching the waist extends above it; the region clip gives a clean edge.
    const upper = xs.map((x) => ({ x, y: clampTop(x) + (i === 0 ? -0.05 : a) }));
    const lower = xs.map((x) => ({ x, y: clampTop(x) + b })).reverse();
    polygons.push({ points: [...upper, ...lower], fill: palette[i % palette.length], role: `waistband-${i + 1}` });
  }
  return polygons;
}

/**
 * leg-sash: one straight diagonal band crossing the leg through the outer
 * side seam at height y (default 0.55); on the worn shorts it wraps from the
 * front around the side to the back. angle 10-60 (default 25, positive
 * rises to the right; the mirrored leg flips it), width = band thickness
 * (fraction of region width, default 0.1), secondaryColor = thin piping on
 * both edges.
 */
function buildLegSash(spec: GraphicSpec, shape: RegionShape): GraphicPolygon[] {
  const y = spec.y ?? 0.55;
  const raw = spec.angle ?? 25;
  const deg = Math.sign(raw || 1) * Math.min(60, Math.max(10, Math.abs(raw)));
  const rad = (deg * Math.PI) / 180;
  const centre = { x: seamXAt(shape, y) * shape.width, y: y * shape.height };
  const dir = { x: Math.cos(rad), y: -Math.sin(rad) };
  const reach = Math.hypot(shape.width, shape.height) * 1.1;
  const a = sub(centre, mul(dir, reach));
  const b = add(centre, mul(dir, reach));
  const half = ((spec.width ?? 0.1) * shape.width) / 2;
  const polygons: GraphicPolygon[] = [{ points: band(a, b, half, half).map((p) => fromPx(shape, p)), fill: spec.color, role: 'leg-sash' }];
  if (spec.secondaryColor) {
    const n = unit({ x: -dir.y, y: dir.x });
    const line = Math.max(shape.width * 0.006, half * 0.15);
    for (const side of [1, -1]) {
      const offset = mul(n, side * (half + line * 1.6));
      polygons.push({
        points: band(add(a, offset), add(b, offset), line / 2, line / 2).map((p) => fromPx(shape, p)),
        fill: spec.secondaryColor,
        role: 'leg-sash-piping',
      });
    }
  }
  return polygons;
}

/**
 * leg-chevron: 1-3 V bands centred on the outer side seam (apex on the seam
 * at height y, default 0.55), direction down/up, angle 8-40 arm angle,
 * width = band thickness, gap, secondaryColor = one thin accent V.
 */
function buildLegChevron(spec: GraphicSpec, shape: RegionShape): GraphicPolygon[] {
  const count = Math.min(3, spec.count ?? 1);
  const thick = (spec.width ?? 0.04) * shape.width;
  const gap = (spec.gap ?? 0.02) * shape.height;
  const rad = (Math.min(40, Math.max(8, Math.abs(spec.angle ?? 22))) * Math.PI) / 180;
  const sign = spec.direction === 'up' ? -1 : 1;
  const apexY = (spec.y ?? 0.55) * shape.height;
  const cx = seamXAt(shape, spec.y ?? 0.55) * shape.width;
  const reach = shape.width * 1.1; // past both crotch edges; the outline clips it
  const rise = Math.tan(rad) * reach;
  const vThick = thick / Math.cos(rad);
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
    polygons.push({ points: vBand(ay, vThick).map((p) => fromPx(shape, p)), fill: spec.color, role: 'leg-chevron' });
  }
  if (spec.secondaryColor) {
    const lineT = Math.max(shape.width * 0.006, thick * 0.25) / Math.cos(rad);
    const lineGap = Math.max(shape.height * 0.008, vThick * 0.35);
    polygons.push({
      points: vBand(apexY + sign * (lineGap + lineT), lineT).map((p) => fromPx(shape, p)),
      fill: spec.secondaryColor,
      role: 'leg-chevron-accent',
    });
  }
  return polygons;
}

/**
 * seam-symbols: a column of small motifs running down the outer side seam
 * (stars, bolts, triangles, chevrons, diamonds, slashes, circles), centred
 * on it. count 1-16, width = symbol size (default 0.06), y / length =
 * column centre and span (defaults 0.55 / 0.6), angle rotates them (slash
 * default 40), colors cycle, secondaryColor = outline.
 */
function buildSeamSymbols(spec: GraphicSpec, shape: RegionShape): GraphicPolygon[] {
  const symbol = spec.symbol || 'star';
  const count = Math.max(1, Math.min(16, spec.count ?? 5));
  const size = (spec.width ?? 0.06) * shape.width;
  const centreY = spec.y ?? 0.55;
  const span = spec.length ?? 0.6;
  const rot = spec.angle ?? (symbol === 'slash' ? 40 : symbol === 'triangle' ? 90 : 0);
  const outline = spec.secondaryColor && spec.secondaryColor !== spec.color ? spec.secondaryColor : undefined;
  const palette = spec.colors?.length ? spec.colors : [spec.color];
  const polygons: GraphicPolygon[] = [];
  // direction 'up' flips the symbols vertically (a bolt shooting up from the hem).
  const flip = spec.direction === 'up' ? -1 : 1;
  for (let i = 0; i < count; i += 1) {
    const fy = count === 1 ? centreY : centreY - span / 2 + (span * i) / (count - 1);
    const cx = seamXAt(shape, fy) * shape.width;
    const cy = fy * shape.height;
    const w = size;
    const h = symbol === 'bolt' ? (count === 1 ? span * shape.height : size * 1.7) : size * SYMBOL_ASPECT[symbol];
    if (outline) {
      const grow = Math.max(shape.width * 0.008, size * 0.12);
      polygons.push({ points: symbolPoints(symbol, cx, cy, w + grow * 2, (h + grow * 2) * flip, rot).map((p) => fromPx(shape, p)), fill: outline, role: `${symbol}-outline` });
    }
    polygons.push({ points: symbolPoints(symbol, cx, cy, w, h * flip, rot).map((p) => fromPx(shape, p)), fill: palette[i % palette.length], role: symbol });
  }
  return polygons;
}

// ---------------------------------------------------------------------------
// Dividing edges (color-split, shoulder-yoke, chest-band)
// ---------------------------------------------------------------------------

type EdgeFrame = ReturnType<typeof edgeFrame>;

/** A point of an edge: s = 0..1 along the edge, d = px away from the frame's solid edge. */
interface EdgeSample { s: number; d: number }

const EDGE_S0 = -0.1;
const EDGE_S1 = 1.1;

function framePoint(frame: EdgeFrame, s: number, d: number): V {
  return add(add(frame.origin, mul(frame.perp, (s - 0.5) * frame.across)), mul(frame.axis, d));
}

/**
 * Edge frame whose s = 0.5 line passes through `through` (px) at any tilt,
 * and whose s range is long enough to span the region when tilted.
 * Returns the frame and the distance of `through` from the solid edge.
 */
function centredFrame(shape: RegionShape, solidEdge: GraphicSpec['solidEdge'], angleDeg: number, through: V): { frame: EdgeFrame; distance: number } {
  const frame = edgeFrame(shape, solidEdge, angleDeg);
  const rel = sub(through, frame.origin);
  const shift = rel.x * frame.perp.x + rel.y * frame.perp.y;
  const distance = rel.x * frame.axis.x + rel.y * frame.axis.y;
  const tilt = Math.max(0.5, Math.cos((angleDeg * Math.PI) / 180));
  return { frame: { ...frame, origin: add(frame.origin, mul(frame.perp, shift)), across: frame.across / tilt }, distance };
}

function interpEdge(samples: EdgeSample[], s: number): number {
  if (s <= samples[0].s) return samples[0].d;
  for (let i = 1; i < samples.length; i += 1) {
    if (s <= samples[i].s) {
      const a = samples[i - 1];
      const b = samples[i];
      return a.d + ((b.d - a.d) * (s - a.s)) / (b.s - a.s || 1);
    }
  }
  return samples[samples.length - 1].d;
}

/**
 * Offsets of an edge profile (px, positive = away from the solid side).
 * curve drives arc/v, amplitude + count drive wave/zigzag/torn; scale is the
 * region size the fractions refer to.
 */
function edgeProfile(
  edge: EdgeShape,
  opts: { curve: number; amplitude: number; count: number; seed: number; scale: number },
): EdgeSample[] {
  const { curve, amplitude, count, scale } = opts;
  const out: EdgeSample[] = [];
  switch (edge) {
    case 'arc':
    case 'v': {
      const n = 16; // s = 0.5 is a sample, so the V keeps a sharp apex
      for (let i = 0; i <= n; i += 1) {
        const s = EDGE_S0 + ((EDGE_S1 - EDGE_S0) * i) / n;
        const t = (s - 0.5) / 0.55;
        out.push({ s, d: curve * scale * (edge === 'v' ? 1 - Math.abs(t) : 1 - t * t) });
      }
      break;
    }
    case 'wave': {
      const n = Math.max(16, Math.ceil(count * 14));
      for (let i = 0; i <= n; i += 1) {
        const s = EDGE_S0 + ((EDGE_S1 - EDGE_S0) * i) / n;
        out.push({ s, d: amplitude * scale * Math.sin(Math.PI * 2 * count * s) });
      }
      break;
    }
    case 'zigzag': {
      // Exact vertices only: teeth stay perfectly sharp.
      const step = 1 / (2 * count);
      for (let k = Math.floor(EDGE_S0 / step); k * step <= EDGE_S1 + 1e-9; k += 1) {
        out.push({ s: k * step, d: (Math.abs(k) % 2 === 0 ? -1 : 1) * amplitude * scale });
      }
      break;
    }
    case 'torn': {
      // Ragged brush / torn-paper edge: jitter plus a few deeper notches.
      const rand = seededRandom(opts.seed);
      const n = 44;
      let prev = 0;
      for (let i = 0; i <= n; i += 1) {
        const s = EDGE_S0 + ((EDGE_S1 - EDGE_S0) * i) / n;
        const r = rand() * 2 - 1;
        const notch = rand() < 0.14 ? (0.6 + rand() * 0.8) * (rand() < 0.5 ? -1 : 1) : 0;
        out.push({ s, d: amplitude * scale * (0.6 * r + 0.4 * prev + notch) });
        prev = r;
      }
      break;
    }
    default:
      out.push({ s: EDGE_S0, d: 0 }, { s: EDGE_S1, d: 0 });
  }
  return out;
}

/** Segments per polygon slice: 2 x 11 points stays well under the 32-point limit after clipping. */
const RIBBON_SLICE_SEGMENTS = 10;

/**
 * Area between two edges of a frame, cut into slices so every polygon stays
 * under the 32-point limit. Slices overlap a hair so no seam shows.
 */
function frameRibbon(shape: RegionShape, frame: EdgeFrame, near: EdgeSample[], far: EdgeSample[], fill: string, role: string): GraphicPolygon[] {
  const ss = Array.from(new Set([...near, ...far].map((p) => Math.round(p.s * 1e6) / 1e6))).sort((a, b) => a - b);
  const polygons: GraphicPolygon[] = [];
  for (let i = 0; i < ss.length - 1; i += RIBBON_SLICE_SEGMENTS) {
    const last = Math.min(ss.length - 1, i + RIBBON_SLICE_SEGMENTS);
    const chunk = ss.slice(i, last + 1);
    if (i > 0) chunk[0] -= 0.002;
    if (last < ss.length - 1) chunk[chunk.length - 1] += 0.002;
    const a = chunk.map((s) => framePoint(frame, s, interpEdge(far, s)));
    const b = [...chunk].reverse().map((s) => framePoint(frame, s, interpEdge(near, s)));
    polygons.push({ points: [...a, ...b].map((p) => fromPx(shape, p)), fill, role });
  }
  return polygons;
}

/**
 * Two-tone body split: everything on the solidEdge side of a dividing line
 * gets `color` (white top / navy bottom, half-and-half bodies, a dark lower
 * body with flames or streaks shooting up...).
 * - y (solidEdge top/bottom) or x (left/right) = position of the line;
 * - angle tilts it (positive rises to the right for top/bottom splits);
 * - edgeShape: flat | arc | v (curve, >0 bulges into the other color) |
 *   wave | zigzag | torn (amplitude, count = waves / teeth) |
 *   spikes (count spikes up to `length` long, random heights; seed);
 * - colors = thin stripes following the edge (edgeWidth thick, gap apart),
 *   or secondaryColor + accentLines 1-2 for trim lines.
 */
function buildColorSplit(spec: GraphicSpec, shape: RegionShape): GraphicPolygon[] {
  const solidEdge = spec.solidEdge || 'bottom';
  const horizontal = solidEdge === 'top' || solidEdge === 'bottom';
  const angle = clampAngle(spec.angle);
  const position = horizontal ? spec.y ?? 0.55 : spec.x ?? 0.5;
  const through = horizontal ? { x: shape.width / 2, y: position * shape.height } : { x: position * shape.width, y: shape.height / 2 };
  const { frame, distance: boundary } = centredFrame(shape, solidEdge, horizontal ? -angle : angle, through);
  const scale = frame.full;
  const edge = spec.edgeShape || 'flat';
  const seed = spec.seed ?? hashString(spec.id);
  const count = Math.max(1, Math.min(40, spec.count ?? (edge === 'wave' ? 2 : edge === 'zigzag' ? 8 : 18)));
  const amplitude = spec.amplitude ?? (edge === 'wave' ? 0.035 : edge === 'zigzag' ? 0.03 : 0.02);
  const base = edge === 'spikes' ? (spec.curve ? 'arc' : 'flat') : edge;
  const profile = edgeProfile(base, { curve: spec.curve ?? (base === 'arc' || base === 'v' ? 0.08 : 0), amplitude, count, seed, scale });
  const line = (extra: number) => profile.map((p) => ({ s: p.s, d: boundary + p.d + extra }));
  // Reach past the solid edge far enough to cover its corners when tilted.
  const outside = -(0.1 * frame.full + frame.across * Math.abs(Math.sin((angle * Math.PI) / 180)) * 0.6);
  const polygons = frameRibbon(shape, frame, [{ s: EDGE_S0, d: outside }, { s: EDGE_S1, d: outside }], line(0), spec.color, 'split');

  const accent = spec.accentLines ?? (spec.secondaryColor ? 1 : 0);
  const stripeColors = spec.colors?.length
    ? spec.colors
    : accent > 0 ? new Array(Math.min(2, accent)).fill(spec.secondaryColor || spec.color) : [];
  if (stripeColors.length) {
    const thickness = (spec.edgeWidth ?? 0.014) * scale;
    const gap = (spec.gap ?? (spec.colors?.length ? 0 : 0.012)) * scale;
    let offset = gap;
    stripeColors.forEach((fill, i) => {
      // Touching stripes overlap their neighbour slightly so no gap shows.
      const start = gap === 0 && i > 0 ? offset - 0.002 * scale : offset;
      polygons.push(...frameRibbon(shape, frame, line(start), line(offset + thickness), fill, 'split-stripe'));
      offset += thickness + gap;
    });
  }

  if (edge === 'spikes') {
    const rand = seededRandom(seed + 17);
    const longest = (spec.length ?? 0.18) * scale;
    const pitch = 1 / count;
    const baseAt = (s: number) => boundary + interpEdge(profile, s) - 0.004 * scale;
    for (let i = 0; i < count; i += 1) {
      const centre = (i + 0.5) * pitch + (rand() - 0.5) * pitch * 0.6;
      const half = pitch * (0.3 + rand() * 0.35);
      const height = longest * (0.3 + rand() * 0.7);
      const lean = (rand() - 0.5) * pitch * 0.8;
      polygons.push({
        points: [
          framePoint(frame, centre - half, baseAt(centre - half)),
          framePoint(frame, centre + lean, baseAt(centre) + height),
          framePoint(frame, centre + half, baseAt(centre + half)),
        ].map((p) => fromPx(shape, p)),
        fill: spec.color,
        role: 'spike',
      });
    }
  }
  return polygons;
}

/**
 * Chest band(s) beyond a single plain stripe: count stacked stripes (colors
 * per stripe, gap apart, first one centred on y), optional tilt (angle),
 * arch (curve) and wavy / zigzag / v centre line or torn brush edges.
 */
function buildChestBandStack(spec: GraphicSpec, shape: RegionShape): GraphicPolygon[] {
  const H = shape.height;
  const { frame, distance: y } = centredFrame(shape, 'top', -clampAngle(spec.angle), {
    x: shape.width / 2,
    y: (spec.y ?? Math.min(0.5, shape.armpitY + 0.02)) * H,
  });
  const palette = spec.colors?.length ? spec.colors : [spec.color];
  const count = Math.max(1, Math.min(5, spec.count ?? palette.length));
  const height = (spec.height ?? 0.045) * H;
  const gap = (spec.gap ?? (count > 1 ? 0.012 : 0)) * H;
  const edge = spec.edgeShape || 'flat';
  const seed = spec.seed ?? hashString(spec.id);
  const amplitude = spec.amplitude ?? (edge === 'wave' ? 0.03 : edge === 'zigzag' ? 0.025 : 0.012);
  // Arch: the middle sits higher (smaller distance from the top edge).
  const arch = edgeProfile(edge === 'v' ? 'v' : 'arc', { curve: -(spec.curve ?? (edge === 'v' ? 0.08 : 0.04)), amplitude: 0, count: 1, seed, scale: H });
  const wiggle = edge === 'wave' || edge === 'zigzag'
    ? edgeProfile(edge, { curve: 0, amplitude, count: edge === 'wave' ? 2 : 10, seed, scale: H })
    : [{ s: EDGE_S0, d: 0 }, { s: EDGE_S1, d: 0 }];
  const rough = (k: number) => (edge === 'torn' ? edgeProfile('torn', { curve: 0, amplitude, count: 1, seed: seed + k, scale: H }) : null);
  const grid = new Set<number>();
  for (const p of [...arch, ...wiggle]) grid.add(Math.round(p.s * 1e6) / 1e6);
  for (let i = 0; i <= 16; i += 1) grid.add(Math.round((EDGE_S0 + ((EDGE_S1 - EDGE_S0) * i) / 16) * 1e6) / 1e6);
  const centre = (s: number) => y + interpEdge(arch, s) + interpEdge(wiggle, s);
  const edgeLine = (offset: number, jitter: EdgeSample[] | null): EdgeSample[] => {
    const ss = new Set(grid);
    if (jitter) jitter.forEach((p) => ss.add(Math.round(p.s * 1e6) / 1e6));
    return [...ss].sort((a, b) => a - b).map((s) => ({ s, d: centre(s) + offset + (jitter ? interpEdge(jitter, s) : 0) }));
  };
  const polygons: GraphicPolygon[] = [];
  for (let i = 0; i < count; i += 1) {
    const mid = i * (height + gap);
    polygons.push(...frameRibbon(shape, frame, edgeLine(mid - height / 2, rough(2 * i)), edgeLine(mid + height / 2, rough(2 * i + 1)), palette[i % palette.length], 'band'));
  }
  const lines = spec.accentLines ?? (spec.secondaryColor ? 1 : 0);
  if (lines > 0) {
    const t = Math.max(0.008 * H, height * 0.22);
    const g = Math.max(0.006 * H, height * 0.18);
    const accent = spec.secondaryColor || spec.color;
    const bottom = (count - 1) * (height + gap) + height / 2;
    polygons.push(...frameRibbon(shape, frame, edgeLine(bottom + g, null), edgeLine(bottom + g + t, null), accent, 'band-accent'));
    if (lines > 1) polygons.push(...frameRibbon(shape, frame, edgeLine(-height / 2 - g - t, null), edgeLine(-height / 2 - g, null), accent, 'band-accent'));
  }
  return polygons;
}

const DEFAULT_Z: Record<GraphicPrimitive, number> = {
  'gradient-fade': 0,
  pinstripes: 1,
  halftone: 1,
  'side-panel': 2,
  'side-shards': 2,
  'flank-sweep': 2,
  'hem-band': 3,
  'shoulder-yoke': 2,
  chevron: 4,
  sash: 4,
  'chest-band': 3,
  'slash-strokes': 4,
  'side-symbols': 4,
  'geometric-mosaic': 1,
  // A body split is a base color block: textures, panels and bands sit on it.
  'color-split': 0,
  'side-stripes': 3,
  'symbol-row': 4,
  'stripe-fade': 1,
  'wave-lines': 1,
  'scale-pattern': 1,
  sunburst: 1,
  'ornament-band': 3,
  'paint-band': 3,
  'seam-panel': 2,
  'seam-stripes': 3,
  waistband: 3,
  'leg-sash': 4,
  'leg-chevron': 4,
  'seam-symbols': 4,
};

const BUILDERS: Record<GraphicPrimitive, (spec: GraphicSpec, shape: RegionShape) => GraphicPolygon[]> = {
  sash: buildSash,
  pinstripes: buildPinstripes,
  'side-panel': buildSidePanels,
  'side-shards': buildSideShards,
  'flank-sweep': buildFlankSweep,
  'hem-band': buildHemBands,
  chevron: buildChevrons,
  'shoulder-yoke': buildShoulderYoke,
  'gradient-fade': buildGradientFade,
  halftone: buildHalftone,
  'chest-band': buildChestBand,
  'slash-strokes': buildSlashStrokes,
  'side-symbols': buildSideSymbols,
  'geometric-mosaic': buildGeometricMosaic,
  'color-split': buildColorSplit,
  'side-stripes': buildSideStripes,
  'symbol-row': buildSymbolRow,
  'stripe-fade': buildStripeFade,
  // Drawn as SVG strokes / circles; no polygons (textures, judged by contrast).
  'wave-lines': () => [],
  'scale-pattern': () => [],
  sunburst: buildSunburst,
  'ornament-band': buildOrnamentBand,
  'paint-band': buildPaintBand,
  'seam-stripes': buildSeamStripes,
  'seam-panel': buildSeamPanel,
  waistband: buildWaistband,
  'leg-sash': buildLegSash,
  'leg-chevron': buildLegChevron,
  'seam-symbols': buildSeamSymbols,
};

export function buildGraphicPolygons(spec: GraphicSpec, shape: RegionShape): GraphicPolygon[] {
  const raw = BUILDERS[spec.primitive](spec, shape);
  return raw.flatMap((polygon) => {
    if ((polygon.opacity ?? 1) * (spec.opacity ?? 1) < 0.03) return [];
    const points = finalizePolygon(polygon.points);
    return points ? [{ ...polygon, points }] : [];
  });
}

/** Primitives that always ship as one SVG layer (hundreds of motifs). */
const ALWAYS_PACKED: GraphicPrimitive[] = ['halftone', 'geometric-mosaic', 'ornament-band', 'paint-band'];
/**
 * Primitives packed into one SVG layer once they produce many polygons: the
 * document caps overlays at 200 (a medallion side panel on front + back was
 * 140 loose polygons).
 */
const PACKED_WHEN_LARGE: GraphicPrimitive[] = ['color-split', 'symbol-row', 'side-panel', 'side-shards', 'flank-sweep', 'side-symbols', 'side-stripes', 'shoulder-yoke', 'chest-band', 'seam-panel', 'seam-stripes', 'seam-symbols', 'stripe-fade', 'sunburst'];
const MAX_LOOSE_POLYGONS = 12;
/** Sliced primitives whose slices overlap: translucent ones must be one layer. */
const SLICED: GraphicPrimitive[] = ['color-split', 'shoulder-yoke', 'chest-band', 'seam-panel'];

/** Several polygons as one full-region SVG overlay (per-polygon fill and opacity). */
function svgLayerOverlay(spec: GraphicSpec, shape: RegionShape, polygons: GraphicPolygon[], suffix: string, zIndex: number, opacity: number): GraphicOverlay {
  const w = Math.max(1, Math.round(shape.width));
  const h = Math.max(1, Math.round(shape.height));
  const pts = (p: GraphicPolygon) => p.points.map((pt) => `${(pt.x * w).toFixed(1)},${(pt.y * h).toFixed(1)}`).join(' ');
  const uniform = new Set(polygons.map((p) => p.fill)).size === 1 && polygons.every((p) => (p.opacity ?? 1) >= 0.999);
  const body = uniform
    ? `<g fill="${polygons[0].fill}">${polygons.map((p) => `<polygon points="${pts(p)}"/>`).join('')}</g>`
    : polygons.map((p) => {
      const alpha = p.opacity ?? 1;
      return `<polygon points="${pts(p)}" fill="${p.fill}"${alpha < 0.999 ? ` fill-opacity="${alpha.toFixed(3)}"` : ''}/>`;
    }).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">${svgFrameRect(w, h)}${body}</svg>`;
  return {
    id: `${spec.id}-${suffix}1`,
    groupId: spec.id,
    type: 'svg' as const,
    regionId: shape.id,
    asset: { url: `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`, mimeType: 'image/svg+xml' as const },
    position: { x: 0, y: 0, width: 1, height: 1 },
    rotation: 0,
    opacity,
    zIndex,
  };
}

/** Overlays for one region. Ids: `${spec.id}-${suffix}${n}`; all share groupId = spec.id. */
export function buildGraphicOverlays(spec: GraphicSpec, shape: RegionShape, suffix = ''): GraphicOverlay[] {
  const zIndex = spec.zIndex ?? DEFAULT_Z[spec.primitive];
  const polygons = buildGraphicPolygons(spec, shape);
  const opacity = Math.round((spec.opacity ?? 1) * 1000) / 1000;

  if (SVG_PRIMITIVES.includes(spec.primitive)) {
    const svg = spec.primitive === 'gradient-fade' ? buildGradientSvg(spec, shape)
      : spec.primitive === 'wave-lines' ? buildWaveLinesSvg(spec, shape)
        : buildScalePatternSvg(spec, shape);
    return [{
      id: `${spec.id}-${suffix}1`,
      groupId: spec.id,
      type: 'svg' as const,
      regionId: shape.id,
      asset: { url: `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`, mimeType: 'image/svg+xml' as const },
      position: { x: 0, y: 0, width: 1, height: 1 },
      rotation: 0,
      opacity,
      zIndex,
    }];
  }

  // Dense dot / tile fields would be hundreds of Fabric polygons (and the
  // document caps overlays), so they ship as one SVG layer, rendered and
  // clipped by the frontend like any SVG. Sliced splits and long symbol rows
  // are packed the same way once they get large, or when they are
  // translucent (overlapping slices would otherwise show darker seams).
  const packable = PACKED_WHEN_LARGE.includes(spec.primitive)
    && (polygons.length > MAX_LOOSE_POLYGONS || (SLICED.includes(spec.primitive) && opacity < 1 && polygons.length > 1));
  if (polygons.length && (ALWAYS_PACKED.includes(spec.primitive) || packable)) {
    return [svgLayerOverlay(spec, shape, polygons, suffix, zIndex, opacity)];
  }

  return polygons.map((polygon, index) => ({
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
  // Seam graphics measure x from the seam of their own side: flipping `sides`
  // already mirrors them, so x (and a slash group's angle) must stay as is.
  // Side symbols derive their rotation from the side they sit on.
  const seamRelative = spec.primitive === 'side-stripes'
    || ((spec.primitive === 'side-symbols' || spec.primitive === 'slash-strokes') && spec.sides !== undefined);
  const keepAngle = seamRelative || spec.primitive === 'side-symbols';
  return {
    ...spec,
    from: flip(spec.from || 'left-shoulder'),
    to: flip(spec.to || 'right-hem'),
    angle: spec.angle === undefined || keepAngle ? spec.angle : -spec.angle,
    x: spec.x === undefined || seamRelative ? spec.x : 1 - spec.x,
    sides: spec.sides === 'left' ? 'right' : spec.sides === 'right' ? 'left' : spec.sides,
    solidEdge: spec.solidEdge === 'left' ? 'right' : spec.solidEdge === 'right' ? 'left' : spec.solidEdge,
    xStart: hasRange ? 1 - (spec.xEnd ?? 0.96) : undefined,
    xEnd: hasRange ? 1 - (spec.xStart ?? 0.04) : undefined,
  };
}

/** Fraction of a rectangle (region-normalized) covered by any of the polygons. */
export function coverageOfRect(
  polygons: ReadonlyArray<object>,
  rect: { x: number; y: number; width: number; height: number },
): number {
  let hit = 0;
  let total = 0;
  for (let i = 0; i < 8; i += 1) {
    for (let j = 0; j < 6; j += 1) {
      const x = rect.x + (rect.width * (i + 0.5)) / 8;
      const y = rect.y + (rect.height * (j + 0.5)) / 6;
      total += 1;
      if (polygons.some((p) => {
        const points = (p as { points?: Point[] }).points;
        return Boolean(points && pointInPolygon(x, y, points));
      })) hit += 1;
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









