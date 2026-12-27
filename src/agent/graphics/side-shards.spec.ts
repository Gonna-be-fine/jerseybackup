import { BoundaryService } from '../../boundary/boundary.service';
import { PlacementValidator } from '../../boundary/placement-validator.service';
import { SvgBoundaryParser } from '../../boundary/svg-boundary.parser';
import { GarmentGraphicsService } from './garment-graphics.service';
import {
  buildGraphicOverlays,
  buildGraphicPolygons,
  coverageOfRect,
  GraphicSpecSchema,
  mirrorGraphicSpec,
  seamXAt,
  type GraphicSpec,
} from './garment-graphics';
import { compileReferenceAnalysis } from './reference-compiler';
import { routeReferenceAnalysis } from './reference-artwork';

const boundary = new BoundaryService(new SvgBoundaryParser(), new PlacementValidator());
const graphics = new GarmentGraphicsService(boundary);
const spec = (input: Partial<GraphicSpec> & Pick<GraphicSpec, 'primitive'>): GraphicSpec =>
  GraphicSpecSchema.parse({ id: 'g1', regionId: 'FRONT_BODY', color: '#E8B430', ...input });
const inUnit = (points: Array<{ x: number; y: number }>) =>
  points.every((p) => p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1);
const maxX = (p: { points: Array<{ x: number }> }) => Math.max(...p.points.map((q) => q.x));
const minX = (p: { points: Array<{ x: number }> }) => Math.min(...p.points.map((q) => q.x));
const minY = (p: { points: Array<{ y: number }> }) => Math.min(...p.points.map((q) => q.y));
const maxY = (p: { points: Array<{ y: number }> }) => Math.max(...p.points.map((q) => q.y));

const LAYERS = ['#0E8A45', '#FFFFFF', '#111111'];

describe('side-shards (layered lightning / crystal side graphics)', () => {
  it('builds nested jagged shard layers down both jersey side seams', async () => {
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    const base = spec({
      primitive: 'side-shards', color: LAYERS[0], colors: LAYERS,
      width: 0.18, count: 4, amplitude: 0.1, cut: 'angled', taper: 0.1, seed: 12,
    });
    const polys = buildGraphicPolygons(base, shape);
    expect(polys).toHaveLength(6);
    expect(polys.map((p) => p.role)).toEqual([
      'left-shard-layer-1', 'left-shard-layer-2', 'left-shard-layer-3',
      'right-shard-layer-1', 'right-shard-layer-2', 'right-shard-layer-3',
    ]);
    expect(polys.map((p) => p.fill)).toEqual([...LAYERS, ...LAYERS]);
    polys.forEach((p) => {
      expect(inUnit(p.points)).toBe(true);
      expect(p.points.length).toBeLessThanOrEqual(32);
    });
    const left = polys.slice(0, 3);
    const right = polys.slice(3);
    // Each side stays on its own flank: left polygons left of centre, right polygons right of centre.
    expect(left.every((p) => maxX(p) < 0.45)).toBe(true);
    expect(right.every((p) => minX(p) > 0.55)).toBe(true);
    // Outer silhouettes reach further into the body; inner layers nest toward the seam.
    expect(maxX(left[0])).toBeGreaterThan(maxX(left[1]) + 0.01);
    expect(maxX(left[1])).toBeGreaterThan(maxX(left[2]) + 0.01);
    expect(minX(right[0])).toBeLessThan(minX(right[1]) - 0.01);
    expect(minX(right[1])).toBeLessThan(minX(right[2]) - 0.01);
    // The inner edge is jagged: many distinct x positions form the sharp teeth.
    expect(new Set(left[0].points.map((p) => p.x.toFixed(4))).size).toBeGreaterThan(6);
    // The graphic runs from the armpit down to the hem and hugs the seam.
    expect(minY(left[0])).toBeLessThan(0.4);
    expect(maxY(left[0])).toBeGreaterThan(0.97);
    expect(coverageOfRect([left[0]], { x: 0.006, y: 0.55, width: 0.006, height: 0.3 })).toBe(1);
    expect(coverageOfRect([left[0]], { x: 0.28, y: 0.55, width: 0.06, height: 0.3 })).toBe(0);
  });

  it('honours count, colors, sides, seed, taper, cut and startAt parameters', async () => {
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    const base = spec({ primitive: 'side-shards', colors: LAYERS, width: 0.16, count: 4, amplitude: 0.08, seed: 5 });
    // count 6 stays within the 32-point polygon cap (one layer, one side).
    const dense = buildGraphicPolygons(spec({ primitive: 'side-shards', sides: 'left', count: 6, width: 0.16 }), shape);
    expect(dense).toHaveLength(1);
    expect(dense[0].points.length).toBeGreaterThan(20);
    expect(dense[0].points.length).toBeLessThanOrEqual(32);
    // One color -> one layer, secondaryColor -> two layers, colors -> that many layers.
    const single = buildGraphicPolygons(spec({ primitive: 'side-shards', sides: 'left', color: '#2E9E4A' }), shape);
    expect(single).toHaveLength(1);
    expect(single[0].fill).toBe('#2E9E4A');
    const two = buildGraphicPolygons(spec({ primitive: 'side-shards', sides: 'left', color: '#2E9E4A', secondaryColor: '#FFFFFF' }), shape);
    expect(two.map((p) => p.fill)).toEqual(['#2E9E4A', '#FFFFFF']);
    // sides left / right each build only that flank; mirroring swaps them.
    const leftOnly = buildGraphicPolygons(spec({ primitive: 'side-shards', sides: 'left', colors: ['#2E9E4A', '#FFFFFF'] }), shape);
    expect(leftOnly).toHaveLength(2);
    expect(leftOnly.every((p) => p.role.startsWith('left-'))).toBe(true);
    const rightOnly = buildGraphicPolygons(spec({ primitive: 'side-shards', sides: 'right', colors: ['#2E9E4A', '#FFFFFF'] }), shape);
    expect(rightOnly).toHaveLength(2);
    expect(rightOnly.every((p) => p.role.startsWith('right-'))).toBe(true);
    expect(mirrorGraphicSpec(spec({ primitive: 'side-shards', sides: 'left', colors: LAYERS, width: 0.12 })))
      .toMatchObject({ sides: 'right', colors: LAYERS, width: 0.12 });
    // Deterministic layout: same seed = same shapes, another seed differs.
    expect(buildGraphicPolygons(base, shape)).toEqual(buildGraphicPolygons({ ...base }, shape));
    expect(buildGraphicPolygons({ ...base, seed: 61 }, shape)).not.toEqual(buildGraphicPolygons(base, shape));
    // Straight vs angled top, and starting at the waist instead of the armpit.
    const straight = buildGraphicPolygons({ ...base, cut: 'straight' }, shape);
    const angled = buildGraphicPolygons({ ...base, cut: 'angled' }, shape);
    expect(angled).not.toEqual(straight);
    expect(minY(angled[0])).toBeLessThan(0.4);
    const waist = buildGraphicPolygons({ ...base, startAt: 'waist' }, shape);
    expect(minY(waist[0])).toBeGreaterThan(minY(straight[0]) + 0.15);
    expect(maxY(waist[0])).toBeGreaterThan(0.97);
    // Positive taper widens the shards toward the hem, negative narrows them.
    const wide = buildGraphicPolygons({ ...base, sides: 'left', colors: ['#2E9E4A'], taper: 0.4 }, shape);
    const narrow = buildGraphicPolygons({ ...base, sides: 'left', colors: ['#2E9E4A'], taper: -0.4 }, shape);
    const bottomReach = (p: { points: Array<{ x: number; y: number }> }) => Math.max(...p.points.filter((q) => q.y > 0.9).map((q) => q.x));
    expect(bottomReach(wide[0])).toBeGreaterThan(bottomReach(narrow[0]) + 0.04);
    expect(maxX(wide[0])).toBeGreaterThanOrEqual(maxX(narrow[0]));
  });

  it('renders as layered editable polygons above the base and validates schema hints', async () => {
    const base = spec({ primitive: 'side-shards', colors: LAYERS, width: 0.18, count: 4, counterpart: 'mirror' });
    const rendered = await graphics.render('basketball', base);
    expect(rendered.overlays).toHaveLength(12); // 3 layers x 2 sides x front/back
    expect(rendered.overlays.every((o) => o.type === 'shape' && o.zIndex === 2)).toBe(true);
    expect(new Set(rendered.overlays.flatMap((o) => (o.type === 'shape' ? [o.fill] : [])))).toEqual(new Set(LAYERS));
    const overlays = buildGraphicOverlays(base, await graphics.getRegionShape('basketball', 'FRONT_BODY'));
    expect(overlays.map((o) => (o.type === 'shape' ? o.description : ''))).toEqual([
      'side-shards left-shard-layer-1', 'side-shards left-shard-layer-2', 'side-shards left-shard-layer-3',
      'side-shards right-shard-layer-1', 'side-shards right-shard-layer-2', 'side-shards right-shard-layer-3',
    ]);
    expect(() => GraphicSpecSchema.parse({ id: 'g1', regionId: 'FRONT_BODY', primitive: 'side-shards', color: '#111111', colors: Array(7).fill('#111111') })).toThrow();
    expect(() => GraphicSpecSchema.parse({ id: 'g1', regionId: 'FRONT_BODY', primitive: 'side-shards', color: '#111111', amplitude: 0.5 })).toThrow();
  });

  it('compiles explicit side-shards elements and infers layered shard descriptions', () => {
    const explicit = compileReferenceAnalysis({
      backVisible: false,
      front: {
        baseColor: '#111111',
        elements: [{
          type: 'side-shards', color: LAYERS[0], description: 'green white and black layered jagged lightning shards down both side seams',
          hints: { width: 'wide', count: 6, amplitude: 'large', cut: 'angled', colors: LAYERS, taper: 0.2, seed: 42 },
        }],
      },
    });
    expect(explicit.unresolved).toHaveLength(0);
    expect(explicit.graphics[0]).toMatchObject({
      primitive: 'side-shards', color: LAYERS[0], colors: LAYERS,
      width: 0.22, count: 6, amplitude: 0.115, cut: 'angled', sides: 'both', taper: 0.2, seed: 42,
    });
    const shape = compileReferenceAnalysis({
      backVisible: false,
      front: {
        baseColor: '#111111',
        elements: [{
          type: 'custom-shape', color: LAYERS[0],
          description: 'Layered jagged lightning shard side graphic running down both side seams, green outer silhouette with white and black nested layers',
          hints: { count: 4, colors: LAYERS },
        }],
      },
    });
    expect(shape.unresolved).toHaveLength(0);
    expect(shape.graphics[0]).toMatchObject({ primitive: 'side-shards', colors: LAYERS, count: 4, sides: 'both' });
    const fromPanel = compileReferenceAnalysis({
      backVisible: false,
      front: {
        baseColor: '#111111',
        elements: [{
          type: 'side-panel', color: LAYERS[0],
          description: 'multi-color layered lightning shard side graphics along both side seams',
          hints: { width: 'narrow', colors: LAYERS },
        }],
      },
    });
    expect(fromPanel.unresolved).toHaveLength(0);
    expect(fromPanel.graphics[0]).toMatchObject({ primitive: 'side-shards', colors: LAYERS, width: 0.09 });
  });

  it('stays a structural vector when the rest of the jersey is generated as artwork', () => {
    const routed = routeReferenceAnalysis({
      backVisible: false,
      front: {
        garmentBox: [0.1, 0.1, 0.5, 0.7],
        baseColor: '#111111',
        artwork: { present: true, description: 'tone-on-tone damask all over the body', printKind: 'repeat', bbox: [0.12, 0.2, 0.46, 0.58] },
        elements: [{
          type: 'side-shards', color: LAYERS[0], description: 'green white black layered jagged lightning shards down both side seams',
          bbox: [0.12, 0.36, 0.46, 0.58], hints: { colors: LAYERS },
        }],
      },
    });
    expect(routed.routing.front).toMatchObject({ mode: 'image', vectorElements: ['side-shards'] });
    expect(routed.front.elements.map((e: any) => e.type)).toEqual(['complex-artwork', 'side-shards']);
  });

  it('on a pant leg, anchors to the template outer side seam instead of the outline edges', async () => {
    const leg = await graphics.getRegionShape('basketball-pant', 'LEFT_PANT');
    const seamMid = seamXAt(leg, 0.5);
    const base = spec({
      regionId: 'LEFT_PANT', primitive: 'side-shards', color: LAYERS[0], colors: LAYERS,
      width: 0.16, count: 4, amplitude: 0.08, seed: 7,
    });
    const polys = buildGraphicPolygons(base, leg);
    expect(polys.length).toBeGreaterThan(0);
    // Every layer's outer edge rides the seam, not the leg outline (far from it).
    const outerXs = polys.filter((p) => p.role === 'left-shard-layer-1').flatMap((p) => p.points.slice(0, 5).map((q) => q.x));
    expect(Math.min(...outerXs.map((x) => Math.abs(x - seamMid)))).toBeLessThan(0.1);
    polys.forEach((p) => expect(inUnit(p.points)).toBe(true));

    const right = buildGraphicPolygons(spec({ ...base, sides: 'right' }), leg);
    expect(right.some((p) => p.role.startsWith('right-shard'))).toBe(true);
  });
});
