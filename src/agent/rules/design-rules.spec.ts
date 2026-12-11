import type { JerseyDesignDocumentV2 } from '../schemas/jersey-design-document-v2.schema';
import {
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

const shape = (id: string, regionId: string, fill: string, groupId?: string) => ({
  id, groupId, type: 'shape' as const, shape: 'polygon' as const, regionId,
  position: { x: 0, y: 0, width: 1, height: 1 },
  points: [{ x: 0, y: 0 }, { x: 0.3, y: 0 }, { x: 0.3, y: 1 }, { x: 0, y: 1 }],
  fill, strokeWidth: 0, rotation: 0, opacity: 1, zIndex: 0,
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

  it('reports palette drift and a missing base color', () => {
    const doc = baseDoc({ colorControls: { FRONT_BODY: '#0B1F3A', LEFT_SLEEVE: '#E11D48' } });
    const codes = validateDesignDocumentV2(doc, boundary).issues.map((i) => i.code);
    expect(codes).toContain('PALETTE_DRIFT');
    expect(codes).toContain('BASE_COLOR_MISSING');
  });

  it('reports a motif that exists on only one side', () => {
    const doc = baseDoc({ overlays: [shape('sash', 'FRONT_BODY', '#D4AF37')] });
    expect(validateDesignDocumentV2(doc, boundary).issues.map((i) => i.code)).toContain('FRONT_BACK_DISCONNECTED');
  });

  it('counts a parametric graphic as one element', () => {
    const stripes = Array.from({ length: 9 }, (_, i) => shape(`pins-${i}`, 'FRONT_BODY', '#D4AF37', 'pins'));
    const back = Array.from({ length: 9 }, (_, i) => shape(`pins-b${i}`, 'BACK_BODY', '#D4AF37', 'pins'));
    const doc = baseDoc({ overlays: [...stripes, ...back] });
    expect(validateDesignDocumentV2(doc, boundary).issues.map((i) => i.code)).not.toContain('REGION_CLUTTERED');
  });

  it('ignores text completely', () => {
    const doc = baseDoc({
      texts: [{
        id: 'team', text: 'SHARKS', targetPathId: 'TEAM_NAME', targetRegion: 'FRONT_BODY',
        x: 0.5, y: 0.3, fill: '#0B1F3A', fontSize: 80, isCurved: false, curveValue: 0,
      }],
    });
    const report = validateDesignDocumentV2(doc, boundary);
    expect(report.passed).toBe(true);
    expect(report.issues).toHaveLength(0);
  });
});
