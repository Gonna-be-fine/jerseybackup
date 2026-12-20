import sharp = require('sharp');
import { BoundaryService } from '../../boundary/boundary.service';
import { SvgBoundaryParser } from '../../boundary/svg-boundary.parser';
import { PlacementValidator } from '../../boundary/placement-validator.service';
import { GarmentGraphicsService } from './garment-graphics.service';
import { GraphicSpecSchema, buildGraphicPolygons } from './garment-graphics';
import { compileReferenceAnalysis } from './reference-compiler';
import { measureYokeEdges } from './reference-measure';

const GARMENT = [0.1, 0.05, 0.9, 0.95];
const [GX, GY, GW, GH] = [GARMENT[0], GARMENT[1], GARMENT[2] - GARMENT[0], GARMENT[3] - GARMENT[1]];

/** 400x600 navy jersey, red yoke whose lower edge is depth + curve * (1 - t^2) (body units), white stars inside. */
async function yokePhoto(depth: number, curve: number): Promise<Buffer> {
  const pts: string[] = [`${GX * 400},${GY * 600}`, `${(GX + GW) * 400},${GY * 600}`];
  for (let i = 0; i <= 40; i += 1) {
    const xr = 1 - i / 40;
    const t = (xr - 0.5) / 0.55;
    const yr = depth + curve * (1 - t * t);
    pts.push(`${((GX + xr * GW) * 400).toFixed(1)},${((GY + yr * GH) * 600).toFixed(1)}`);
  }
  const stars = Array.from({ length: 24 }, (_, k) => `<circle cx="${70 + (k % 8) * 37}" cy="${50 + Math.floor(k / 8) * 30}" r="5" fill="#FFFFFF"/>`).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="600"><rect width="400" height="600" fill="#181D3B"/>`
    + `<polygon points="${pts.join(' ')}" fill="#9E2A2B"/>${stars}</svg>`;
  return sharp(Buffer.from(svg)).jpeg({ quality: 90 }).toBuffer();
}

const analysis = (depth: number, curve: number) => ({
  front: {
    garmentBox: GARMENT,
    baseColor: '#181D3B',
    elements: [
      { type: 'shoulder-yoke', color: '#9E2A2B', description: 'red yoke', bbox: [0.15, GY, 0.85, GY + GH * (depth + Math.max(0, curve))], hints: { edgeShape: 'arc', depth: 'upper-chest' } },
      { type: 'halftone', color: '#FFFFFF', description: 'white stars on the yoke', bbox: [0.15, GY, 0.85, GY + GH * (depth + Math.max(0, curve) - 0.02)], hints: { motif: 'star', coverage: 'partial', density: 'dense' } },
    ],
  },
});

describe('shoulder-yoke edge measured from the photo', () => {
  it('detects a body color arching up into the yoke (inverted U)', async () => {
    const a = analysis(0.3, -0.08);
    const [m] = await measureYokeEdges(await yokePhoto(0.3, -0.08), a, 400, 600);
    expect(m.edgeShape).toBe('arc');
    expect(m.curve).toBeLessThan(-0.05);
    expect(Math.abs(m.curve + 0.08)).toBeLessThan(0.03);
    expect(Math.abs(m.depth - 0.3)).toBeLessThan(0.03);
    const hints = (a.front.elements[0] as any).hints;
    expect(hints).toMatchObject({ edgeShape: 'arc', bulge: 'up' });
    const [yoke, stars] = compileReferenceAnalysis(a).graphics;
    expect(yoke.curve!).toBeLessThan(0);
    expect(yoke.depth).toBeCloseTo(hints.depth, 3);
    expect(stars).toMatchObject({ primitive: 'halftone', boundaryCurve: yoke.curve, zIndex: 3 });
  });

  it('detects a sagging edge (U) and a straight one', async () => {
    const [down] = await measureYokeEdges(await yokePhoto(0.2, 0.08), analysis(0.2, 0.08), 400, 600);
    expect(down.curve).toBeGreaterThan(0.05);
    const [flat] = await measureYokeEdges(await yokePhoto(0.25, 0), analysis(0.25, 0), 400, 600);
    expect(flat.edgeShape).toBe('flat');
    expect(Math.abs(flat.depth - 0.25)).toBeLessThan(0.03);
  });

  it('leaves a zigzag yoke and a yoke without a box alone', async () => {
    const photo = await yokePhoto(0.3, -0.08);
    const zig = analysis(0.3, -0.08);
    (zig.front.elements[0] as any).hints.edgeShape = 'zigzag';
    expect(await measureYokeEdges(photo, zig, 400, 600)).toHaveLength(0);
    const noBox = analysis(0.3, -0.08);
    delete (noBox.front.elements[0] as any).bbox;
    expect(await measureYokeEdges(photo, noBox, 400, 600)).toHaveLength(0);
  });
});

describe('shoulder-yoke arc direction in the compiler', () => {
  const yokeOf = (hints: Record<string, unknown>, description = 'red yoke') =>
    compileReferenceAnalysis({ backVisible: false, front: { baseColor: '#181D3B', elements: [{ type: 'shoulder-yoke', color: '#9E2A2B', description, hints }] } }).graphics[0];

  it('maps bulge up to a negative curve and keeps the default sag otherwise', () => {
    expect(yokeOf({ edgeShape: 'arc', bulge: 'up' }).curve).toBeLessThan(0);
    expect(yokeOf({ edgeShape: 'arc' }, 'body color arches up into the red yoke').curve).toBeLessThan(0);
    expect(yokeOf({ edgeShape: 'arc', bulge: 'down' }).curve).toBeUndefined();
    expect(yokeOf({ edgeShape: 'flat', bulge: 'up' }).curve).toBeUndefined();
  });

  it('uses measured numbers for depth and curve', () => {
    expect(yokeOf({ edgeShape: 'arc', depth: 0.31, curve: -0.09 })).toMatchObject({ depth: 0.31, curve: -0.09 });
  });

  it('does not share one yoke texture between a curved front yoke and a flat back yoke', () => {
    const view = (hints: Record<string, unknown>) => ({ baseColor: '#181D3B', elements: [
      { type: 'shoulder-yoke', color: '#9E2A2B', description: 'red yoke', hints },
      { type: 'halftone', color: '#FFFFFF', description: 'white stars on the yoke', hints: { motif: 'star' } },
    ] });
    const { graphics } = compileReferenceAnalysis({ backVisible: true, front: view({ edgeShape: 'arc', depth: 0.43, curve: -0.11 }), back: view({ edgeShape: 'flat', depth: 0.21 }) });
    const stars = graphics.filter((g) => g.primitive === 'halftone');
    expect(stars).toHaveLength(2);
    const front = stars.find((s) => s.regionId === 'FRONT_BODY')!;
    const back = stars.find((s) => s.regionId === 'BACK_BODY')!;
    expect(front.boundaryCurve).toBeCloseTo(-0.11, 3);
    expect(back.boundaryCurve).toBeUndefined();
    expect(back.extent).toBeCloseTo(0.24, 3);
    expect(front.counterpart).not.toBe('same');
  });
});

describe('halftone boundaryCurve', () => {
  it('keeps dots inside an inverted-U yoke: the middle stops higher than the sides', async () => {
    const graphics = new GarmentGraphicsService(new BoundaryService(new SvgBoundaryParser(), new PlacementValidator()));
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    const spec = GraphicSpecSchema.parse({ id: 'stars', primitive: 'halftone', regionId: 'FRONT_BODY', color: '#FFFFFF', solidEdge: 'top', extent: 0.33, columns: 15, dotShape: 'star', minDotScale: 1, boundaryCurve: -0.1 });
    const centres = buildGraphicPolygons(spec, shape).map((p) => {
      const xs = p.points.map((q) => q.x);
      const ys = p.points.map((q) => q.y);
      return { x: (Math.min(...xs) + Math.max(...xs)) / 2, y: (Math.min(...ys) + Math.max(...ys)) / 2 };
    });
    const xs = centres.map((c) => c.x);
    const [minX, maxX] = [Math.min(...xs), Math.max(...xs)];
    const rel = (c: { x: number }) => (c.x - minX) / Math.max(1e-6, maxX - minX);
    const lowest = (cs: typeof centres) => Math.max(...cs.map((c) => c.y));
    const middle = centres.filter((c) => rel(c) > 0.4 && rel(c) < 0.6);
    const sides = centres.filter((c) => rel(c) < 0.15 || rel(c) > 0.85);
    expect(middle.length).toBeGreaterThan(0);
    expect(lowest(middle)).toBeLessThan(lowest(sides));
    const flat = buildGraphicPolygons({ ...spec, boundaryCurve: undefined }, shape);
    expect(flat.length).toBeGreaterThan(centres.length);
  });
});
