import { BoundaryService } from '../../boundary/boundary.service';
import { PlacementValidator } from '../../boundary/placement-validator.service';
import { SvgBoundaryParser } from '../../boundary/svg-boundary.parser';
import { JerseyBoundaryTools } from '../../ai/tools/jersey-boundary.tools';
import { JerseyDesignStateService } from '../jersey-design-state.service';
import {
  buildGraphicOverlays,
  buildGraphicPolygons,
  clipToUnitSquare,
  coverageOfRect,
  GraphicSpecSchema,
  mirrorGraphicSpec,
  type GraphicSpec,
} from './garment-graphics';
import { GarmentGraphicsService } from './garment-graphics.service';

const boundary = new BoundaryService(new SvgBoundaryParser(), new PlacementValidator());
const graphics = new GarmentGraphicsService(boundary);
const spec = (input: Partial<GraphicSpec> & Pick<GraphicSpec, 'primitive'>): GraphicSpec =>
  GraphicSpecSchema.parse({ id: 'g1', regionId: 'FRONT_BODY', color: '#E8B430', ...input });
const inUnit = (points: Array<{ x: number; y: number }>) =>
  points.every((p) => p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1);

describe('garment graphics (basketball template)', () => {
  it('derives anchors from the real outline', async () => {
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    expect(shape.armpitY).toBeGreaterThan(0.28);
    expect(shape.armpitY).toBeLessThan(0.4);
    expect(shape.anchors['left-shoulder'].y).toBeLessThan(0.1);
    expect(shape.anchors['left-shoulder'].x).toBeGreaterThan(0.15);
    expect(shape.anchors['left-shoulder'].x).toBeLessThan(0.35);
    expect(shape.anchors['right-shoulder'].x).toBeGreaterThan(0.65);
    expect(shape.anchors['center-neck'].y).toBeGreaterThan(0.1);
    expect(shape.anchors['left-hem'].y).toBeGreaterThan(0.97);
  });

  it('curves a sash into an arc, keeps it inside the garment, and accent lines follow it', async () => {
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    const straight = buildGraphicPolygons(spec({ primitive: 'sash', from: 'left-shoulder', to: 'right-hem', width: 0.1 }), shape);
    const sag = buildGraphicPolygons(spec({ primitive: 'sash', from: 'left-shoulder', to: 'right-hem', width: 0.1, curve: 0.18, secondaryColor: '#FFFFFF', accentLines: 2 }), shape);
    const bulge = buildGraphicPolygons(spec({ primitive: 'sash', from: 'left-shoulder', to: 'right-hem', width: 0.1, curve: -0.18 }), shape);
    expect(sag.map((p) => p.role)).toEqual(['band', 'accent-line', 'accent-line']);
    [sag, bulge].forEach((ps) => ps.forEach((p) => {
      expect(inUnit(p.points)).toBe(true);
      expect(p.points.length).toBeLessThanOrEqual(32);
    }));
    // Band centre near x = 0.5: a sagging arc sits lower than the straight chord, a bulging one higher.
    const from = shape.anchors['left-shoulder'];
    const to = shape.anchors['right-hem'];
    const chordY = from.y + ((to.y - from.y) * (0.5 - from.x)) / (to.x - from.x);
    const yAtCentre = (ps: typeof sag) => {
      const pts = ps[0].points.filter((p) => Math.abs(p.x - 0.5) < 0.12);
      return pts.reduce((s, p) => s + p.y, 0) / pts.length;
    };
    expect(straight[0].points.length).toBeGreaterThanOrEqual(4);
    expect(yAtCentre(sag)).toBeGreaterThan(chordY + 0.05);
    expect(yAtCentre(bulge)).toBeLessThan(chordY - 0.05);
    // The arc still passes near its anchors.
    const near = (pt: { x: number; y: number }) => sag[0].points.some((p) => Math.hypot(p.x - pt.x, p.y - pt.y) < 0.12);
    expect(near(shape.anchors['right-hem'])).toBe(true);
    // Mirroring keeps the sag (image-space sign).
    const mirrored = buildGraphicPolygons(mirrorGraphicSpec(spec({ primitive: 'sash', from: 'left-shoulder', to: 'right-hem', width: 0.1, curve: 0.18 })), shape);
    expect(Math.abs(yAtCentre(mirrored) - yAtCentre(sag))).toBeLessThan(0.03);
  });

  it('builds a diagonal sash through its anchors, with accent lines', async () => {
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    const polygons = buildGraphicPolygons(spec({ primitive: 'sash', accentLines: 2, taper: 0.4 }), shape);
    expect(polygons).toHaveLength(3);
    polygons.forEach((p) => expect(inUnit(p.points)).toBe(true));
    const a = shape.anchors['left-shoulder'];
    const b = shape.anchors['right-hem'];
    const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    expect(coverageOfRect([polygons[0]], { x: mid.x - 0.005, y: mid.y - 0.005, width: 0.01, height: 0.01 })).toBe(1);
    // A diagonal, not a vertical bar: the band is far from the upper-right corner.
    expect(coverageOfRect([polygons[0]], { x: 0.9, y: 0.4, width: 0.05, height: 0.05 })).toBe(0);
  });

  it('builds pinstripes, side panels and hem bands', async () => {
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    expect(buildGraphicPolygons(spec({ primitive: 'pinstripes', count: 9 }), shape)).toHaveLength(9);
    const panels = buildGraphicPolygons(spec({ primitive: 'side-panel', cut: 'angled', taper: 0.3 }), shape);
    expect(panels).toHaveLength(2);
    panels.forEach((p) => expect(p.points.length).toBeLessThanOrEqual(32));
    const bands = buildGraphicPolygons(spec({ primitive: 'hem-band', count: 2 }), shape);
    expect(bands).toHaveLength(2);
    bands.forEach((p) => p.points.forEach((pt) => expect(pt.y).toBeGreaterThan(0.8)));
    // Flush by default: the first band reaches the bottom edge, no base-color strip below it.
    expect(Math.max(...bands[0].points.map((pt) => pt.y))).toBe(1);
    const [nearlyFlush] = buildGraphicPolygons(spec({ primitive: 'hem-band', offset: 0.03 }), shape);
    expect(Math.max(...nearlyFlush.points.map((pt) => pt.y))).toBe(1);
    // `width` is accepted as the band thickness when height is missing.
    const [thin] = buildGraphicPolygons(spec({ primitive: 'hem-band', width: 0.03 }), shape);
    expect(Math.min(...thin.points.map((pt) => pt.y))).toBeCloseTo(shape.hemY - 0.03, 2);
    // An explicit offset still floats the stripe above the hem.
    const [floating] = buildGraphicPolygons(spec({ primitive: 'hem-band', offset: 0.05 }), shape);
    expect(Math.max(...floating.points.map((pt) => pt.y))).toBeLessThan(0.96);
  });

  it('cycles hem-band colors per band, bottom to top, on jerseys and pant legs', async () => {
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    const three = buildGraphicPolygons(spec({ primitive: 'hem-band', colors: ['#111111', '#FFFFFF', '#C8102E'] }), shape);
    expect(three.map((p) => p.fill)).toEqual(['#111111', '#FFFFFF', '#C8102E']);
    const cycled = buildGraphicPolygons(spec({ primitive: 'hem-band', count: 3, colors: ['#111111', '#C8102E'] }), shape);
    expect(cycled.map((p) => p.fill)).toEqual(['#111111', '#C8102E', '#111111']);
    const left = await graphics.getRegionShape('basketball-pant', 'LEFT_PANT');
    const cuffs = buildGraphicPolygons(spec({ primitive: 'hem-band', regionId: 'LEFT_PANT', counterpart: 'mirror', count: 3, colors: ['#111111', '#FFFFFF', '#C8102E'] }), left);
    expect(cuffs.map((p) => p.fill)).toEqual(['#111111', '#FFFFFF', '#C8102E']);
    expect(cuffs.every((p) => p.points.every((pt) => pt.y > 0.7))).toBe(true);
  });

  it('mirrors onto the counterpart panel and rejects disallowed regions', async () => {
    const rendered = await graphics.render('basketball', spec({ primitive: 'sash', counterpart: 'mirror' }));
    expect(rendered.regions).toEqual(['FRONT_BODY', 'BACK_BODY']);
    const ids = rendered.overlays.map((o) => o.id);
    expect(new Set(ids).size).toBe(ids.length);
    const back = rendered.overlays.filter((o) => o.regionId === 'BACK_BODY');
    expect(back.length).toBeGreaterThan(0);
    // Mirrored: starts at the back's right shoulder, so the upper-right is covered.
    const backShape = await graphics.getRegionShape('basketball', 'BACK_BODY');
    const rs = backShape.anchors['right-shoulder'];
    expect(coverageOfRect(back, { x: rs.x - 0.01, y: rs.y + 0.02, width: 0.02, height: 0.02 })).toBeGreaterThan(0);

    await expect(graphics.render('basketball', spec({ primitive: 'sash', regionId: 'LEFT_SLEEVE' }))).rejects.toThrow();
    // A same-side "sash" would just hug the seam.
    await expect(graphics.render('basketball', spec({ primitive: 'sash', from: 'left-armpit', to: 'left-hem' }))).rejects.toThrow(/does not cross/);
  });

  it('replaces a graphic on re-call and removes it by id', async () => {
    const state = new JerseyDesignStateService(new JerseyBoundaryTools(boundary));
    let doc = await state.createEmptyDocumentV2('basketball');
    const first = await graphics.render('basketball', spec({ primitive: 'pinstripes', count: 9 }));
    doc = state.upsertGraphicV2(doc, spec({ primitive: 'pinstripes', count: 9 }), first.overlays);
    expect(doc.layers.overlays).toHaveLength(9);
    const denser = spec({ primitive: 'pinstripes', count: 14 });
    doc = state.upsertGraphicV2(doc, denser, (await graphics.render('basketball', denser)).overlays);
    expect(doc.layers.overlays).toHaveLength(14);
    expect(doc.layers.graphics).toHaveLength(1);
    doc = state.removeLayerV2(doc, 'g1');
    expect(doc.layers.overlays).toHaveLength(0);
    expect(doc.layers.graphics).toHaveLength(0);
  });

  it('side panels never get wider toward the armhole (no spike at the top)', async () => {
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    for (const cut of ['straight', 'angled'] as const) {
      const [left] = buildGraphicPolygons(spec({ primitive: 'side-panel', cut, width: 0.1, taper: 0.25, sides: 'left' }), shape);
      // Inner edge = points right of the seam; the topmost inner point must not be the widest.
      const inner = left.points.filter((p) => p.x > 0.02);
      const top = inner.reduce((a, b) => (a.y < b.y ? a : b));
      const bottom = inner.reduce((a, b) => (a.y > b.y ? a : b));
      expect(top.x).toBeLessThanOrEqual(bottom.x + 1e-6);
      expect(top.x).toBeLessThan(0.13);
    }
  });

  it('clips polygons to the unit square', () => {
    expect(clipToUnitSquare([{ x: 0.2, y: 0.2 }, { x: 0.8, y: 0.2 }, { x: 0.5, y: 0.8 }])).toHaveLength(3);
  });

  it('side panels can carry an inner edge piping line', async () => {
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    const polys = buildGraphicPolygons(spec({ primitive: 'side-panel', width: 0.08, secondaryColor: '#C8102E' }), shape);
    expect(polys.map((p) => p.role)).toEqual(['left-panel', 'left-panel-edge', 'right-panel', 'right-panel-edge']);
    const edge = polys[1];
    expect(edge.fill).toBe('#C8102E');
    // The piping sits just inside the panel's inner edge on the left side.
    const xs = edge.points.map((p) => p.x);
    expect(Math.min(...xs)).toBeGreaterThan(0.05);
    expect(Math.max(...xs)).toBeLessThan(0.12);
    expect(polys[1].points.length).toBeLessThanOrEqual(32);
  });

  it('builds an arched chest band with an accent line', async () => {
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    const polys = buildGraphicPolygons(spec({ primitive: 'chest-band', y: 0.4, height: 0.05, curve: 0.05, secondaryColor: '#C8102E' }), shape);
    expect(polys.map((p) => p.role)).toEqual(['band', 'band-accent']);
    polys.forEach((p) => expect(p.points.length).toBeLessThanOrEqual(32));
    // Arched upward: covered higher at the centre than at the sides.
    expect(coverageOfRect([polys[0]], { x: 0.48, y: 0.33, width: 0.04, height: 0.01 })).toBe(1);
    expect(coverageOfRect([polys[0]], { x: 0.01, y: 0.33, width: 0.03, height: 0.01 })).toBe(0);
  });

  it('clips polygons to the unit square (outside)', () => {
    const clipped = clipToUnitSquare([{ x: -1, y: 0.5 }, { x: 2, y: 0.5 }, { x: 2, y: 2 }, { x: -1, y: 2 }]);
    expect(inUnit(clipped)).toBe(true);
    expect(clipped.length).toBeGreaterThanOrEqual(4);
  });

  it('builds stacked chevrons pointing down with the apex at y', async () => {
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    const chevrons = buildGraphicPolygons(spec({ primitive: 'chevron', count: 2, y: 0.6, width: 0.05 }), shape);
    expect(chevrons).toHaveLength(2);
    const lowest = Math.max(...chevrons[0].points.map((p) => p.y));
    expect(lowest).toBeCloseTo(0.6, 2);
    // Arms rise toward the side seams: the centre is covered, the same height at the seam is not.
    expect(coverageOfRect([chevrons[0]], { x: 0.495, y: 0.58, width: 0.01, height: 0.01 })).toBe(1);
    expect(coverageOfRect([chevrons[0]], { x: 0.02, y: 0.58, width: 0.01, height: 0.01 })).toBe(0);
    // Second chevron sits above the first.
    expect(Math.max(...chevrons[1].points.map((p) => p.y))).toBeLessThan(lowest);
    const withAccent = buildGraphicPolygons(
      spec({ primitive: 'chevron', count: 1, y: 0.6, accentLines: 2, secondaryColor: '#FFFFFF' }),
      shape,
    );
    expect(withAccent.map((p) => p.role)).toEqual(['chevron', 'chevron-accent', 'chevron-accent']);
    expect(Math.max(...withAccent[1].points.map((p) => p.y))).toBeGreaterThan(0.6); // below the apex
    expect(withAccent[1].fill).toBe('#FFFFFF');
    // secondaryColor alone implies one accent line.
    const implied = buildGraphicPolygons(spec({ primitive: 'chevron', y: 0.6, secondaryColor: '#FFFFFF' }), shape);
    expect(implied.map((p) => p.role)).toEqual(['chevron', 'chevron-accent']);
  });

  it('builds a shoulder yoke with an arc edge and trim', async () => {
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    const polys = buildGraphicPolygons(
      spec({ primitive: 'shoulder-yoke', depth: 0.4, curve: 0.06, accentLines: 1, secondaryColor: '#FFFFFF' }),
      shape,
    );
    expect(polys.map((p) => p.role)).toEqual(['yoke', 'yoke-trim']);
    polys.forEach((p) => expect(p.points.length).toBeLessThanOrEqual(32));
    expect(coverageOfRect([polys[0]], { x: 0.45, y: 0.42, width: 0.1, height: 0.01 })).toBe(1); // centre drops to ~0.46
    expect(coverageOfRect([polys[0]], { x: 0.45, y: 0.5, width: 0.1, height: 0.02 })).toBe(0);
  });

  const svgOf = (overlay: any) => Buffer.from(overlay.asset.url.split(',')[1], 'base64').toString('utf8');

  it('renders a smooth single-color gradient as one SVG layer', async () => {
    const rendered = await graphics.render('basketball', spec({ primitive: 'gradient-fade', extent: 0.4, opacity: 0.8, hold: 0.3 }));
    const front = rendered.overlays.filter((o) => o.regionId === 'FRONT_BODY');
    expect(front).toHaveLength(1);
    expect(front[0].type).toBe('svg');
    expect(front[0].opacity).toBeCloseTo(0.8, 3);
    const svg = svgOf(front[0]);
    expect(svg).toContain('<linearGradient');
    expect(svg).toContain('offset="0.300" stop-color="#E8B430" stop-opacity="1.000"'); // solid until hold
    expect(svg).toContain('stop-opacity="0.000"');
  });

  it('renders a multi-color gradient with all stops', async () => {
    const rendered = await graphics.render('basketball', spec({
      primitive: 'gradient-fade', solidEdge: 'left', extent: 1, colors: ['#00E5FF', '#7C4DFF', '#FF2BD6'],
    }));
    const svg = svgOf(rendered.overlays[0]);
    for (const c of ['#00E5FF', '#7C4DFF', '#FF2BD6']) expect(svg).toContain(`stop-color="${c}"`);
    expect(svg).not.toContain('stop-opacity');
  });

  it('builds halftone dots that shrink away from the solid edge and caps the count', async () => {
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    const dots = buildGraphicPolygons(spec({ primitive: 'halftone', columns: 8, rows: 5, extent: 0.4 }), shape);
    expect(dots.length).toBeGreaterThan(20);
    expect(dots.length).toBeLessThanOrEqual(55); // includes the edge columns that reach the seams
    const size = (p: { points: Array<{ x: number }> }) => Math.max(...p.points.map((q) => q.x)) - Math.min(...p.points.map((q) => q.x));
    const cx = (p: { points: Array<{ x: number }> }) => p.points.reduce((s, q) => s + q.x, 0) / p.points.length;
    const central = dots.filter((d) => cx(d) > 0.12 && cx(d) < 0.88); // edge dots are clipped by the panel
    const bottom = central.filter((d) => d.points[0].y > 0.9);
    const top = central.filter((d) => d.points[0].y < 0.75);
    expect(Math.min(...bottom.map(size))).toBeGreaterThan(Math.max(...top.map(size)));
    expect(() => buildGraphicPolygons(spec({ primitive: 'halftone', columns: 24, rows: 40 }), shape)).toThrow(/exceeds/);
  });

  it('renders halftone as one SVG layer with diamond dots over the whole panel', async () => {
    const rendered = await graphics.render('basketball', spec({
      primitive: 'halftone', dotShape: 'diamond', solidEdge: 'top', extent: 1, columns: 14, minDotScale: 0.25, counterpart: 'same',
    }));
    expect(rendered.overlays).toHaveLength(2);
    for (const overlay of rendered.overlays) {
      expect(overlay.type).toBe('svg');
      const svg = Buffer.from((overlay as any).asset.url.split(',')[1], 'base64').toString('utf8');
      expect((svg.match(/<polygon/g) || []).length).toBeGreaterThan(150);
      expect(svg).toContain('fill="#E8B430"');
    }
  });

  it('mirrors a side-anchored gradient onto the opposite edge of the back', async () => {
    const rendered = await graphics.render(
      'basketball',
      spec({ primitive: 'gradient-fade', solidEdge: 'left', extent: 0.3, counterpart: 'mirror' }),
    );
    const back = rendered.overlays.find((o) => o.regionId === 'BACK_BODY')!;
    const m = /x1="([\d.]+)"[^>]*x2="([\d.]+)"/.exec(svgOf(back))!;
    expect(Number(m[1])).toBeGreaterThan(Number(m[2])); // starts at the right edge
  });

  it('builds mirrored claw slash strokes', async () => {
    // (see below)
  });

  it('builds a reproducible translucent geometric mosaic for every tile shape', async () => {
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    for (const tileShape of ['diamond', 'triangle', 'hexagon', 'shard'] as const) {
      const s = spec({ primitive: 'geometric-mosaic', tileShape, columns: 7, overlap: 0.3, colors: ['#1B3A5C', '#3E6E99', '#6FA3CC'], minOpacity: 0.3, solidEdge: 'bottom', extent: 1 });
      const a = buildGraphicPolygons(s, shape);
      const b = buildGraphicPolygons(s, shape);
      expect(a.length).toBeGreaterThan(30);
      expect(a).toEqual(b); // same seed -> same layout
      a.forEach((p) => expect(inUnit(p.points)).toBe(true));
      expect(new Set(a.map((p) => p.fill)).size).toBeGreaterThan(1);
      // Fades toward the top: tiles near the hem are more opaque on average.
      const avg = (ps: typeof a) => ps.reduce((sum, p) => sum + (p.opacity ?? 1), 0) / Math.max(1, ps.length);
      const cy = (p: (typeof a)[number]) => p.points.reduce((sum, q) => sum + q.y, 0) / p.points.length;
      expect(avg(a.filter((p) => cy(p) > 0.7))).toBeGreaterThan(avg(a.filter((p) => cy(p) < 0.3)));
    }
    const other = buildGraphicPolygons(spec({ primitive: 'geometric-mosaic', seed: 7 }), shape);
    expect(other).not.toEqual(buildGraphicPolygons(spec({ primitive: 'geometric-mosaic', seed: 8 }), shape));
  });

  it('ships a mosaic as one svg layer with per-tile color and opacity', async () => {
    const rendered = await graphics.render('basketball', spec({ primitive: 'geometric-mosaic', colors: ['#1B3A5C', '#6FA3CC'], minOpacity: 0.3 }));
    const front = rendered.overlays.filter((o: any) => o.regionId === 'FRONT_BODY');
    expect(front).toHaveLength(1);
    expect(front[0].type).toBe('svg');
    const svg = Buffer.from(String((front[0] as any).asset.url).split(',')[1], 'base64').toString('utf8');
    expect(svg).toContain('fill="#1B3A5C"');
    expect(svg).toContain('fill-opacity=');
  });

  it('curves the side-panel inner edge (bow, flare, hourglass) with piping that follows it', async () => {
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    const innerXAt = (polys: Array<{ role: string; points: Array<{ x: number; y: number }> }>, y: number) => {
      const panel = polys.find((p) => p.role === 'left-panel')!;
      // Rightmost x of the left panel near height y = its inner edge.
      const near = panel.points.filter((p) => Math.abs(p.y - y) < 0.06);
      return Math.max(...near.map((p) => p.x));
    };
    const straight = buildGraphicPolygons(spec({ primitive: 'side-panel', sides: 'left', width: 0.06 }), shape);
    const bow = buildGraphicPolygons(spec({ primitive: 'side-panel', sides: 'left', width: 0.06, panelShape: 'bow' }), shape);
    const flare = buildGraphicPolygons(spec({ primitive: 'side-panel', sides: 'left', width: 0.05, panelShape: 'flare' }), shape);
    const hour = buildGraphicPolygons(spec({ primitive: 'side-panel', sides: 'left', width: 0.08, panelShape: 'hourglass' }), shape);
    const mid = (shape.armpitY + 1) / 2;
    expect(innerXAt(bow, mid)).toBeGreaterThan(innerXAt(straight, mid) + 0.03);
    expect(innerXAt(hour, mid)).toBeLessThan(innerXAt(straight, mid) + 0.02);
    // Flare: narrow under the armpit, much wider at the hem.
    const fl = flare.find((p) => p.role === 'left-panel')!;
    const top = fl.points.filter((p) => p.y < shape.armpitY + 0.08);
    const hem = fl.points.filter((p) => p.y > 0.9);
    expect(Math.max(...hem.map((p) => p.x)) - Math.max(...top.map((p) => p.x))).toBeGreaterThan(0.03);
    // Crescent: the opposite, wide under the armpit and narrow at the hem.
    const cr = buildGraphicPolygons(spec({ primitive: 'side-panel', sides: 'left', width: 0.14, panelShape: 'crescent' }), shape).find((p) => p.role === 'left-panel')!;
    expect(Math.max(...cr.points.filter((p) => p.y < shape.armpitY + 0.08).map((p) => p.x)))
      .toBeGreaterThan(Math.max(...cr.points.filter((p) => p.y > 0.9).map((p) => p.x)) + 0.05);
    [bow, flare, hour].forEach((ps) => ps.forEach((p) => expect(p.points.length).toBeLessThanOrEqual(32)));
    // Double piping follows the curve.
    const piped = buildGraphicPolygons(spec({ primitive: 'side-panel', sides: 'left', width: 0.06, panelShape: 'bow', secondaryColor: '#FFFFFF', accentLines: 2 }), shape);
    expect(piped.map((p) => p.role)).toEqual(['left-panel', 'left-panel-edge', 'left-panel-edge-2']);
  });

  it('adds a column of medallion ornaments inside side panels', async () => {
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    const polys = buildGraphicPolygons(spec({ primitive: 'side-panel', color: '#0B0F14', width: 0.12, ornament: 'medallion', ornamentColor: '#7FE0D8', ornamentCount: 6 }), shape);
    const rings = polys.filter((p) => p.role === 'ornament');
    expect(rings).toHaveLength(12); // 6 per side
    expect(polys.filter((p) => p.role === 'ornament-inner').every((p) => p.fill === '#0B0F14')).toBe(true);
    const cx = (p: { points: Array<{ x: number }> }) => p.points.reduce((s, q) => s + q.x, 0) / p.points.length;
    expect(rings.filter((p) => cx(p) < 0.25)).toHaveLength(6);
    expect(rings.filter((p) => cx(p) > 0.75)).toHaveLength(6);
    // Plain side panel is unchanged.
    expect(buildGraphicPolygons(spec({ primitive: 'side-panel' }), shape)).toHaveLength(2);
    // Multi-color panel: stacked slices from the first to the last color.
    const multi = buildGraphicPolygons(spec({ primitive: 'side-panel', sides: 'left', colors: ['#FFCC00', '#0055AA', '#CC0000'] }), shape);
    expect(multi.length).toBeGreaterThan(10);
    expect(multi[0].fill).not.toBe(multi[multi.length - 1].fill);
    const bars = buildGraphicPolygons(spec({ primitive: 'side-panel', sides: 'left', ornament: 'bar', ornamentCount: 10 }), shape);
    expect(bars.filter((p) => p.role === 'ornament')).toHaveLength(10);
  });

  it('builds a column of outlined stars on both seams and a tall bolt', async () => {
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    const stars = buildGraphicPolygons(spec({ primitive: 'side-symbols', symbol: 'star', count: 5, sides: 'both', secondaryColor: '#111111' }), shape);
    expect(stars).toHaveLength(20); // 5 x 2 sides x (outline + fill)
    expect(stars[0].role).toBe('star-outline');
    expect(stars[1].fill).toBe('#E8B430');
    const cx = (p: { points: Array<{ x: number }> }) => p.points.reduce((s, q) => s + q.x, 0) / p.points.length;
    expect(stars.filter((p) => p.role === 'star').filter((p) => cx(p) < 0.2)).toHaveLength(5);
    const bolt = buildGraphicPolygons(spec({ primitive: 'side-symbols', symbol: 'bolt', count: 1, length: 0.8, width: 0.12, sides: 'left' }), shape);
    expect(bolt).toHaveLength(1);
    const ys = bolt[0].points.map((p) => p.y);
    expect(Math.max(...ys) - Math.min(...ys)).toBeGreaterThan(0.6);
  });

  it('builds mirrored claw slash strokes (pair)', async () => {
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    const polys = buildGraphicPolygons(spec({ primitive: 'slash-strokes', count: 3, sides: 'both', x: 0.2, y: 0.7, angle: 60, length: 0.25 }), shape);
    expect(polys).toHaveLength(6);
    polys.forEach((p) => expect(p.points.length).toBeLessThanOrEqual(32));
    const cx = (p: { points: Array<{ x: number }> }) => p.points.reduce((s, q) => s + q.x, 0) / p.points.length;
    expect(polys.slice(0, 3).every((p) => cx(p) < 0.4)).toBe(true);
    expect(polys.slice(3).every((p) => cx(p) > 0.6)).toBe(true);
    // Rises to the right: the topmost point of a left stroke is right of its bottom point.
    const s0 = polys[1].points;
    const top = s0.reduce((a, b) => (a.y < b.y ? a : b));
    const bottom = s0.reduce((a, b) => (a.y > b.y ? a : b));
    expect(top.x).toBeGreaterThan(bottom.x);
  });

  // ---- samples/1213 additions ----------------------------------------------

  it('splits the body in two colors with flat, tilted, wavy, zigzag and torn edges', async () => {
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    const flat = buildGraphicPolygons(spec({ primitive: 'color-split', solidEdge: 'bottom', y: 0.6 }), shape);
    expect(flat.map((p) => p.role)).toEqual(['split']);
    expect(coverageOfRect(flat, { x: 0.3, y: 0.65, width: 0.4, height: 0.3 })).toBe(1);
    expect(coverageOfRect(flat, { x: 0.3, y: 0.3, width: 0.4, height: 0.25 })).toBe(0);
    const top = buildGraphicPolygons(spec({ primitive: 'color-split', solidEdge: 'top', y: 0.4 }), shape);
    expect(coverageOfRect(top, { x: 0.3, y: 0.1, width: 0.4, height: 0.25 })).toBe(1);
    expect(coverageOfRect(top, { x: 0.3, y: 0.45, width: 0.4, height: 0.4 })).toBe(0);
    // Positive angle rises to the right: the right side is covered higher up.
    const tilted = buildGraphicPolygons(spec({ primitive: 'color-split', y: 0.6, angle: 20 }), shape);
    expect(coverageOfRect(tilted, { x: 0.85, y: 0.53, width: 0.1, height: 0.04 })).toBe(1);
    expect(coverageOfRect(tilted, { x: 0.05, y: 0.62, width: 0.1, height: 0.04 })).toBe(0);
    // The tilted line still spans the whole panel width.
    expect(coverageOfRect(tilted, { x: 0, y: 0.9, width: 1, height: 0.08 })).toBe(1);
    for (const edgeShape of ['arc', 'v', 'wave', 'zigzag', 'torn', 'spikes'] as const) {
      const polys = buildGraphicPolygons(spec({ primitive: 'color-split', y: 0.6, edgeShape, amplitude: 0.04, curve: 0.08 }), shape);
      expect(polys.length).toBeGreaterThan(0);
      polys.forEach((p) => {
        expect(inUnit(p.points)).toBe(true);
        expect(p.points.length).toBeLessThanOrEqual(32);
      });
      // The body below the edge is always solid.
      expect(coverageOfRect(polys, { x: 0.3, y: 0.75, width: 0.4, height: 0.2 })).toBe(1);
    }
    // A zigzag edge alternates: some columns just above y are covered, others not.
    const zig = buildGraphicPolygons(spec({ primitive: 'color-split', y: 0.6, edgeShape: 'zigzag', amplitude: 0.05, count: 6 }), shape);
    const band = Array.from({ length: 40 }, (_, i) => coverageOfRect(zig, { x: 0.1 + i * 0.02, y: 0.575, width: 0.005, height: 0.005 }));
    expect(band.some((v) => v === 1)).toBe(true);
    expect(band.some((v) => v === 0)).toBe(true);
    // Mirrored left/right split moves to the other half.
    const left = spec({ primitive: 'color-split', solidEdge: 'left', x: 0.5 });
    const mirrored = mirrorGraphicSpec(left);
    expect(mirrored).toMatchObject({ solidEdge: 'right', x: 0.5 });
    expect(coverageOfRect(buildGraphicPolygons(left, shape), { x: 0.2, y: 0.5, width: 0.2, height: 0.2 })).toBe(1);
    expect(coverageOfRect(buildGraphicPolygons(mirrored, shape), { x: 0.2, y: 0.5, width: 0.2, height: 0.2 })).toBe(0);
  });

  it('adds stripes along the split edge and spikes into the other color', async () => {
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    const striped = buildGraphicPolygons(spec({ primitive: 'color-split', solidEdge: 'top', y: 0.4, colors: ['#C8102E', '#FFFFFF'], edgeWidth: 0.02 }), shape);
    expect(striped.filter((p) => p.role === 'split-stripe').map((p) => p.fill)).toEqual(['#C8102E', '#FFFFFF']);
    // First stripe sits just below the top block.
    expect(coverageOfRect([striped[1]], { x: 0.4, y: 0.405, width: 0.2, height: 0.01 })).toBe(1);
    const spiky = buildGraphicPolygons(spec({ primitive: 'color-split', y: 0.7, edgeShape: 'spikes', count: 20, length: 0.2 }), shape);
    const spikes = spiky.filter((p) => p.role === 'spike');
    expect(spikes).toHaveLength(20);
    const tipY = (p: { points: Array<{ y: number }> }) => Math.min(...p.points.map((q) => q.y));
    expect(Math.min(...spikes.map(tipY))).toBeLessThan(0.62); // tips reach well above the base line
    expect(spikes.every((p) => tipY(p) > 0.48)).toBe(true);
    // Many polygons ship as one SVG layer per region.
    const rendered = await graphics.render('basketball', spec({ primitive: 'color-split', y: 0.7, edgeShape: 'spikes', count: 20, counterpart: 'mirror' }));
    expect(rendered.overlays).toHaveLength(2);
    expect(rendered.overlays.every((o) => o.type === 'svg')).toBe(true);
    // A translucent sliced split is one layer too (no darker seams between slices).
    const soft = await graphics.render('basketball', spec({ primitive: 'color-split', y: 0.6, edgeShape: 'wave', opacity: 0.6 }));
    expect(soft.overlays).toHaveLength(1);
  });

  it('gives the shoulder yoke wavy / zigzag edges and the chest band stacked or torn stripes', async () => {
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    const yoke = buildGraphicPolygons(spec({ primitive: 'shoulder-yoke', depth: 0.25, edgeShape: 'zigzag', amplitude: 0.03, secondaryColor: '#FFFFFF' }), shape);
    expect(new Set(yoke.map((p) => p.role))).toEqual(new Set(['yoke', 'yoke-trim']));
    expect(coverageOfRect(yoke.filter((p) => p.role === 'yoke'), { x: 0.4, y: 0.05, width: 0.2, height: 0.1 })).toBe(1);
    yoke.forEach((p) => expect(p.points.length).toBeLessThanOrEqual(32));
    // Old flat/arc/v yokes are unchanged: one polygon.
    expect(buildGraphicPolygons(spec({ primitive: 'shoulder-yoke', edgeShape: 'v' }), shape)).toHaveLength(1);

    const stack = buildGraphicPolygons(spec({ primitive: 'chest-band', y: 0.33, count: 3, height: 0.02, gap: 0.01, curve: 0, colors: ['#2E9E4A', '#F2C94C'] }), shape);
    // Each stripe may be sliced; consecutive slices share the stripe color.
    expect(stack.map((p) => p.fill).filter((f, i, all) => i === 0 || all[i - 1] !== f)).toEqual(['#2E9E4A', '#F2C94C', '#2E9E4A']);
    stack.forEach((p) => expect(p.points.length).toBeLessThanOrEqual(32));
    expect(coverageOfRect(stack, { x: 0.4, y: 0.325, width: 0.2, height: 0.01 })).toBe(1);
    expect(coverageOfRect(stack, { x: 0.4, y: 0.385, width: 0.2, height: 0.01 })).toBe(1);
    expect(coverageOfRect(stack, { x: 0.4, y: 0.347, width: 0.2, height: 0.003 })).toBe(0); // gap
    const torn = buildGraphicPolygons(spec({ primitive: 'chest-band', y: 0.36, height: 0.08, curve: 0, edgeShape: 'torn', amplitude: 0.015 }), shape);
    expect(torn.length).toBeGreaterThan(1);
    torn.forEach((p) => expect(p.points.length).toBeLessThanOrEqual(32));
    expect(coverageOfRect(torn, { x: 0.3, y: 0.35, width: 0.4, height: 0.02 })).toBe(1);
  });

  it('builds racing stripes that follow both side seams', async () => {
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    const polys = buildGraphicPolygons(spec({ primitive: 'side-stripes', count: 3, colors: ['#C8102E', '#FFFFFF', '#111111'], width: 0.015, gap: 0 }), shape);
    expect(polys).toHaveLength(6);
    expect(polys.slice(0, 3).map((p) => p.fill)).toEqual(['#C8102E', '#FFFFFF', '#111111']);
    const cx = (p: { points: Array<{ x: number }> }) => p.points.reduce((s, q) => s + q.x, 0) / p.points.length;
    expect(polys.slice(0, 3).every((p) => cx(p) < 0.12)).toBe(true);
    expect(polys.slice(3).every((p) => cx(p) > 0.88)).toBe(true);
    // Lines stay off the armhole and run down to the hem.
    const ys = polys[0].points.map((p) => p.y);
    expect(Math.min(...ys)).toBeGreaterThan(0.28);
    expect(Math.max(...ys)).toBeGreaterThan(0.97);
    // Mirroring keeps the seam inset (x is measured from the seam).
    const one = spec({ primitive: 'side-stripes', sides: 'left', x: 0.03 });
    expect(mirrorGraphicSpec(one)).toMatchObject({ sides: 'right', x: 0.03 });
  });

  it('builds sawtooth teeth on the seams, new side motifs and a row of stars', async () => {
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    const teeth = buildGraphicPolygons(spec({ primitive: 'side-symbols', symbol: 'triangle', count: 8, width: 0.08, sides: 'both', colors: ['#F2C94C', '#FFFFFF'] }), shape);
    expect(teeth).toHaveLength(16);
    expect(teeth[0].fill).toBe('#F2C94C');
    expect(teeth[1].fill).toBe('#FFFFFF');
    const maxX = (p: { points: Array<{ x: number }> }) => Math.max(...p.points.map((q) => q.x));
    const minX = (p: { points: Array<{ x: number }> }) => Math.min(...p.points.map((q) => q.x));
    expect(teeth.slice(0, 8).every((p) => minX(p) < 0.01 && maxX(p) > 0.06 && maxX(p) < 0.14)).toBe(true);
    expect(teeth.slice(8).every((p) => maxX(p) > 0.99 && minX(p) < 0.94)).toBe(true);
    for (const symbol of ['chevron', 'diamond', 'slash', 'circle'] as const) {
      const polys = buildGraphicPolygons(spec({ primitive: 'side-symbols', symbol, count: 4, sides: 'both' }), shape);
      expect(polys).toHaveLength(8);
    }
    // Slash bars rise to the right on the left seam and mirror on the right seam.
    const slashes = buildGraphicPolygons(spec({ primitive: 'side-symbols', symbol: 'slash', count: 1, width: 0.12, sides: 'both', x: 0.15 }), shape);
    const lean = (p: { points: Array<{ x: number; y: number }> }) => {
      const topmost = p.points.reduce((a, b) => (a.y < b.y ? a : b));
      const lowest = p.points.reduce((a, b) => (a.y > b.y ? a : b));
      return topmost.x - lowest.x;
    };
    expect(lean(slashes[0])).toBeGreaterThan(0);
    expect(lean(slashes[1])).toBeLessThan(0);
    // Side-panel ornaments accept the new motifs.
    const hatch = buildGraphicPolygons(spec({ primitive: 'side-panel', sides: 'left', ornament: 'slash', ornamentCount: 6 }), shape);
    expect(hatch.filter((p) => p.role === 'ornament')).toHaveLength(6);

    const row = buildGraphicPolygons(spec({ primitive: 'symbol-row', count: 6, y: 0.4, xStart: 0.1, xEnd: 0.9, secondaryColor: '#111111' }), shape);
    expect(row).toHaveLength(12);
    const stars = row.filter((p) => p.role === 'star');
    const cy = (p: { points: Array<{ y: number }> }) => p.points.reduce((s, q) => s + q.y, 0) / p.points.length;
    expect(stars.every((p) => Math.abs(cy(p) - 0.4) < 0.02)).toBe(true);
    const flipped = mirrorGraphicSpec(spec({ primitive: 'symbol-row', xStart: 0.1, xEnd: 0.4 }));
    expect(flipped).toMatchObject({ xStart: 0.6, xEnd: 0.9 });
  });

  it('builds honeycomb halftone strongest along both side seams', async () => {
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    const dots = buildGraphicPolygons(spec({ primitive: 'halftone', dotShape: 'hexagon', solidEdge: 'left', sides: 'both', extent: 0.3, columns: 16 }), shape);
    expect(dots.length).toBeGreaterThan(40);
    // Hexagons (a few clipped at the panel box gain a corner).
    expect(dots.every((p) => p.points.length <= 8)).toBe(true);
    expect(dots.filter((p) => p.points.length === 6).length).toBeGreaterThan(dots.length * 0.9);
    const cx = (p: { points: Array<{ x: number }> }) => p.points.reduce((s, q) => s + q.x, 0) / p.points.length;
    expect(dots.some((p) => cx(p) < 0.15)).toBe(true);
    expect(dots.some((p) => cx(p) > 0.85)).toBe(true);
    expect(dots.some((p) => cx(p) > 0.4 && cx(p) < 0.6)).toBe(false);
  });

  it('packs ornament-heavy side panels into one layer per region (document overlay cap)', async () => {
    const rendered = await graphics.render('basketball', spec({ primitive: 'side-panel', ornament: 'medallion', ornamentCount: 12, counterpart: 'same' }));
    expect(rendered.overlays).toHaveLength(2);
    expect(rendered.overlays.every((o) => o.type === 'svg')).toBe(true);
    // A plain panel pair stays as editable shapes.
    const plain = await graphics.render('basketball', spec({ primitive: 'side-panel', counterpart: 'same' }));
    expect(plain.overlays.every((o) => o.type === 'shape')).toBe(true);
  });

  it('builds painted brush bands with ragged edges, layered colors, splatter and packing', async () => {
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    const base = spec({
      primitive: 'paint-band', y: 0.5, height: 0.12, curve: 0.03, amplitude: 0.02,
      colors: ['#F2C94C', '#C8102E', '#1D4ED8'], count: 18, dotSize: 0.02, seed: 7,
    });
    const polys = buildGraphicPolygons(base, shape);
    expect(polys.length).toBeGreaterThan(20);
    polys.forEach((p) => {
      expect(inUnit(p.points)).toBe(true);
      expect(p.points.length).toBeLessThanOrEqual(32);
    });
    // One layered stroke: every paint color is present and the middle of the stroke is painted.
    expect(new Set(polys.filter((p) => p.role === 'paint-band').map((p) => p.fill))).toEqual(new Set(['#F2C94C', '#C8102E', '#1D4ED8']));
    expect(coverageOfRect(polys, { x: 0.3, y: 0.46, width: 0.4, height: 0.04 })).toBeGreaterThan(0.6);
    // The ragged edges extend past the nominal stroke thickness but stay near the band.
    const bandYs = polys.filter((p) => p.role === 'paint-band').flatMap((p) => p.points.map((q) => q.y));
    expect(Math.min(...bandYs)).toBeLessThan(0.42);
    expect(Math.max(...bandYs)).toBeGreaterThan(0.54);
    expect(Math.min(...bandYs)).toBeGreaterThan(0.32);
    expect(Math.max(...bandYs)).toBeLessThan(0.68);
    expect(coverageOfRect(polys, { x: 0.2, y: 0.24, width: 0.6, height: 0.08 })).toBe(0);
    const splatter = polys.filter((p) => p.role === 'paint-splatter');
    // Most requested droplets survive; a tiny one can fall under the minimum polygon area.
    expect(splatter.length).toBeGreaterThanOrEqual(14);
    expect(splatter.length).toBeLessThanOrEqual(18);
    expect(new Set(splatter.map((p) => p.fill)).size).toBeGreaterThan(1);
    expect(polys.filter((p) => p.role === 'paint-wisp').length).toBeGreaterThanOrEqual(2);
    // Deterministic for the same seed / id, different for another seed; count = 0 removes droplets.
    expect(buildGraphicPolygons(base, shape)).toEqual(polys);
    expect(buildGraphicPolygons({ ...base, seed: 99 }, shape)).not.toEqual(polys);
    expect(buildGraphicPolygons({ ...base, count: 0 }, shape).some((p) => p.role === 'paint-splatter')).toBe(false);
    const sparse = buildGraphicPolygons({ ...base, count: 6 }, shape).filter((p) => p.role === 'paint-splatter').length;
    expect(sparse).toBeLessThanOrEqual(6);
    const dense = buildGraphicPolygons({ ...base, count: 34 }, shape).filter((p) => p.role === 'paint-splatter').length;
    expect(dense).toBeGreaterThan(splatter.length + 8);
    // A painted band tilts with angle; the counterpart mirrors the tilt.
    expect(buildGraphicPolygons({ ...base, angle: 12 }, shape)).not.toEqual(polys);
    expect(mirrorGraphicSpec({ ...base, angle: 12 }).angle).toBe(-12);
    // Always one packed SVG layer, above the base block and under the foreground trims.
    const overlays = buildGraphicOverlays(base, shape);
    expect(overlays).toHaveLength(1);
    expect(overlays[0].type).toBe('svg');
    expect(overlays[0].zIndex).toBe(3);
    const rendered = await graphics.render('basketball', spec({ primitive: 'paint-band', counterpart: 'mirror' }));
    expect(rendered.overlays).toHaveLength(2);
    expect(rendered.overlays.every((o) => o.type === 'svg')).toBe(true);
  });
});
