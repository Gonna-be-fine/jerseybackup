import { BoundaryService } from '../../boundary/boundary.service';
import { PlacementValidator } from '../../boundary/placement-validator.service';
import { SvgBoundaryParser } from '../../boundary/svg-boundary.parser';
import { JerseyBoundaryTools } from '../../ai/tools/jersey-boundary.tools';
import { JerseyDesignStateService } from '../jersey-design-state.service';
import {
  buildGraphicPolygons,
  clipToUnitSquare,
  coverageOfRect,
  GraphicSpecSchema,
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

  it('builds a stepped gradient with decreasing opacity', async () => {
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    const rendered = await graphics.render('basketball', spec({ primitive: 'gradient-fade', steps: 6, extent: 0.4, opacity: 0.8 }));
    const front = rendered.overlays.filter((o) => o.regionId === 'FRONT_BODY');
    expect(front).toHaveLength(6);
    const opacities = front.map((o) => o.opacity);
    expect(opacities[0]).toBeCloseTo(0.8, 3);
    for (let i = 1; i < opacities.length; i += 1) expect(opacities[i]).toBeLessThan(opacities[i - 1]);
    // Nothing above the extent.
    expect(coverageOfRect(front, { x: 0.3, y: 0.3, width: 0.4, height: 0.2 })).toBe(0);
    expect(shape.hemY).toBeGreaterThan(0.95);
  });

  it('builds halftone dots that shrink away from the solid edge and caps the count', async () => {
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    const dots = buildGraphicPolygons(spec({ primitive: 'halftone', columns: 8, rows: 5, extent: 0.4 }), shape);
    expect(dots.length).toBeGreaterThan(20);
    expect(dots.length).toBeLessThanOrEqual(40);
    const size = (p: { points: Array<{ x: number }> }) => Math.max(...p.points.map((q) => q.x)) - Math.min(...p.points.map((q) => q.x));
    const cx = (p: { points: Array<{ x: number }> }) => p.points.reduce((s, q) => s + q.x, 0) / p.points.length;
    const central = dots.filter((d) => cx(d) > 0.12 && cx(d) < 0.88); // edge dots are clipped by the panel
    const bottom = central.filter((d) => d.points[0].y > 0.9);
    const top = central.filter((d) => d.points[0].y < 0.75);
    expect(Math.min(...bottom.map(size))).toBeGreaterThan(Math.max(...top.map(size)));
    expect(() => buildGraphicPolygons(spec({ primitive: 'halftone', columns: 12, rows: 8 }), shape)).toThrow(/exceeds/);
  });

  it('mirrors a side-anchored gradient onto the opposite edge of the back', async () => {
    const rendered = await graphics.render(
      'basketball',
      spec({ primitive: 'gradient-fade', solidEdge: 'left', extent: 0.3, counterpart: 'mirror' }),
    );
    const back = rendered.overlays.filter((o) => o.regionId === 'BACK_BODY');
    const strongest = back.reduce((a, b) => (a.opacity >= b.opacity ? a : b));
    expect(Math.min(...strongest.points.map((p) => p.x))).toBeGreaterThan(0.8);
  });
});
