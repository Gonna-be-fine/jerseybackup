import { BoundaryService } from '../../boundary/boundary.service';
import { PlacementValidator } from '../../boundary/placement-validator.service';
import { SvgBoundaryParser } from '../../boundary/svg-boundary.parser';
import { buildGraphicOverlays, buildGraphicPolygons, GraphicSpecSchema, mirrorGraphicSpec, type GraphicSpec } from './garment-graphics';
import { GarmentGraphicsService } from './garment-graphics.service';
import { compileReferenceAnalysis } from './reference-compiler';

const boundary = new BoundaryService(new SvgBoundaryParser(), new PlacementValidator());
const graphics = new GarmentGraphicsService(boundary);
const spec = (input: Partial<GraphicSpec> & Pick<GraphicSpec, 'primitive'>): GraphicSpec =>
  GraphicSpecSchema.parse({ id: 'g1', regionId: 'FRONT_BODY', color: '#2F6FE0', ...input });
const svgOf = (overlay: any) => Buffer.from(String(overlay.asset.url).split(',')[1], 'base64').toString('utf8');
const ys = (polys: Array<{ points: Array<{ y: number }> }>) => polys.flatMap((p) => p.points.map((q) => q.y));

describe('samples/1216 graphics', () => {
  it('stripe-fade: horizontal lines from the hem get thinner and stop at the extent', async () => {
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    const polys = buildGraphicPolygons(spec({ primitive: 'stripe-fade', solidEdge: 'bottom', extent: 0.5, count: 10, minDotScale: 0.1 }), shape);
    expect(polys).toHaveLength(10);
    expect(Math.min(...ys(polys))).toBeGreaterThan(0.45);
    const thickness = polys.map((p) => Math.max(...p.points.map((q) => q.y)) - Math.min(...p.points.map((q) => q.y)));
    expect(thickness[1]).toBeGreaterThan(thickness[9] * 3);
    const along = buildGraphicPolygons(spec({ primitive: 'stripe-fade', orientation: 'along', solidEdge: 'bottom', extent: 0.6, count: 8 }), shape);
    expect(along).toHaveLength(8);
    expect(Math.min(...ys(along))).toBeGreaterThan(0.35);
  });

  it('wave-lines and scale-pattern ship as one SVG layer pinned to the full region', async () => {
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    for (const s of [
      spec({ primitive: 'wave-lines', count: 20, frequency: 3 }),
      spec({ primitive: 'wave-lines', lineStyle: 'contour', count: 12, solidEdge: 'bottom', extent: 0.5 }),
      spec({ primitive: 'scale-pattern', secondaryColor: '#111111', solidEdge: 'bottom', extent: 0.35 }),
    ]) {
      const overlays = buildGraphicOverlays(s, shape);
      expect(overlays).toHaveLength(1);
      expect(overlays[0].type).toBe('svg');
      const svg = svgOf(overlays[0]);
      // The frontend groups by content bounds: the frame rect keeps the layer in place.
      expect(svg).toMatch(/<rect x="0" y="0" width="\d+" height="\d+" fill="#ffffff" fill-opacity="0"\/>/);
      expect(svg.length).toBeLessThan(80_000);
    }
    const waves = svgOf(buildGraphicOverlays(spec({ primitive: 'wave-lines', count: 20 }), shape)[0]);
    expect((waves.match(/<polyline/g) || []).length).toBeGreaterThanOrEqual(20);
    const scales = svgOf(buildGraphicOverlays(spec({ primitive: 'scale-pattern', columns: 8 }), shape)[0]);
    expect(scales).toContain('<use href="#s0"');
  });

  it('every packed polygon layer carries the frame rect too', async () => {
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    const dots = buildGraphicOverlays(spec({ primitive: 'halftone', solidEdge: 'bottom', extent: 0.3 }), shape);
    expect(svgOf(dots[0])).toContain('fill-opacity="0"');
  });

  it('sunburst: two corner fans that open upward and do not cross the centre line', async () => {
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    const rays = buildGraphicPolygons(spec({ primitive: 'sunburst', sides: 'both', count: 10 }), shape);
    // The outermost rays of each fan leave the panel and are clipped away.
    expect(rays.length).toBeGreaterThanOrEqual(14);
    const left = rays.filter((p) => p.points[0].x < 0.5).flatMap((p) => p.points.map((q) => q.x));
    const right = rays.filter((p) => p.points[0].x >= 0.5).flatMap((p) => p.points.map((q) => q.x));
    expect(Math.max(...left)).toBeLessThan(0.75);
    expect(Math.min(...right)).toBeGreaterThan(0.25);
    expect(Math.min(...ys(rays))).toBeGreaterThan(0.3);
  });

  it('ornament-band: side borders follow both seams, rows cover the body, all motifs build', async () => {
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    for (const motif of ['diamond-chain', 'zigzag', 'triangles', 'stepped', 'greek-key', 'arrows'] as const) {
      const sides = buildGraphicPolygons(spec({ primitive: 'ornament-band', motif, secondaryColor: '#111111' }), shape);
      expect(sides.length).toBeGreaterThan(10);
      const xs = sides.filter((p) => p.role === 'ornament').flatMap((p) => p.points.map((q) => q.x));
      expect(Math.min(...xs)).toBeLessThan(0.2);
      expect(Math.max(...xs)).toBeGreaterThan(0.8);
      expect(xs.some((x) => x > 0.3 && x < 0.7)).toBe(false);
    }
    const rows = buildGraphicPolygons(spec({ primitive: 'ornament-band', layout: 'rows', motif: 'stepped', height: 0.05 }), shape);
    expect(Math.min(...ys(rows))).toBeLessThan(0.1);
    expect(buildGraphicOverlays(spec({ primitive: 'ornament-band', layout: 'rows' }), shape)).toHaveLength(1);
    const mirrored = mirrorGraphicSpec(spec({ primitive: 'ornament-band', sides: 'left' }));
    expect(mirrored.sides).toBe('right');
  });

  it('halftone: star / cross / checker motifs and dissolve', async () => {
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    // Fields rising from the side seams use the same dot size as a hem field.
    const hem = buildGraphicPolygons(spec({ primitive: 'halftone', solidEdge: 'bottom', extent: 0.3, columns: 16, minDotScale: 1 }), shape);
    const seams = buildGraphicPolygons(spec({ primitive: 'halftone', solidEdge: 'left', sides: 'both', extent: 0.3, columns: 16, minDotScale: 1 }), shape);
    const width = (p: { points: Array<{ x: number }> }) => Math.max(...p.points.map((q) => q.x)) - Math.min(...p.points.map((q) => q.x));
    expect(width(seams[0])).toBeLessThan(width(hem[0]) * 1.3);
    const stars = buildGraphicPolygons(spec({ primitive: 'halftone', dotShape: 'star', solidEdge: 'top', extent: 0.3, columns: 10 }), shape);
    expect(stars.length).toBeGreaterThan(20);
    expect(stars[0].points.length).toBe(10);
    const cross = buildGraphicPolygons(spec({ primitive: 'halftone', dotShape: 'cross', columns: 8 }), shape);
    expect(cross[0].points.length).toBe(12);
    const full = buildGraphicPolygons(spec({ primitive: 'halftone', dotShape: 'square', solidEdge: 'bottom', extent: 0.4, columns: 14 }), shape);
    const checker = buildGraphicPolygons(spec({ primitive: 'halftone', dotShape: 'checker', solidEdge: 'bottom', extent: 0.4, columns: 14 }), shape);
    expect(checker.length).toBeLessThan(full.length * 0.7);
    const dissolved = buildGraphicPolygons(spec({ primitive: 'halftone', dotShape: 'square', solidEdge: 'bottom', extent: 0.4, columns: 14, sizeJitter: 0.5 }), shape);
    expect(dissolved.length).toBeLessThan(full.length * 0.8);
    // Deterministic for the same id.
    expect(buildGraphicPolygons(spec({ primitive: 'halftone', dotShape: 'square', solidEdge: 'bottom', extent: 0.4, columns: 14, sizeJitter: 0.5 }), shape)).toEqual(dissolved);
  });

  it('halftone yStart / yEnd confine a field to a band of the panel height', async () => {
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    const all = buildGraphicPolygons(spec({ primitive: 'halftone', dotShape: 'checker', solidEdge: 'left', sides: 'both', extent: 0.13, columns: 30 }), shape);
    const lower = buildGraphicPolygons(spec({ primitive: 'halftone', dotShape: 'checker', solidEdge: 'left', sides: 'both', extent: 0.13, columns: 30, yStart: 0.66 }), shape);
    const mid = buildGraphicPolygons(spec({ primitive: 'halftone', dotShape: 'checker', solidEdge: 'left', sides: 'both', extent: 0.13, columns: 30, yStart: 0.4, yEnd: 0.6 }), shape);
    const cy = (p: { points: Array<{ y: number }> }) => p.points.reduce((s, q) => s + q.y, 0) / p.points.length;
    expect(lower.length).toBeGreaterThan(20);
    expect(lower.length).toBeLessThan(all.length * 0.5);
    expect(Math.min(...lower.map(cy))).toBeGreaterThan(0.62);
    expect(Math.min(...mid.map(cy))).toBeGreaterThan(0.36);
    expect(Math.max(...mid.map(cy))).toBeLessThan(0.64);
  });

  it('renders through the service on front + back', async () => {
    for (const s of [
      spec({ primitive: 'stripe-fade', counterpart: 'same' }),
      spec({ primitive: 'wave-lines', counterpart: 'same' }),
      spec({ primitive: 'scale-pattern', counterpart: 'same' }),
      spec({ primitive: 'sunburst', sides: 'both', counterpart: 'mirror' }),
      spec({ primitive: 'ornament-band', counterpart: 'mirror' }),
    ]) {
      const r = await graphics.render('basketball', s);
      expect(r.regions).toEqual(['FRONT_BODY', 'BACK_BODY']);
      expect(r.overlays.length).toBeGreaterThan(0);
    }
  });
});

describe('reference compiler: samples/1216 element types', () => {
  const compile = (elements: any[], view: any = {}) =>
    compileReferenceAnalysis({ backVisible: false, front: { baseColor: '#1B2040', ...view, elements } }).graphics;

  it('maps horizontal "pinstripes" to stripe-fade instead of clamping them to 40 degrees', () => {
    const [g] = compile([{ type: 'pinstripes', color: '#2F6FE0', description: 'horizontal stripes getting thinner toward the chest', hints: { angle: 90, count: 14 } }]);
    expect(g).toMatchObject({ primitive: 'stripe-fade', orientation: 'across', solidEdge: 'bottom', count: 14, minDotScale: 0.15 });
    const [v] = compile([{ type: 'pinstripes', color: '#2F6FE0', description: 'thin vertical pinstripes', hints: { angle: 0, count: 9 } }]);
    expect(v.primitive).toBe('pinstripes');
  });

  it('compiles stripe-fade, wave-lines, scale-pattern, sunburst and ornament-band elements', () => {
    const gs = compile([
      { type: 'stripe-fade', color: '#B8400A', hints: { orientation: 'along', solidEdge: 'bottom', coverage: 'most', count: 12 } },
      { type: 'wave-lines', color: '#8A1C22', description: 'op-art wavy lines fading up from the hem', hints: { style: 'wave', solidEdge: 'bottom', coverage: 'most', count: 24, waves: 3, amplitude: 'medium' } },
      { type: 'scale-pattern', color: '#F26B1D', hints: { solidEdge: 'bottom', coverage: 'partial', size: 'small', rings: 3 } },
      { type: 'sunburst', color: '#FFFFFF', hints: { origin: 'both-corners', count: 9, rayWidth: 'thin' } },
      { type: 'ornament-band', color: '#C9A45A', description: 'gold geometric tribal border of stepped pyramids down both side seams', hints: { layout: 'side-bands', width: 'narrow', backgroundColor: '#1E5B3A' } },
    ]);
    expect(gs.map((g) => g.primitive)).toEqual(['stripe-fade', 'wave-lines', 'scale-pattern', 'sunburst', 'ornament-band']);
    expect(gs[0]).toMatchObject({ orientation: 'along', extent: 0.8, minDotScale: 0.15 });
    expect(gs[1]).toMatchObject({ lineStyle: 'wave', count: 24, frequency: 3, amplitude: 0.03, minDotScale: 0.2 });
    expect(gs[2]).toMatchObject({ solidEdge: 'bottom', extent: 0.3, columns: 11, count: 3, secondaryColor: '#1B2040' });
    expect(gs[3]).toMatchObject({ sides: 'both', count: 9, width: 0.3 });
    expect(gs[4]).toMatchObject({ motif: 'stepped', layout: 'side-bands', width: 0.06, sides: 'both', secondaryColor: '#1E5B3A' });
  });

  it('reads all-over tribal rows, checker / star halftones and dissolving pixels', () => {
    const gs = compile([
      { type: 'ornament-band', color: '#7A4A2A', description: 'all-over aztec pattern of zigzag and diamond rows', hints: { colors: ['#7A4A2A', '#3A2416'] } },
      { type: 'halftone', color: '#111111', description: 'black checkerboard squares rising from the hem at the sides', hints: { largestAt: 'sides' } },
      { type: 'halftone', color: '#FFFFFF', hints: { motif: 'star', largestAt: 'top', coverage: 'partial' } },
      { type: 'halftone', color: '#FFFFFF', description: 'white pixel blocks scattering along the side seams', hints: { motif: 'square', largestAt: 'sides' } },
    ]);
    expect(gs[0]).toMatchObject({ primitive: 'ornament-band', layout: 'rows', motif: 'zigzag', colors: ['#7A4A2A', '#3A2416'] });
    expect(gs[1]).toMatchObject({ dotShape: 'checker', sides: 'both' });
    expect(gs[2]).toMatchObject({ dotShape: 'star', solidEdge: 'top' });
    expect(gs[3]).toMatchObject({ dotShape: 'square', sizeJitter: 0.3 });
  });

  it('turns custom-shape descriptions into the new primitives', () => {
    const view = { garmentBox: [0, 0, 1, 1] };
    const single = compile([
      { type: 'custom-shape', color: '#1E7B3A', description: 'large green star with a white outline on the lower front', bbox: [0.1, 0.6, 0.45, 0.9], hints: { outlineColor: '#FFFFFF' } },
    ], view);
    expect(single[0]).toMatchObject({ primitive: 'symbol-row', symbol: 'star', count: 1, secondaryColor: '#FFFFFF' });
    expect(single[0].width).toBeCloseTo(0.3325, 3);
    expect(single[0].y).toBeCloseTo(0.75, 3);
    const inYoke = compileReferenceAnalysis({ backVisible: false, front: { baseColor: '#1B2746', elements: [
      { type: 'shoulder-yoke', color: '#C42127', hints: { depth: 'upper-chest' } },
      { type: 'halftone', color: '#FFFFFF', description: 'white star pattern on the shoulder yoke', hints: { motif: 'star', coverage: 'full' } },
    ] } }).graphics;
    expect(inYoke[1]).toMatchObject({ primitive: 'halftone', dotShape: 'star', solidEdge: 'top', zIndex: 3 });
    expect(inYoke[1].extent).toBeCloseTo(0.31, 3); // depth 0.22 + 0.01 + default arc sag 0.08
    expect(inYoke[1].boundaryCurve).toBeCloseTo(0.08, 3);
    const gs = compile([
      { type: 'custom-shape', color: '#FFFFFF', description: 'white radial rays fanning from the lower right corner' },
      { type: 'custom-shape', color: '#3B2D63', description: 'seigaiha fish scale pattern all over' },
    ]);
    expect(gs[0]).toMatchObject({ primitive: 'sunburst', from: 'right-hem' });
    expect(gs[1]).toMatchObject({ primitive: 'scale-pattern', secondaryColor: '#1B2040' });
  });
});
