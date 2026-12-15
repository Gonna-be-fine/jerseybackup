import { BoundaryService } from '../../boundary/boundary.service';
import { PlacementValidator } from '../../boundary/placement-validator.service';
import { SvgBoundaryParser } from '../../boundary/svg-boundary.parser';
import { GarmentGraphicsService } from '../graphics/garment-graphics.service';
import { buildShortsRealizationPrompt, compileShortsReference, inheritJerseyGraphics } from './shorts-reference';
import type { JerseyDesignDocumentV2 } from '../schemas/jersey-design-document-v2.schema';

const graphics = new GarmentGraphicsService(new BoundaryService(new SvgBoundaryParser(), new PlacementValidator()));
const jersey = (list: unknown[]) => ({ layers: { graphics: list } }) as unknown as JerseyDesignDocumentV2;

describe('inheritJerseyGraphics', () => {
  const shorts = compileShortsReference({
    present: true,
    baseColor: '#0C1214',
    side: { type: 'panel', colors: ['#1B2433'], width: 'wide' },
    elements: [
      { type: 'geometric-mosaic', color: '#00C3B6', colors: ['#00C3B6', '#0C1214'] },
      { type: 'gradient-fade', color: '#00C3B6', colors: ['#00C3B6', '#0C1214'] },
      { type: 'seam-symbols', color: '#DDAA33' },
    ],
  });
  const source = jersey([
    { id: 'ref-2', primitive: 'geometric-mosaic', regionId: 'FRONT_BODY', color: '#0C1214', tileShape: 'shard', columns: 7 },
    { id: 'ref-1', primitive: 'gradient-fade', regionId: 'FRONT_BODY', color: '#26D6F3', solidEdge: 'top', extent: 1, hold: 0.1, colors: ['#26D6F3', '#E71D9D'] },
    { id: 'ref-3', primitive: 'side-panel', regionId: 'FRONT_BODY', color: '#1B2433', ornament: 'diamond', ornamentColor: '#DDAA33' },
  ]);

  it('takes the jersey gradient colors and direction, and the side-panel ornament', () => {
    const result = inheritJerseyGraphics(shorts, source);
    expect(result.graphics.find((g) => g.primitive === 'gradient-fade')).toMatchObject({
      id: 'ref-gradient-fade', regionId: 'LEFT_PANT', counterpart: 'mirror', solidEdge: 'top', extent: 1, hold: 0.1, color: '#26D6F3', colors: ['#26D6F3', '#E71D9D'],
    });
    expect(result.graphics.find((g) => g.primitive === 'seam-symbols')).toMatchObject({ symbol: 'diamond', color: '#DDAA33' });
    expect(result.summary.at(-1)).toBe('沿用上衣参数：gradient-fade、seam-symbols');
  });

  it('keeps the shorts own tiles, and a left/right jersey fade', () => {
    const result = inheritJerseyGraphics(shorts, source);
    expect(result.graphics.find((g) => g.primitive === 'geometric-mosaic')).toEqual(shorts.graphics.find((g) => g.primitive === 'geometric-mosaic'));
    const sideways = inheritJerseyGraphics(shorts, jersey([{ id: 'g', primitive: 'gradient-fade', regionId: 'FRONT_BODY', color: '#ffffff', solidEdge: 'left' }]));
    expect(sideways).toBe(shorts);
  });

  it('changes nothing without a jersey or a shared graphic', () => {
    expect(inheritJerseyGraphics(shorts, undefined)).toBe(shorts);
    expect(inheritJerseyGraphics(shorts, jersey([{ id: 'x', primitive: 'sash', regionId: 'FRONT_BODY', color: '#ffffff' }]))).toBe(shorts);
  });
});

describe('seam shapes', () => {
  // The Detroit reference: a black bolt with an orange border on both outer seams,
  // also reported as a black side panel.
  const detroit = {
    present: true,
    box: [0.12, 0.495, 0.555, 0.945],
    baseColor: '#1D91A9',
    side: { type: 'panel', colors: ['#1D1F27'], width: 'medium', pipingColor: '#E84F22' },
    elements: [
      { type: 'custom-shape', color: '#1D1F27', colors: ['#1D1F27', '#E84F22'], description: 'Large jagged black lightning bolt with an orange border shooting upward along the outer leg seams', bbox: [0.155, 0.535, 0.24, 0.895] },
      { type: 'custom-shape', color: '#1D1F27', colors: ['#1D1F27', '#E84F22'], description: 'Large jagged black lightning bolt with an orange border on the left outer leg seam', bbox: [0.435, 0.535, 0.52, 0.895] },
    ],
  };

  it('turns a bolt on the side seam into one mirrored seam symbol and drops the duplicate panel', async () => {
    const compiled = compileShortsReference(detroit);
    expect(compiled.shapes).toEqual([]);
    expect(compiled.graphics.map((g) => g.primitive)).toEqual(['seam-symbols']);
    expect(compiled.graphics[0]).toMatchObject({ symbol: 'bolt', count: 1, color: '#1D1F27', secondaryColor: '#E84F22', y: 0.49, length: 0.8, width: 0.27, direction: 'up' });
    expect(compiled.summary).toEqual(['底色 #1D91A9', '侧缝大图形']);
    const rendered = await graphics.render('basketball-pant', compiled.graphics[0]);
    expect(rendered.regions).toEqual(['LEFT_PANT', 'RIGHT_PANT']);
  });

  it('keeps a differently colored side panel', () => {
    const compiled = compileShortsReference({ ...detroit, side: { type: 'panel', colors: ['#FFFFFF'] } });
    expect(compiled.graphics.map((g) => g.primitive)).toEqual(['seam-panel', 'seam-symbols']);
  });
});

describe('buildShortsRealizationPrompt lettering', () => {
  it('asks for the reference shorts lettering when there is no customer text', () => {
    const compiled = compileShortsReference({ present: true, baseColor: '#111111', textBoxes: [[0.3, 0.8, 0.35, 0.85]] });
    const prompt = buildShortsRealizationPrompt({
      originalPrompt: 'x',
      compiled,
      shortsAnalysis: {},
      allowArtwork: false,
      lettering: [{ targetRegion: 'RIGHT_PANT', text: '30', fill: '#FFFFFF', y: 0.8 }],
    });
    expect(prompt).toContain('recreate the reference shorts lettering with add_text');
    expect(prompt).toContain('"text":"30"');
    expect(prompt).not.toContain('do NOT call add_text');
  });
});
