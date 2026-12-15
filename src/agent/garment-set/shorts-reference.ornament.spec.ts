import { BoundaryService } from '../../boundary/boundary.service';
import { PlacementValidator } from '../../boundary/placement-validator.service';
import { SvgBoundaryParser } from '../../boundary/svg-boundary.parser';
import { GarmentGraphicsService } from '../graphics/garment-graphics.service';
import { compileShortsReference, inheritJerseyGraphics } from './shorts-reference';
import type { JerseyDesignDocumentV2 } from '../schemas/jersey-design-document-v2.schema';

const graphics = new GarmentGraphicsService(new BoundaryService(new SvgBoundaryParser(), new PlacementValidator()));
const jersey = (list: unknown[]) => ({ layers: { graphics: list } }) as unknown as JerseyDesignDocumentV2;

// The white / navy reference: gold ornaments inside the navy side panel.
const NAVY = {
  present: true,
  baseColor: '#FFFFFF',
  side: { type: 'panel', colors: ['#1E2538'], width: 'medium' },
  elements: [{ type: 'custom-shape', color: '#DDAA33', description: 'Gold geometric ornamentation printed inside the navy side panel' }],
};
const NAVY_JERSEY = jersey([
  { id: 'ref-2', primitive: 'side-panel', regionId: 'FRONT_BODY', color: '#1E2538', ornament: 'diamond', ornamentColor: '#F3B228', ornamentCount: 12 },
]);

describe('side panel ornaments on the shorts', () => {
  it('draws a column of symbols inside the panel instead of a free shape', async () => {
    const compiled = compileShortsReference(NAVY);
    expect(compiled.shapes).toEqual([]);
    expect(compiled.graphics.map((g) => g.id)).toEqual(['ref-side', 'ref-panel-ornament']);
    expect(compiled.graphics[1]).toMatchObject({ primitive: 'seam-symbols', symbol: 'diamond', color: '#DDAA33', count: 8, width: 0.06, y: 0.52, length: 0.73 });
    expect(compiled.ornamentSymbolGuessed).toBe(true);
    expect(compiled.summary).toEqual(['底色 #FFFFFF', '侧拼片', '侧片点缀']);
    const rendered = await graphics.render('basketball-pant', compiled.graphics[1]);
    expect(rendered.regions).toEqual(['LEFT_PANT', 'RIGHT_PANT']);
  });

  it('takes the jersey panel ornament when the photo did not name the symbol', () => {
    const result = inheritJerseyGraphics(compileShortsReference(NAVY), NAVY_JERSEY);
    expect(result.graphics.find((g) => g.id === 'ref-panel-ornament')).toMatchObject({ symbol: 'diamond', color: '#F3B228', count: 8 });
  });

  it('keeps a symbol the photo named (side.ornament) and its count', () => {
    const compiled = compileShortsReference({ ...NAVY, side: { ...NAVY.side, ornament: { symbol: 'star', color: '#ffffff', count: 5 } }, elements: [] });
    expect(compiled.graphics.find((g) => g.id === 'ref-panel-ornament')).toMatchObject({ symbol: 'star', color: '#FFFFFF', count: 5 });
    const result = inheritJerseyGraphics(compiled, NAVY_JERSEY);
    expect(result.graphics.find((g) => g.id === 'ref-panel-ornament')).toMatchObject({ symbol: 'star', color: '#FFFFFF' });
  });

  it('adds nothing for a plain panel, or without a panel', () => {
    const plain = compileShortsReference({ ...NAVY, side: { ...NAVY.side, ornament: { symbol: 'none', color: '#ffffff' } }, elements: [] });
    expect(plain.graphics.map((g) => g.id)).toEqual(['ref-side']);
    const noPanel = compileShortsReference({ ...NAVY, side: { type: 'none' } });
    expect(noPanel.graphics.some((g) => g.id === 'ref-panel-ornament')).toBe(false);
    expect(noPanel.shapes).toHaveLength(1);
  });

  it('never turns the seam bolt into the jersey ornament', () => {
    const detroit = compileShortsReference({
      present: true,
      box: [0.12, 0.495, 0.555, 0.945],
      baseColor: '#1D91A9',
      elements: [{ type: 'custom-shape', color: '#1D1F27', colors: ['#1D1F27', '#E84F22'], description: 'Large lightning bolt along the outer leg seam', bbox: [0.155, 0.535, 0.24, 0.895] }],
    });
    const result = inheritJerseyGraphics(detroit, NAVY_JERSEY);
    expect(result.graphics.find((g) => g.id === 'ref-seam-shape')).toMatchObject({ symbol: 'bolt', color: '#1D1F27' });
  });
});
