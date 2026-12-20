import sharp = require('sharp');
import { clusterColors, hexDeltaE, normalizeHex, refineAnalysisColors } from './reference-measure';

/** 200x300 flat catalog shot: light grey background, navy body, orange stripe, white piping. */
async function makePhoto(): Promise<Buffer> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="300">
    <rect width="200" height="300" fill="#EEEEEE"/>
    <rect x="30" y="20" width="140" height="260" fill="#14284B"/>
    <rect x="30" y="150" width="140" height="40" fill="#E8601C"/>
    <rect x="30" y="195" width="140" height="6" fill="#FFFFFF"/>
  </svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

const analysis = () => ({
  backVisible: false,
  colorPalette: [{ name: 'navy', hex: '#0D1C3C' }],
  front: {
    garmentBox: [0.15, 0.06, 0.85, 0.94],
    baseColor: '#0D1C3C', // model guessed darker than the pixels
    collarColor: '#FFFFFF',
    elements: [
      { type: 'chest-band', color: '#F55714', description: 'orange band', hints: { colors: ['#F55714'], edgeColor: '#FFFFFF' } },
      { type: 'sash', color: '#00FF66', description: 'green that is not in the photo' },
    ],
  },
});

describe('reference-measure', () => {
  it('normalizes hex values', () => {
    expect(normalizeHex('#abc')).toBe('#AABBCC');
    expect(normalizeHex('1a2b3c')).toBe('#1A2B3C');
    expect(normalizeHex('navy')).toBeUndefined();
  });

  it('clusters the dominant print colors, largest first', () => {
    const px = new Uint8Array(1000 * 3);
    for (let i = 0; i < 1000; i += 1) {
      const orange = i % 5 === 0;
      px.set(orange ? [232, 96, 28] : [20, 40, 75], i * 3);
    }
    const clusters = clusterColors(px, 1000);
    expect(clusters[0].hex).toBe('#14284B');
    expect(clusters[0].share).toBeCloseTo(0.8, 1);
    expect(hexDeltaE(clusters[1].hex, '#E8601C')).toBeLessThan(2);
  });

  it('snaps model colors to measured clusters and leaves unmatched ones alone', async () => {
    const photo = await makePhoto();
    const { analysis: out, report } = await refineAnalysisColors(photo, analysis());

    expect(hexDeltaE(out.front.baseColor, '#14284B')).toBeLessThan(2);
    expect(hexDeltaE(out.front.elements[0].color, '#E8601C')).toBeLessThan(3);
    expect(hexDeltaE(out.front.elements[0].hints.colors[0], '#E8601C')).toBeLessThan(3);
    expect(hexDeltaE(out.colorPalette[0].hex, '#14284B')).toBeLessThan(2);
    // Pure white is a print color and stays white even if the photo is a bit grey.
    expect(out.front.collarColor).toBe('#FFFFFF');
    expect(out.front.elements[0].hints.edgeColor).toBe('#FFFFFF');
    // A color with no measured cluster nearby is reported, not invented.
    expect(out.front.elements[1].color).toBe('#00FF66');
    expect(report.unmatched.map((u) => u.path)).toContain('front.elements[1].color');
    expect(report.changes.length).toBeGreaterThan(2);
  });

  it('does not modify its input and is deterministic', async () => {
    const photo = await makePhoto();
    const input = analysis();
    const before = JSON.stringify(input);
    const a = await refineAnalysisColors(photo, input);
    const b = await refineAnalysisColors(photo, input);
    expect(JSON.stringify(input)).toBe(before);
    expect(JSON.stringify(a.analysis)).toBe(JSON.stringify(b.analysis));
  });

  it('keeps the analysis untouched when the box is unusable', async () => {
    const photo = await makePhoto();
    const input = analysis();
    (input.front as any).garmentBox = [0.1, 0.1, 0.9, 0.2]; // wide strip: rejected as not a jersey
    const { analysis: out, report } = await refineAnalysisColors(photo, input);
    expect(out.front.baseColor).toBe('#0D1C3C');
    expect(report.changes).toHaveLength(0);
  });
});
