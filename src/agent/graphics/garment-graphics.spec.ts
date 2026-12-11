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

  it('clips polygons to the unit square', () => {
    const clipped = clipToUnitSquare([{ x: -1, y: 0.5 }, { x: 2, y: 0.5 }, { x: 2, y: 2 }, { x: -1, y: 2 }]);
    expect(inUnit(clipped)).toBe(true);
    expect(clipped.length).toBeGreaterThanOrEqual(4);
  });
});
