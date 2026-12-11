import type { JerseyDesignDocumentV2 } from '../schemas/jersey-design-document-v2.schema';
import {
  autoFixDesignDocumentV2,
  clusterHues,
  contrastRatio,
  validateDesignDocumentV2,
  type DesignRuleBoundary,
} from './design-rules';

const boundary: DesignRuleBoundary = {
  garmentRegions: [
    { id: 'FRONT_BODY', side: 'front', fill: '#FFFFFF', bounds: { x: 0, y: 0, width: 1000, height: 1200 } },
    { id: 'BACK_BODY', side: 'back', fill: '#FFFFFF', bounds: { x: 1100, y: 0, width: 1000, height: 1200 } },
  ],
};

const text = (overrides: Partial<JerseyDesignDocumentV2['layers']['texts'][number]> = {}) => ({
  id: 'team-name',
  text: 'SHARKS',
  targetPathId: 'TEAM_NAME' as const,
  targetRegion: 'FRONT_BODY' as const,
  x: 0.5,
  y: 0.3,
  fill: '#FFFFFF',
  fontSize: 80,
  isCurved: false,
  curveValue: 0,
  ...overrides,
});

const baseDoc = (overrides: Partial<JerseyDesignDocumentV2['layers']> = {}): JerseyDesignDocumentV2 => ({
  schemaVersion: 2,
  template: { productType: 'basketball', sourceFile: 'x.svg', viewBox: { x: 0, y: 0, width: 2100, height: 1200 } },
  coordinateSpace: 'region-normalized',
  visualDesignSystem: {
    styleDirection: 'Midnight speed',
    designIntent: 'Dark navy body with a gold speed sash.',
    palette: [
      { color: '#0B1F3A', role: 'dominant' },
      { color: '#D4AF37', role: 'accent' },
    ],
    visualMotifs: [{ id: 'sash', description: 'diagonal sash', colors: [], frontExpression: 'big sash', backExpression: 'small sash' }],
    frontBackRelationship: 'Front has the full sash, back echoes it near the hem.',
    typographyDirection: 'Bold block',
    notes: [],
  },
  layers: {
    colorControls: { FRONT_BODY: '#0B1F3A', BACK_BODY: '#0B1F3A' },
    overlays: [],
    graphics: [],
    patterns: [],
    decals: [],
    texts: [],
    ...overrides,
  },
  metadata: {},
});

describe('design rules', () => {
  it('computes WCAG contrast', () => {
    expect(contrastRatio('#000000', '#FFFFFF')).toBeCloseTo(21, 0);
    expect(contrastRatio('#777777', '#777777')).toBeCloseTo(1, 5);
  });

  it('clusters hues and ignores neutrals', () => {
    expect(clusterHues(['#FF0000', '#E01010', '#0000FF', '#FFFFFF', '#111111'])).toHaveLength(2);
  });

  it('flags low-contrast text and auto-fixes it with a palette color', () => {
    const doc = baseDoc({ texts: [text({ fill: '#102540' })] });
    const report = validateDesignDocumentV2(doc, boundary);
    expect(report.issues.map((i) => i.code)).toContain('TEXT_LOW_CONTRAST');
    expect(report.passed).toBe(false);

    const { document, fixes } = autoFixDesignDocumentV2(doc, boundary);
    expect(fixes).toHaveLength(1);
    expect(document.layers.texts[0].fill).toBe('#D4AF37');
    expect(validateDesignDocumentV2(document, boundary).issues.map((i) => i.code)).not.toContain('TEXT_LOW_CONTRAST');
  });

  it('detects a sash edge cutting through the number', () => {
    const doc = baseDoc({
      overlays: [{
        id: 'sash', type: 'shape', shape: 'polygon', regionId: 'FRONT_BODY',
        position: { x: 0, y: 0, width: 1, height: 1 },
        points: [{ x: 0, y: 0 }, { x: 0.5, y: 0 }, { x: 0.5, y: 1 }, { x: 0, y: 1 }],
        fill: '#D4AF37', strokeWidth: 0, rotation: 0, opacity: 1, zIndex: 0,
      }],
      texts: [text({ id: 'num', text: '23', targetPathId: 'NUMBER_FRONT', y: 0.55, fontSize: 300 })],
    });
    const codes = validateDesignDocumentV2(doc, boundary).issues.map((i) => i.code);
    expect(codes).toContain('TEXT_CROSSED_BY_GRAPHIC');
    expect(codes).toContain('FRONT_BACK_DISCONNECTED');
  });

  it('reports missing required text and palette drift', () => {
    const doc = baseDoc({ colorControls: { FRONT_BODY: '#0B1F3A', BACK_BODY: '#E11D48' } });
    const codes = validateDesignDocumentV2(doc, boundary, { requiredTexts: ['高一2班'] }).issues.map((i) => i.code);
    expect(codes).toContain('REQUIRED_TEXT_MISSING');
    expect(codes).toContain('PALETTE_DRIFT');
  });

  it('passes a clean design', () => {
    const doc = baseDoc({ texts: [text()] });
    const report = validateDesignDocumentV2(doc, boundary, { requiredTexts: ['SHARKS'] });
    expect(report.passed).toBe(true);
    expect(report.issues).toHaveLength(0);
  });

  it('flags a crest sitting on the team name', () => {
    const withSlot = { ...boundary, imageSlots: [{ id: 'LOGO_TEAM', bounds: { x: 300, y: 280, width: 400, height: 160 } }] };
    const doc = baseDoc({
      texts: [text({ y: 0.3 })],
      decals: [{ id: 'crest', role: 'team crest', targetSlotId: 'LOGO_TEAM', designIdea: 'x', imagenPrompt: 'x', scale: 1, removeBackground: false }],
    });
    expect(validateDesignDocumentV2(doc, withSlot).issues.map((i) => i.code)).toContain('DECAL_OVER_TEXT');
  });

  it('passes a clean design (no decals)', () => {
    const doc = baseDoc({ texts: [text()] });
    const report = validateDesignDocumentV2(doc, boundary, { requiredTexts: ['SHARKS'] });
    expect(report.passed).toBe(true);
    expect(report.issues).toHaveLength(0);
  });
});
