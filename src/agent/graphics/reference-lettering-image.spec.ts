import { JerseyTextToolSchema } from '../schemas/jersey-design.schema';
import type { JerseyLetteringImagePlan } from './reference-lettering';
import {
  buildFallbackJerseyText,
  buildLetteringEditPrompt,
  buildLetteringFallbackPrompt,
  defaultLetteringPosition,
  letteringCropBox,
  letteringOutputSize,
  letteringOverlayPosition,
  pickLetteringBackgroundColor,
} from './reference-lettering-image';

const plan = (overrides: Partial<JerseyLetteringImagePlan> = {}): JerseyLetteringImagePlan => ({
  id: 'ref-letter-front-team-name',
  side: 'front',
  regionIds: ['FRONT_BODY'],
  targetPathIds: ['TEAM_NAME'],
  text: 'BATANG ONIPIP',
  fill: '#FFFFFF',
  stroke: '#111111',
  style: 'script',
  role: 'team-name',
  box: [0.18, 0.22, 0.38, 0.4],
  angle: -18,
  curved: true,
  stacked: true,
  stylized: true,
  ...overrides,
});

describe('reference lettering image helpers', () => {
  it('picks a flat background that contrasts with the letter fill and outline', () => {
    expect(pickLetteringBackgroundColor('#FFFFFF')).toBe('#000000');
    expect(pickLetteringBackgroundColor('#000000')).toBe('#FFFFFF');
    expect(pickLetteringBackgroundColor('#FFFFFF', '#000000')).toBe('#00FF00');
    expect(pickLetteringBackgroundColor('#0B1F4D')).toBe('#FFFFFF');
    expect(pickLetteringBackgroundColor('#FFFF00')).toBe('#000000');
  });

  it('pads the lettering crop and clamps it to the image', () => {
    const center = letteringCropBox([0.1, 0.2, 0.3, 0.4]);
    expect(center.x).toBeCloseTo(0.064, 5);
    expect(center.y).toBeCloseTo(0.164, 5);
    expect(center.width).toBeCloseTo(0.272, 5);
    expect(center.height).toBeCloseTo(0.272, 5);
    const edge = letteringCropBox([0, 0, 0.1, 0.1]);
    expect(edge).toMatchObject({ x: 0, y: 0 });
    expect(edge.width).toBeCloseTo(0.118, 5);
    expect(edge.height).toBeCloseTo(0.118, 5);
    const tiny = letteringCropBox([0.5, 0.5, 0.51, 0.51]);
    expect(tiny.x).toBeCloseTo(0.485, 5);
    expect(tiny.width).toBeCloseTo(0.04, 5);
  });

  it('computes a crop-aspect output size with a 64px grid', () => {
    expect(letteringOutputSize({ x: 0, y: 0, width: 0.5, height: 0.25 }, { width: 1000, height: 500 }))
      .toEqual({ width: 1024, height: 256 });
    const portrait = letteringOutputSize({ x: 0, y: 0, width: 0.1, height: 0.5 }, { width: 1000, height: 1000 });
    expect(portrait.width % 64).toBe(0);
    expect(portrait.height % 64).toBe(0);
    expect(portrait.height).toBeGreaterThan(portrait.width);
  });

  it('describes the lettering to extract, preserve and key out', () => {
    const edit = buildLetteringEditPrompt(plan(), '#00FF00');
    expect(edit).toContain('BATANG ONIPIP');
    expect(edit).toContain('tilted 18 degrees');
    expect(edit).toContain('falling toward the right');
    expect(edit).toContain('curved / arched');
    expect(edit).toContain('stacked multi-line');
    expect(edit).toContain('pure bright green (#00FF00)');
    expect(edit).toContain('#FFFFFF');
    expect(edit).toContain('#111111');
    expect(edit).toContain('Do NOT retype it in a generic plain font');

    const fallback = buildLetteringFallbackPrompt(plan({ angle: 12, curved: false, stacked: false }), '#FFFFFF');
    expect(fallback).toContain('tilted 12 degrees rising toward the right');
    expect(fallback).toContain('pure white (#FFFFFF)');
    expect(fallback).toContain('No garment');
  });

  it('maps the whole-image lettering box into panel coordinates using the garment box', () => {
    const analysis = { front: { garmentBox: [0.1, 0.1, 0.5, 0.7] } };
    expect(letteringOverlayPosition(plan(), analysis)).toEqual({ x: 0.2, y: 0.2, width: 0.5, height: 0.3 });
    // Partially outside the garment: clamp to the overlapping part.
    expect(letteringOverlayPosition(plan({ box: [0, 0, 0.2, 0.2] }), analysis))
      .toMatchObject({ x: 0, y: 0, width: 0.25 });
    // No usable garment box or no overlap: default template-like placement.
    expect(letteringOverlayPosition(plan(), {})).toEqual(defaultLetteringPosition('TEAM_NAME'));
    expect(letteringOverlayPosition(plan({ box: [0.7, 0.7, 0.9, 0.9] }), analysis))
      .toEqual(defaultLetteringPosition('TEAM_NAME'));
    expect(letteringOverlayPosition(plan({ targetPathIds: ['NUMBER_FRONT'], box: [0.7, 0.7, 0.9, 0.9] }), {}))
      .toEqual(defaultLetteringPosition('NUMBER_FRONT'));
  });

  it('builds a valid editable text fallback for failed image lettering', () => {
    const team = buildFallbackJerseyText({
      targetPathId: 'TEAM_NAME',
      targetRegion: 'FRONT_BODY',
      text: 'BATANG ONIPIP',
      fill: '#FFFFFF',
      stroke: '#111111',
      strokeWidth: 3,
      style: 'script',
    });
    expect(team).toMatchObject({
      id: 'ref-text-team-name',
      text: 'BATANG ONIPIP',
      targetPathId: 'TEAM_NAME',
      targetRegion: 'FRONT_BODY',
      fill: '#FFFFFF',
      stroke: '#111111',
      fontFamily: 'Marguerite',
      isCurved: false,
      curveValue: 0,
    });
    expect(JerseyTextToolSchema.safeParse(team).success).toBe(true);
    const number = buildFallbackJerseyText({
      targetPathId: 'NUMBER_BACK',
      targetRegion: 'BACK_BODY',
      text: '38',
      fill: '#FFFFFF',
    });
    expect(number).toMatchObject({ id: 'ref-text-number-back', fontFamily: 'American Captain', fontSize: 104 });
    expect(JerseyTextToolSchema.safeParse(number).success).toBe(true);
  });
});
