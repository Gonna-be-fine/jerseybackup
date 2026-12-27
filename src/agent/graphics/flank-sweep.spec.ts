import sharp = require('sharp');
import { BoundaryService } from '../../boundary/boundary.service';
import { PlacementValidator } from '../../boundary/placement-validator.service';
import { SvgBoundaryParser } from '../../boundary/svg-boundary.parser';
import { GarmentGraphicsService } from './garment-graphics.service';
import {
  buildGraphicOverlays,
  buildGraphicPolygons,
  GraphicSpecSchema,
  mirrorGraphicSpec,
  seamXAt,
  type GraphicSpec,
} from './garment-graphics';
import { compileReferenceAnalysis } from './reference-compiler';
import { routeReferenceAnalysis } from './reference-artwork';
import { measureFlankSides } from './reference-measure';

const boundary = new BoundaryService(new SvgBoundaryParser(), new PlacementValidator());
const graphics = new GarmentGraphicsService(boundary);
const spec = (input: Partial<GraphicSpec> & Pick<GraphicSpec, 'primitive'>): GraphicSpec =>
  GraphicSpecSchema.parse({ id: 'g1', regionId: 'FRONT_BODY', color: '#1A243B', ...input });
const inUnit = (points: Array<{ x: number; y: number }>) =>
  points.every((p) => p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1);
const roles = (specification: GraphicSpec, shape: Awaited<ReturnType<GarmentGraphicsService['getRegionShape']>>) =>
  buildGraphicPolygons(specification, shape).map((p) => p.role);

const NAVY = '#1A243B';
const GOLD = '#F5CC3B';
const WHITE = '#FFFFFF';

describe('flank-sweep (diagonal side sweep with fan-hatched outer wedge)', () => {
  it('builds one diagonal band from chest to hem plus its outer white wedge and fan lines', async () => {
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    const base = spec({
      primitive: 'flank-sweep', color: NAVY, secondaryColor: WHITE,
      width: 0.095, reach: 0.55, sides: 'left', count: 12, cut: 'angled',
    });
    const polys = buildGraphicPolygons(base, shape);
    const band = polys.find((p) => p.role === 'left-sweep-band')!;
    const wedge = polys.find((p) => p.role === 'left-sweep-wedge')!;
    const rays = polys.filter((p) => p.role === 'left-sweep-ray');
    expect(band).toBeDefined();
    expect(band.fill).toBe(NAVY);
    expect(wedge.fill).toBe(WHITE);
    expect(rays).toHaveLength(12);
    // One-sided: nothing is drawn on the other flank.
    expect(polys.some((p) => p.role.startsWith('right-'))).toBe(false);
    polys.forEach((p) => {
      expect(inUnit(p.points)).toBe(true);
      expect(p.points.length).toBeLessThanOrEqual(32);
    });
    // Band leaves the side seam near the chest and reaches past the centre at the hem.
    const bandXs = band.points.map((p) => p.x);
    const bandYs = band.points.map((p) => p.y);
    expect(Math.min(...bandXs)).toBeLessThan(0.12);
    expect(Math.max(...bandXs)).toBeGreaterThan(0.42);
    expect(Math.min(...bandYs)).toBeGreaterThan(0.33);
    expect(Math.max(...bandYs)).toBeGreaterThan(0.98);
    // Outer wedge sits between the seam and the band (left flank).
    const wedgeXs = wedge.points.map((p) => p.x);
    expect(Math.min(...wedgeXs)).toBeLessThan(0.05);
    expect(wedge.points.every((p) => p.x < 0.5)).toBe(true);
    // Mirroring flips sides to the other flank.
    expect(mirrorGraphicSpec(base).sides).toBe('right');
    const mirrored = spec({ ...base, sides: 'right' });
    const rightRoles = roles(mirrored, shape);
    expect(rightRoles).toContain('right-sweep-band');
    expect(rightRoles).toContain('right-sweep-wedge');
    expect(rightRoles.filter((r) => r === 'right-sweep-ray')).toHaveLength(12);
    expect(rightRoles.some((r) => r.startsWith('left-'))).toBe(false);
  });

  it('compiles the cached-style side-panel + sunburst description into one flank-sweep', () => {
    const compiled = compileReferenceAnalysis({
      backVisible: true,
      front: {
        baseColor: GOLD,
        elements: [
          {
            type: 'side-panel', color: NAVY,
            description: 'Curved navy side panel running from armpit/chest down to the lower hem on both sides',
            hints: { width: 'medium', sides: 'left', cut: 'angled', edge: 'straight', shape: 'crescent', colors: [NAVY] },
          },
          {
            type: 'sunburst', color: WHITE,
            description: 'White radial rays fanning out from the lower side corners',
            hints: { origin: 'both-corners', count: 12, rayWidth: 'thin', length: 'medium', colors: [WHITE] },
          },
        ],
      },
      back: {
        baseColor: GOLD,
        elements: [
          {
            type: 'side-panel', color: NAVY,
            description: 'Curved navy side panel running from the back armpit down to the lower hem',
            hints: { width: 'medium', sides: 'right', cut: 'angled', edge: 'straight', shape: 'crescent', colors: [NAVY] },
          },
          {
            type: 'sunburst', color: WHITE,
            description: 'White radial rays fanning out from the lower side corners on the back',
            hints: { origin: 'both-corners', count: 10, rayWidth: 'thin', length: 'medium', colors: [WHITE] },
          },
        ],
      },
    });
    expect(compiled.unresolved).toHaveLength(0);
    expect(compiled.graphics).toHaveLength(1);
    expect(compiled.graphics[0]).toMatchObject({
      primitive: 'flank-sweep', color: NAVY, secondaryColor: WHITE,
      sides: 'left', startAt: 'chest', cut: 'angled', width: 0.095, reach: 0.55, count: 12,
      counterpart: 'mirror',
    });
  });

  it('uses the bbox side for a single listed sweep and trusts one-sided front/back copies', () => {
    const panel = (bbox: number[], description: string) => ({
      type: 'side-panel', color: NAVY, bbox, description,
      hints: { width: 'medium', cut: 'angled', shape: 'crescent' },
    });
    const sunburst = { type: 'sunburst', color: WHITE, description: 'White radial rays fanning from the lower side corners', hints: { origin: 'both-corners', count: 9 } };
    const compiled = compileReferenceAnalysis({
      backVisible: true,
      front: {
        garmentBox: [0, 0, 0.5, 1], baseColor: GOLD,
        elements: [panel([0.0, 0.35, 0.14, 0.98], 'Diagonal navy sweep from the side seam/chest down to the hem'), sunburst],
      },
      back: {
        garmentBox: [0.5, 0, 1, 1], baseColor: GOLD,
        elements: [panel([0.86, 0.35, 1.0, 0.98], 'Diagonal navy sweep from the side seam/chest down to the hem'), sunburst],
      },
    });
    expect(compiled.unresolved).toHaveLength(0);
    expect(compiled.graphics).toHaveLength(1);
    expect(compiled.graphics[0]).toMatchObject({ primitive: 'flank-sweep', sides: 'left', secondaryColor: WHITE, count: 9, counterpart: 'mirror' });
  });

  it('renders mirrored on front and back through the service', async () => {
    const base = spec({
      primitive: 'flank-sweep', color: NAVY, secondaryColor: WHITE,
      sides: 'left', count: 10, counterpart: 'mirror', id: 'ref-1',
    });
    const rendered = await graphics.render('basketball', base);
    expect(rendered.overlays.length).toBeGreaterThan(20);
    const front = rendered.overlays.filter((o) => o.regionId === 'FRONT_BODY');
    const back = rendered.overlays.filter((o) => o.regionId === 'BACK_BODY');
    expect(front.length).toBeGreaterThan(0);
    expect(front.length).toBe(back.length);
    expect(buildGraphicOverlays(base, await graphics.getRegionShape('basketball', 'FRONT_BODY')).length).toBe(front.length);
  });

  it('keeps an explicit flank-sweep structural in image mode and folds its sunburst wedge', () => {
    const routed = routeReferenceAnalysis({
      backVisible: false,
      front: {
        garmentBox: [0, 0, 0.5, 1], baseColor: GOLD,
        artwork: { present: true, description: 'painted chest art', colors: [NAVY], printKind: 'placement' },
        elements: [
          { type: 'flank-sweep', color: NAVY, description: 'Navy diagonal sweep from the side seam to the hem', hints: { sides: 'left' } },
          { type: 'sunburst', color: WHITE, description: 'White radial rays fanning out from the lower side corner', hints: { count: 11 } },
        ],
      },
    });
    expect(routed.routing.front).toMatchObject({ mode: 'image', vectorElements: ['flank-sweep'] });
    const compiled = compileReferenceAnalysis(routed);
    expect(compiled.unresolved.filter((u) => u.type !== 'complex-artwork')).toHaveLength(0);
    expect(compiled.graphics).toHaveLength(1);
    expect(compiled.graphics[0]).toMatchObject({ primitive: 'flank-sweep', sides: 'left', secondaryColor: WHITE, count: 11 });
  });

  it('measures one-sided sweeps from pixels (front-left / back-right)', async () => {
    const W = 100;
    const H = 100;
    const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
    const base = rgb(GOLD);
    const navy = rgb(NAVY);
    const white = rgb(WHITE);
    const pixels = Buffer.alloc(W * H * 3);
    for (let y = 0; y < H; y += 1) {
      for (let x = 0; x < W; x += 1) {
        const i = (y * W + x) * 3;
        pixels[i] = base[0]; pixels[i + 1] = base[1]; pixels[i + 2] = base[2];
      }
    }
    const paint = (x0: number, y0: number, x1: number, y1: number, color: number[]) => {
      for (let y = y0; y < y1; y += 1) {
        for (let x = x0; x < x1; x += 1) {
          const i = (y * W + x) * 3;
          pixels[i] = color[0]; pixels[i + 1] = color[1]; pixels[i + 2] = color[2];
        }
      }
    };
    // Left flank: white lower wedge with a navy diagonal band beside it.
    paint(0, 60, 16, 98, white);
    paint(16, 60, 20, 98, navy);
    paint(20, 60, 30, 98, navy);
    // Right flank stays plain gold.
    const image = await sharp(pixels, { raw: { width: W, height: H, channels: 3 } }).png().toBuffer();
    const analysis: any = {
      backVisible: true,
      front: {
        garmentBox: [0, 0, 1, 1], baseColor: GOLD,
        elements: [{ type: 'side-panel', color: NAVY, description: 'Diagonal navy band sweeping across the side seam from the armpit down to the hem', hints: { sides: 'both', shape: 'crescent' } }],
      },
      back: {
        garmentBox: [0, 0, 1, 1], baseColor: GOLD,
        elements: [{ type: 'side-panel', color: NAVY, description: 'Diagonal navy band sweeping across the side seam from the armpit down to the hem', hints: { sides: 'both', shape: 'crescent' } }],
      },
    };
    const changes = await measureFlankSides(image, analysis, W, H);
    expect(changes).toHaveLength(2);
    expect(changes[0]).toMatchObject({ path: 'front.elements[0].hints.sides', from: 'both', to: 'left' });
    expect(changes[1]).toMatchObject({ path: 'back.elements[0].hints.sides', from: 'both', to: 'left' });
    expect(analysis.front.elements[0].hints.sides).toBe('left');
  });

  it('on a pant leg, anchors to the template outer side seam instead of the outline edges', async () => {
    const leg = await graphics.getRegionShape('basketball-pant', 'LEFT_PANT');
    const seamTop = seamXAt(leg, Math.max(leg.armpitY + 0.005, 0));
    const seamHem = seamXAt(leg, leg.hemY - 0.001);
    const right = spec({
      regionId: 'LEFT_PANT', primitive: 'flank-sweep', color: NAVY, secondaryColor: WHITE,
      sides: 'right', width: 0.1, reach: 0.4, count: 10,
    });
    const rightPolys = buildGraphicPolygons(right, leg);
    const rightBand = rightPolys.find((p) => p.role === 'right-sweep-band')!;
    expect(rightBand).toBeDefined();
    // The band's outer edge rides the seam, not the leg outline (far from it).
    expect(Math.min(...rightBand.points.map((p) => Math.abs(p.x - seamTop)))).toBeLessThan(0.02);
    // It sweeps toward smaller x (toward one half of the piece) as it nears the hem.
    expect(Math.min(...rightBand.points.map((p) => p.x))).toBeLessThan(seamHem - 0.1);
    rightPolys.forEach((p) => expect(inUnit(p.points)).toBe(true));

    const left = spec({ ...right, sides: 'left' });
    const leftPolys = buildGraphicPolygons(left, leg);
    const leftBand = leftPolys.find((p) => p.role === 'left-sweep-band')!;
    // The opposite side sweeps toward larger x from the very same seam line.
    expect(Math.max(...leftBand.points.map((p) => p.x))).toBeGreaterThan(seamHem + 0.1);
    leftPolys.forEach((p) => expect(inUnit(p.points)).toBe(true));

    // Needs a leg template with an outer side seam; the basketball jersey has none.
    await expect(graphics.render('basketball', spec({ ...right, regionId: 'FRONT_BODY' })))
      .resolves.toBeDefined();
  });

  it('cut "pointed" opens the band from a sharp tip at the seam instead of a blunt flat/angled cut', async () => {
    const shape = await graphics.getRegionShape('basketball', 'FRONT_BODY');
    const tipGap = (cut: 'straight' | 'angled' | 'pointed') => {
      const polys = buildGraphicPolygons(
        spec({ primitive: 'flank-sweep', color: NAVY, sides: 'left', width: 0.1, reach: 0.5, cut }),
        shape,
      );
      const band = polys.find((p) => p.role === 'left-sweep-band')!;
      const first = band.points[0];
      const last = band.points[band.points.length - 1];
      return Math.hypot(first.x - last.x, first.y - last.y);
    };
    // Flat and angled cuts both start at (near) full band width; pointed starts at (near) zero.
    expect(tipGap('straight')).toBeGreaterThan(0.08);
    expect(tipGap('angled')).toBeGreaterThan(0.08);
    expect(tipGap('pointed')).toBeLessThan(0.02);

    // The band still reaches full width a bit further down, and stays in-bounds.
    const pointedPolys = buildGraphicPolygons(
      spec({ primitive: 'flank-sweep', color: NAVY, secondaryColor: WHITE, sides: 'left', width: 0.1, reach: 0.5, cut: 'pointed', count: 8 }),
      shape,
    );
    const band = pointedPolys.find((p) => p.role === 'left-sweep-band')!;
    const widthNearHem = (() => {
      const lower = band.points.filter((p) => p.y > 0.8);
      const xs = lower.map((p) => p.x);
      return Math.max(...xs) - Math.min(...xs);
    })();
    expect(widthNearHem).toBeGreaterThan(0.08);
    pointedPolys.forEach((p) => expect(inUnit(p.points)).toBe(true));
  });
});
