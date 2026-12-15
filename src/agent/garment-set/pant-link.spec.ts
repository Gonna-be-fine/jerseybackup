import { GraphicSpecSchema } from '../graphics/garment-graphics';
import { PANT_LEG_PRIMITIVES } from '../graphics/template-profiles';
import { JerseyDesignDocumentV2Schema, type JerseyDesignDocumentV2 } from '../schemas/jersey-design-document-v2.schema';
import { pickTrimColor, planPantFromJersey, rgbDistance, type PantLinkOptions } from './pant-link';

const OPTIONS: PantLinkOptions = {
  legRegionIds: ['LEFT_PANT', 'RIGHT_PANT'],
  trimRegionIds: [],
  allowedPrimitives: PANT_LEG_PRIMITIVES,
  hemTrimHeight: 0,
};

const graphic = (input: Record<string, unknown>) =>
  GraphicSpecSchema.parse({ regionId: 'FRONT_BODY', color: '#F2C200', ...input });

function jersey(layers: Partial<JerseyDesignDocumentV2['layers']> = {}, extra: Record<string, unknown> = {}): JerseyDesignDocumentV2 {
  return JerseyDesignDocumentV2Schema.parse({
    schemaVersion: 2,
    template: { productType: 'basketball', sourceFile: 'basketball-jersey-pure.svg', viewBox: { x: 0, y: 0, width: 2100, height: 1200 } },
    coordinateSpace: 'region-normalized',
    layers: { colorControls: {}, overlays: [], graphics: [], patterns: [], decals: [], texts: [], ...layers },
    metadata: {},
    ...extra,
  });
}

describe('planPantFromJersey', () => {
  it('carries the body color to both legs and turns a jersey side panel into a seam panel', () => {
    const plan = planPantFromJersey(jersey({
      colorControls: { FRONT_BODY: '#1d3fbf', BACK_BODY: '#1D3FBF', COLLAR: '#FFFFFF' },
      graphics: [graphic({ id: 'sides', primitive: 'side-panel', color: '#C8102E', width: 0.14, panelShape: 'flare', secondaryColor: '#FFFFFF', startAt: 'chest', ornament: 'star', counterpart: 'mirror' })],
    }), OPTIONS);

    expect(plan.colorControls).toEqual({ LEFT_PANT: '#1D3FBF', RIGHT_PANT: '#1D3FBF' });
    expect(plan.graphics).toHaveLength(1);
    const panel = plan.graphics[0];
    expect(panel).toMatchObject({ primitive: 'seam-panel', regionId: 'LEFT_PANT', counterpart: 'mirror', color: '#C8102E', panelShape: 'flare', secondaryColor: '#FFFFFF' });
    expect(panel.width).toBeCloseTo(0.112);
    // Armpit / ornament fields of the jersey do not carry over.
    expect(panel.startAt).toBeUndefined();
    expect(panel.ornament).toBeUndefined();
    expect(plan.skipped).toEqual([]);
  });

  it('turns jersey side stripes into seam stripes', () => {
    const plan = planPantFromJersey(jersey({
      graphics: [graphic({ id: 'race', primitive: 'side-stripes', color: '#FFFFFF', colors: ['#FFFFFF', '#C8102E'], count: 2, width: 0.05 })],
    }), OPTIONS);
    expect(plan.graphics).toEqual([expect.objectContaining({ primitive: 'seam-stripes', count: 2, width: 0.03, colors: ['#FFFFFF', '#C8102E'] })]);
  });

  it('turns a jersey chevron into a leg chevron and side symbols into seam symbols', () => {
    const plan = planPantFromJersey(jersey({
      graphics: [
        graphic({ id: 'v', primitive: 'chevron', color: '#C8102E', direction: 'up', angle: -25, width: 0.12, count: 2 }),
        graphic({ id: 'stars', primitive: 'side-symbols', color: '#FFFFFF', symbol: 'star', count: 6, width: 0.2, x: 0.07, sides: 'both' }),
      ],
    }), OPTIONS);
    const chevron = plan.graphics.find((g) => g.primitive === 'leg-chevron')!;
    expect(chevron).toMatchObject({ direction: 'up', angle: 25, width: 0.08, count: 2, regionId: 'LEFT_PANT', counterpart: 'mirror' });
    const symbols = plan.graphics.find((g) => g.primitive === 'seam-symbols')!;
    expect(symbols).toMatchObject({ symbol: 'star', count: 6, width: 0.1 });
    expect(symbols.x).toBeUndefined();
    expect(symbols.sides).toBeUndefined();
    // Seam symbols are the side treatment: no extra trim stripe.
    expect(plan.graphics.some((g) => g.id === 'pant-seam-trim')).toBe(false);
    expect(plan.skipped).toEqual([]);
  });

  it('adds a thin seam stripe in the jersey trim color when the jersey has no side element', () => {
    const plan = planPantFromJersey(jersey({ colorControls: { FRONT_BODY: '#111827', COLLAR: '#E8B430' } }), OPTIONS);
    expect(plan.graphics).toEqual([expect.objectContaining({ id: 'pant-seam-trim', primitive: 'seam-stripes', color: '#E8B430', count: 1 })]);
    // No usable trim color: no invented stripe.
    const plain = planPantFromJersey(jersey({ colorControls: { FRONT_BODY: '#111827' } }), OPTIONS);
    expect(plain.graphics).toHaveLength(0);
  });

  it('translates leg-compatible graphics once, mirrored; the hem band stays flush without a fixed trim', () => {
    const plan = planPantFromJersey(jersey({
      colorControls: { FRONT_BODY: '#111827' },
      graphics: [
        graphic({ id: 'hem-back', regionId: 'BACK_BODY', primitive: 'hem-band', count: 3 }),
        graphic({ id: 'hem', primitive: 'hem-band', count: 2, height: 0.04 }),
        graphic({ id: 'fade', primitive: 'gradient-fade', color: '#1D3FBF', extent: 0.5 }),
        graphic({ id: 'sash', primitive: 'sash', from: 'left-shoulder', to: 'right-hem' }),
        graphic({ id: 'yoke', primitive: 'shoulder-yoke' }),
      ],
    }), OPTIONS);

    const legGraphics = plan.graphics.filter((g) => g.id !== 'pant-seam-trim');
    expect(legGraphics.map((g) => g.primitive)).toEqual(['hem-band', 'gradient-fade']);
    for (const g of legGraphics) {
      expect(g.regionId).toBe('LEFT_PANT');
      expect(g.counterpart).toBe('mirror');
      expect(g.id.startsWith('pant-')).toBe(true);
    }
    const hem = plan.graphics.find((g) => g.primitive === 'hem-band')!;
    expect(hem.count).toBe(2); // front-body source wins over the back-body copy
    expect(hem.offset ?? 0).toBe(0);
    expect(planPantFromJersey(jersey({ graphics: [graphic({ id: 'h', primitive: 'hem-band' })] }), { ...OPTIONS, hemTrimHeight: 0.04 })
      .graphics.find((g) => g.primitive === 'hem-band')!.offset).toBeGreaterThan(0.04);
    expect(plan.skipped.map((s) => s.primitive)).toEqual(['sash', 'shoulder-yoke']);
  });

  it('skips left/right color splits but keeps top/bottom ones', () => {
    const plan = planPantFromJersey(jersey({
      graphics: [
        graphic({ id: 'lr', primitive: 'color-split', solidEdge: 'left', x: 0.5 }),
      ],
    }), OPTIONS);
    expect(plan.graphics.filter((g) => g.primitive === 'color-split')).toHaveLength(0);
    expect(plan.skipped[0].primitive).toBe('color-split');

    const bottom = planPantFromJersey(jersey({
      graphics: [graphic({ id: 'tb', primitive: 'color-split', solidEdge: 'bottom', y: 0.6, edgeShape: 'wave' })],
    }), OPTIONS);
    expect(bottom.graphics.map((g) => g.primitive)).toContain('color-split');
  });

  it('retargets body patterns to both legs and reports jersey-only texts', () => {
    const doc = jersey({
      patterns: [
        { id: 'camo', source: 'preset', brief: 'camo', targetMode: 'parts', targetPartIds: ['FRONT_BODY', 'BACK_BODY'], scale: 1, angle: 0, opacity: 0.4 },
        { id: 'collar-dots', source: 'preset', brief: 'dots', targetMode: 'parts', targetPartIds: ['COLLAR'], scale: 1, angle: 0, opacity: 1 },
      ],
    });
    doc.layers.texts = [{ id: 'team', text: 'SHARKS' } as unknown as JerseyDesignDocumentV2['layers']['texts'][number]];
    const plan = planPantFromJersey(doc, OPTIONS);
    expect(plan.patterns).toHaveLength(1);
    expect(plan.patterns[0]).toMatchObject({ id: 'pant-camo', targetMode: 'parts', targetPartIds: ['LEFT_PANT', 'RIGHT_PANT'] });
    expect(plan.skipped.some((s) => s.id === 'texts-decals')).toBe(true);
  });
});

describe('pickTrimColor', () => {
  it('never returns a trim that disappears on the leg base', () => {
    const doc = jersey({ colorControls: { FRONT_BODY: '#111827', COLLAR: '#151B2B' } }, {
      visualDesignSystem: {
        styleDirection: 'night',
        designIntent: 'dark base with a gold accent line',
        palette: [{ color: '#111827', role: 'dominant' }, { color: '#E8B430', role: 'accent' }],
        visualMotifs: [{ id: 'm', description: 'thin gold trim', colors: [], frontExpression: 'trim', backExpression: 'trim' }],
        frontBackRelationship: 'same trims on both sides',
        typographyDirection: 'bold',
      },
    });
    const trim = pickTrimColor(doc, '#111827');
    expect(trim).toBe('#E8B430');
    expect(rgbDistance(trim, '#111827')).toBeGreaterThan(60);
  });

  it('falls back to black or white by base luminance', () => {
    expect(pickTrimColor(jersey(), '#F5F5F7')).toBe('#111827');
    expect(pickTrimColor(jersey(), '#0B1020')).toBe('#FFFFFF');
  });
});
