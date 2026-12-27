import { BoundaryService } from '../../boundary/boundary.service';
import { PlacementValidator } from '../../boundary/placement-validator.service';
import { SvgBoundaryParser } from '../../boundary/svg-boundary.parser';
import { GarmentGraphicsService } from '../graphics/garment-graphics.service';
import { buildShortsRealizationPrompt, compileShortsReference } from './shorts-reference';

const graphics = new GarmentGraphicsService(new BoundaryService(new SvgBoundaryParser(), new PlacementValidator()));

const SHORTS = {
  present: true,
  box: [0.3, 0.62, 0.7, 0.95],
  baseColor: '#0b1f4d',
  side: { type: 'stripes', colors: ['#ffffff', '#C8102E'], count: 2, width: 'thin', startsAt: 'hip', pointedTop: true },
  waistband: { present: true, colors: ['#C8102E'], count: 1 },
  cuffs: { present: true, colors: ['#FFFFFF', '#C8102E'], count: 2 },
  elements: [
    { type: 'gradient-fade', colors: ['#1D3FBF', '#0B1F4D'] },
    { type: 'sash', color: '#FFFFFF', description: 'diagonal band', angle: 30, width: 'wide' },
    { type: 'seam-symbols', color: '#F2C200', symbol: 'bolt', count: 3 },
    { type: 'custom-shape', color: '#C8102E', description: 'one big diamond on the thigh', bbox: [0.35, 0.7, 0.42, 0.78] },
    { type: 'flame', color: '#FF6A00', description: 'flames rising from the hem' },
  ],
  artwork: { present: false },
  textBoxes: [[0.4, 0.8, 0.45, 0.85]],
};

describe('compileShortsReference', () => {
  it('returns not present when the photo shows no shorts', () => {
    expect(compileShortsReference(undefined).present).toBe(false);
    expect(compileShortsReference({ present: false }).graphics).toEqual([]);
  });

  it('compiles side stripes, waistband, cuffs, textures and leg graphics on the left leg, mirrored', async () => {
    const compiled = compileShortsReference(SHORTS);
    expect(compiled.colors).toEqual({ LEFT_PANT: '#0B1F4D', RIGHT_PANT: '#0B1F4D' });
    expect(compiled.graphics.map((g) => g.primitive)).toEqual(['seam-stripes', 'waistband', 'hem-band', 'gradient-fade', 'leg-sash', 'seam-symbols']);
    const side = compiled.graphics[0];
    expect(side).toMatchObject({ regionId: 'LEFT_PANT', counterpart: 'mirror', count: 2, width: 0.008, y: 0.18, cut: 'angled', colors: ['#FFFFFF', '#C8102E'] });
    expect(compiled.graphics.find((g) => g.primitive === 'hem-band')).toMatchObject({ count: 2, color: '#FFFFFF', colors: ['#FFFFFF', '#C8102E'] });
    expect(compiled.graphics.find((g) => g.primitive === 'leg-sash')).toMatchObject({ angle: 30, width: 0.16 });
    expect(compiled.graphics.find((g) => g.primitive === 'seam-symbols')).toMatchObject({ symbol: 'bolt', count: 3 });
    expect(compiled.notes.some((n) => n.includes('alternate'))).toBe(false);
    expect(compiled.hasLettering).toBe(true);
    expect(compiled.summary).toEqual(['底色 #0B1F4D', '侧边条', '腰头', '裤脚边', '渐变', '裤腿斜带', '裤侧符号', '其他图形 2 个（AI 手绘）']);
    // Nothing is dropped: shapes the library cannot express are kept for the Agent.
    expect(compiled.shapes).toEqual([
      { type: 'custom-shape', color: '#C8102E', description: 'one big diamond on the thigh', bbox: [0.35, 0.7, 0.42, 0.78], legY: [0.24, 0.48], onSeam: false },
      { type: 'flame', color: '#FF6A00', description: 'flames rising from the hem', bbox: undefined },
    ]);
    // Every compiled graphic renders on the real shorts template.
    for (const spec of compiled.graphics) {
      const rendered = await graphics.render('basketball-pant', spec);
      expect(rendered.regions).toEqual(['LEFT_PANT', 'RIGHT_PANT']);
    }
  });

  it('compiles a side panel with piping and keeps a print for image artwork', () => {
    const compiled = compileShortsReference({
      present: true,
      baseColor: '#111111',
      side: { type: 'panel', colors: ['#F2C200'], width: 'wide', shape: 'flare', pipingColor: '#ffffff' },
      artwork: { present: true, description: 'green camouflage all over', printKind: 'repeat', colors: ['#3B5323', '#6B8E23'] },
    });
    expect(compiled.graphics[0]).toMatchObject({ primitive: 'seam-panel', width: 0.16, panelShape: 'flare', secondaryColor: '#FFFFFF', accentLines: 1 });
    expect(compiled.artwork).toEqual({ description: 'green camouflage all over', printKind: 'repeat', colors: ['#3B5323', '#6B8E23'] });
  });
});

describe('buildShortsRealizationPrompt', () => {
  const compiled = compileShortsReference({ ...SHORTS, artwork: { present: true, description: 'camo', printKind: 'repeat', colors: ['#3B5323'] } });

  it('asks for the exact compiled calls and the print as image artwork', () => {
    const prompt = buildShortsRealizationPrompt({ originalPrompt: '按这张图做', compiled, shortsAnalysis: SHORTS, allowArtwork: true });
    expect(prompt).toContain('set_region_color for each of: [{"regionId":"LEFT_PANT","color":"#0B1F4D"}');
    expect(prompt).toContain('"primitive":"seam-stripes"');
    expect(prompt).toContain('3. These shapes are not covered by the graphics library. Build each with add_panel_overlay');
    expect(prompt).toContain('one big diamond on the thigh');
    expect(prompt).toContain('4. The reference shorts carry an all-over print');
    expect(prompt).toContain('generate_panel_overlay on LEFT_PANT and on RIGHT_PANT');
    expect(prompt).toContain('do NOT call add_text or add_decal; lettering and logos');
  });

  it('does not ask for artwork it cannot generate and adds required text on shorts-only products', () => {
    const prompt = buildShortsRealizationPrompt({ originalPrompt: 'x', compiled, shortsAnalysis: SHORTS, allowArtwork: false, requiredText: '23' });
    expect(prompt).not.toContain('generate_panel_overlay on');
    expect(prompt).toContain('cannot be generated in this run');
    expect(prompt).toContain('add the customer text exactly ("23")');
  });
});
