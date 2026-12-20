import { compileReferenceAnalysis } from './reference-compiler';

const yoke = (bbox?: number[]) => ({ type: 'shoulder-yoke', color: '#A32C37', bbox, hints: { edgeShape: 'arc', depth: 'upper-chest' } });
const stars = (description: string, bbox?: number[]) => ({ type: 'halftone', color: '#FFFFFF', description, bbox, hints: { motif: 'star', largestAt: 'top', sizeChange: 'uniform', coverage: 'partial', density: 'dense' } });

describe('reference compiler: textures inside the shoulder yoke', () => {
  it('keeps a texture whose box lies inside the yoke box in and above the yoke, whatever the wording', () => {
    const [y, s] = compileReferenceAnalysis({ backVisible: false, front: {
      garmentBox: [0.07, 0.2, 0.4, 0.89], baseColor: '#181D3B',
      elements: [yoke([0.12, 0.23, 0.35, 0.45]), stars('Repeating grid of white stars across the upper chest panel', [0.13, 0.24, 0.34, 0.44])],
    } }).graphics;
    expect(y.primitive).toBe('shoulder-yoke');
    expect(s).toMatchObject({ primitive: 'halftone', dotShape: 'star', solidEdge: 'top', zIndex: 3, boundaryCurve: 0.08 });
    expect(s.extent).toBeCloseTo((y.depth ?? 0.22) + 0.01 + 0.08, 3);
  });

  it('applies on both views (3dd30630: front says "upper chest panel", back says "yoke")', () => {
    const view = (garmentBox: number[], yb: number[], sb: number[], text: string) => ({ garmentBox, baseColor: '#181D3B', elements: [yoke(yb), stars(text, sb)] });
    const { graphics } = compileReferenceAnalysis({
      backVisible: true,
      front: view([0.07, 0.2, 0.4, 0.89], [0.12, 0.23, 0.35, 0.45], [0.13, 0.24, 0.34, 0.44], 'Repeating grid of white stars across the upper chest panel'),
      back: view([0.35, 0.2, 0.67, 0.81], [0.39, 0.22, 0.61, 0.34], [0.39, 0.22, 0.61, 0.34], 'White star pattern grid covering upper back yoke'),
    });
    const halftone = graphics.find((g) => g.primitive === 'halftone')!;
    expect(halftone).toMatchObject({ zIndex: 3, counterpart: 'same' });
  });

  it('leaves a texture outside the yoke box alone even if the text mentions the shoulders', () => {
    const [, s] = compileReferenceAnalysis({ backVisible: false, front: {
      garmentBox: [0, 0, 1, 1], baseColor: '#181D3B',
      elements: [yoke([0.1, 0.05, 0.9, 0.25]), stars('stars fading from below the shoulders down to the hem', [0.1, 0.4, 0.9, 0.95])],
    } }).graphics;
    expect(s.zIndex).toBeUndefined();
  });

  it('still uses the description when no boxes are given', () => {
    const [, s] = compileReferenceAnalysis({ backVisible: false, front: { baseColor: '#1B2746', elements: [yoke(), stars('white star pattern on the shoulder yoke')] } }).graphics;
    expect(s).toMatchObject({ solidEdge: 'top', zIndex: 3 });
  });
});
