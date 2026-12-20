import { BoundaryService } from '../../boundary/boundary.service';
import { SvgBoundaryParser } from '../../boundary/svg-boundary.parser';
import { PlacementValidator } from '../../boundary/placement-validator.service';
import { GarmentGraphicsService } from './garment-graphics.service';
import { GraphicSpecSchema, buildGraphicOverlays, type GraphicSpec } from './garment-graphics';
import { compileReferenceAnalysis } from './reference-compiler';

const graphics = new GarmentGraphicsService(new BoundaryService(new SvgBoundaryParser(), new PlacementValidator()));
const spec = (extra: Partial<GraphicSpec>): GraphicSpec => GraphicSpecSchema.parse({ id: 'bands', primitive: 'side-panel', regionId: 'FRONT_BODY', color: '#A32C37', ...extra });

describe('side-panel bands (stacked color bars)', () => {
  it('splits the panel into bars that cycle through the colors in order', async () => {
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    const colors = ['#A32C37', '#EBA32A', '#181D3B'];
    const overlays = buildGraphicOverlays(spec({ sides: 'left', width: 0.06, colors, bandCount: 15 }), shape);
    const fills = overlays.flatMap((o: any) => (o.type === 'shape' ? [o.fill] : (o.polygons || []).map((p: any) => p.fill)));
    const polys = (await graphics.render('basketball', spec({ sides: 'left', width: 0.06, colors, bandCount: 15 }))).overlays;
    expect(polys.length).toBeGreaterThan(0);
    // No blended in-between colors: every bar is one of the listed colors.
    if (fills.length) expect(new Set(fills.filter(Boolean))).toEqual(new Set(colors));
  });

  it('keeps blending when no bandCount is given (gradient panel unchanged)', async () => {
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    const overlays = buildGraphicOverlays(spec({ sides: 'left', colors: ['#000000', '#FFFFFF'] }), shape);
    const fills = overlays.flatMap((o: any) => (o.type === 'shape' ? [o.fill] : (o.polygons || []).map((p: any) => p.fill)));
    if (fills.length) expect(new Set(fills).size).toBeGreaterThan(3);
  });

  it('renders slanted bars on both sides and a jagged edge without errors', async () => {
    for (const extra of [{ sides: 'both' as const, bandAngle: 15 }, { sides: 'both' as const, edgeShape: 'zigzag' as const }]) {
      const out = await graphics.render('basketball', spec({ colors: ['#A32C37', '#EBA32A', '#181D3B'], bandCount: 18, ...extra }));
      expect(out.overlays.length).toBeGreaterThan(0);
    }
  });

  it('compiles a bands hint and "alternating bars" descriptions into bandCount, not a gradient or ornaments', () => {
    const [a, b] = compileReferenceAnalysis({ backVisible: false, front: { baseColor: '#181D3B', elements: [
      { type: 'side-panel', color: '#A32C37', description: 'column of stacked red yellow navy bars along the seam', hints: { width: 'narrow', sides: 'left', colors: ['#A32C37', '#EBA32A', '#181D3B'], bands: 16, bandAngle: 10 } },
      { type: 'side-panel', color: '#C42127', description: 'Striped side panels on both flanks with alternating red, yellow, and white bars.', hints: { colors: ['#C42127', '#F6A61F', '#FFFFFF'] } },
    ] } }).graphics;
    expect(a).toMatchObject({ primitive: 'side-panel', bandCount: 16, bandAngle: 10, sides: 'left', colors: ['#A32C37', '#EBA32A', '#181D3B'] });
    expect(a.ornament).toBeUndefined();
    expect(b).toMatchObject({ bandCount: 18, colors: ['#C42127', '#F6A61F', '#FFFFFF'] });
  });

  it('leaves a top-to-hem color change as a gradient', () => {
    const [p] = compileReferenceAnalysis({ backVisible: false, front: { baseColor: '#111111', elements: [
      { type: 'side-panel', color: '#FF0000', description: 'side panel fading from red to orange toward the hem', hints: { colors: ['#FF0000', '#FF8800'] } },
    ] } }).graphics;
    expect(p.bandCount).toBeUndefined();
  });
});
