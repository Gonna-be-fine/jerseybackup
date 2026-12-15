import { BoundaryService } from '../../boundary/boundary.service';
import { PlacementValidator } from '../../boundary/placement-validator.service';
import { SvgBoundaryParser } from '../../boundary/svg-boundary.parser';
import { GarmentGraphicsService } from './garment-graphics.service';
import { GraphicSpecSchema } from './garment-graphics';
import { compileReferenceAnalysis, panelEdgeFrom } from './reference-compiler';
import { compileShortsReference } from '../garment-set/shorts-reference';

const graphics = new GarmentGraphicsService(new BoundaryService(new SvgBoundaryParser(), new PlacementValidator()));
const EDGES = ['zigzag', 'spikes', 'torn', 'wave'] as const;

describe('jagged side-panel / seam-panel edges', () => {
  it.each(EDGES)('renders a %s side panel on both jersey sides, every polygon within the point limit', async (edgeShape) => {
    for (const colors of [undefined, ['#F4AA15', '#0D6CAE', '#E61B24']]) {
      const spec = GraphicSpecSchema.parse({ id: 'side', primitive: 'side-panel', regionId: 'FRONT_BODY', color: '#F4AA15', colors, width: 0.08, sides: 'both', edgeShape, secondaryColor: '#FFFFFF' });
      const rendered = await graphics.render('basketball', spec);
      expect(rendered.overlays.length).toBeGreaterThan(0);
      for (const o of rendered.overlays) {
        if (o.type === 'shape') expect(o.points!.length).toBeLessThanOrEqual(32);
      }
    }
  });

  it.each(EDGES)('renders a %s seam panel mirrored on both legs', async (edgeShape) => {
    const spec = GraphicSpecSchema.parse({ id: 'side', primitive: 'seam-panel', regionId: 'LEFT_PANT', counterpart: 'mirror', color: '#F4AA15', width: 0.1, edgeShape, secondaryColor: '#ffffff' });
    const rendered = await graphics.render('basketball-pant', spec);
    expect(rendered.regions).toEqual(['LEFT_PANT', 'RIGHT_PANT']);
  });

  it('makes the inner edge reach further into the body than a straight panel', async () => {
    const area = async (edgeShape?: string) => {
      const spec = GraphicSpecSchema.parse({ id: 'side', primitive: 'side-panel', regionId: 'FRONT_BODY', color: '#F4AA15', width: 0.08, sides: 'left', edgeShape });
      const rendered = await graphics.render('basketball', spec);
      return Math.max(...rendered.overlays.flatMap((o) => (o.type === 'shape' ? o.points!.map((p) => p.x) : [0])));
    };
    expect(await area('spikes')).toBeGreaterThan((await area()) + 0.03);
  });
});

describe('edge recognition', () => {
  it('maps hints and descriptions to edge profiles', () => {
    expect(panelEdgeFrom('flame', '')).toBe('spikes');
    expect(panelEdgeFrom('brush', '')).toBe('torn');
    expect(panelEdgeFrom('straight', 'flame side panel')).toBeUndefined();
    expect(panelEdgeFrom(undefined, 'multicolor brush stroke side panels')).toBe('torn');
    expect(panelEdgeFrom(undefined, 'jagged sawtooth panel along the flank')).toBe('zigzag');
    expect(panelEdgeFrom(undefined, 'plain navy side panel')).toBeUndefined();
  });

  it('compiles the jersey side-panel edge hints', () => {
    const compiled = compileReferenceAnalysis({
      front: { baseColor: '#111111', elements: [{ type: 'side-panel', color: '#F25113', description: 'orange flame panels', hints: { width: 'medium', edge: 'flame', amplitude: 'large', count: 6 } }] },
      back: { baseColor: '#111111', elements: [] },
    });
    const side = compiled.graphics.find((g) => g.primitive === 'side-panel');
    expect(side).toMatchObject({ edgeShape: 'spikes', count: 6 });
    expect(side!.amplitude).toBeCloseTo(0.099);
  });

  it('compiles the shorts side edge', () => {
    const compiled = compileShortsReference({ present: true, baseColor: '#111111', side: { type: 'panel', colors: ['#F4AA15'], edge: 'zigzag', amplitude: 'small' } });
    expect(compiled.graphics[0]).toMatchObject({ primitive: 'seam-panel', edgeShape: 'zigzag', amplitude: 0.02 });
    expect(compiled.summary).toContain('侧拼片（锯齿边）');
  });
});
