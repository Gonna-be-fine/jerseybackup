import sharp = require('sharp');
import { colorRuns, measurePanelBands } from './reference-measure';
import { compileReferenceAnalysis } from './reference-compiler';

const COLORS = ['#F4A71C', '#9E2A2B', '#151B3B'];

/** 400x600 navy jersey whose left seam strip (x 40-80) is `bars` stacked bars cycling COLORS, y 100-500. */
async function bandedPhoto(bars: number, slant = 0): Promise<Buffer> {
  const h = 400 / bars;
  const rects = Array.from({ length: bars }, (_, k) => {
    const y = 100 + k * h;
    return `<polygon points="40,${y} 80,${y + slant} 80,${y + h + slant + 0.5} 40,${y + h + 0.5}" fill="${COLORS[k % 3]}"/>`;
  }).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="600"><rect width="400" height="600" fill="#151B3B"/>${rects}</svg>`;
  return sharp(Buffer.from(svg)).jpeg({ quality: 88 }).toBuffer();
}

const analysis = (extra: Record<string, unknown> = {}) => ({
  front: {
    garmentBox: [0.1, 0.1, 0.9, 0.9],
    baseColor: '#151B3B',
    ...extra,
    elements: [{ type: 'side-panel', color: '#9E2A2B', description: 'stacked gold red navy bars along the seams', bbox: [0.1, 1 / 6, 0.9, 5 / 6], hints: { sides: 'both', colors: COLORS, bands: 12 } }],
  },
});

describe('measurePanelBands', () => {
  it('replaces the model bar count with the counted one', async () => {
    const a = analysis();
    const out = await measurePanelBands(await bandedPhoto(30), a, 400, 600);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ path: 'front.elements[0].hints.bands', from: 12 });
    expect(Math.abs(out[0].to - 30)).toBeLessThanOrEqual(1);
    expect((a.front.elements[0].hints as any).bands).toBe(out[0].to);
  });

  it('counts slanted bars too', async () => {
    const out = await measurePanelBands(await bandedPhoto(24, 6), analysis(), 400, 600);
    expect(Math.abs(out[0].to - 24)).toBeLessThanOrEqual(1);
  });

  it('scales up when shorts cover the lower part of the panel', async () => {
    const out = await measurePanelBands(await bandedPhoto(30), analysis({ occluderTop: 0.5 }), 400, 600);
    expect(out[0].scaledFrom).toBeDefined();
    expect(Math.abs(out[0].to - 30)).toBeLessThanOrEqual(2);
  });

  it('leaves a plain (non-alternating) panel and a panel without a box alone', async () => {
    const plain = analysis();
    (plain.front.elements[0] as any).bbox = [0.1, 0.02, 0.9, 0.12]; // navy area above the bars
    expect(await measurePanelBands(await bandedPhoto(30), plain, 400, 600)).toHaveLength(0);
    const noBox = analysis();
    delete (noBox.front.elements[0] as any).bbox;
    expect(await measurePanelBands(await bandedPhoto(30), noBox, 400, 600)).toHaveLength(0);
  });

  it('absorbs runs shorter than the minimum into their neighbours', () => {
    expect(colorRuns([0, 0, 0, 1, 0, 0, 0, 2, 2, 2, 2], 2).map((r) => r.label)).toEqual([0, 2]);
  });
});

describe('symbol-row placement from the element box', () => {
  it('keeps two stars beside the number instead of spreading them to the seams', () => {
    // 3dd30630 (3.6-flash): stars flanking "23", spread "wide".
    const [row] = compileReferenceAnalysis({ backVisible: false, front: {
      garmentBox: [0.07, 0.21, 0.4, 0.89], baseColor: '#181D3B',
      elements: [{ type: 'symbol-row', color: '#FFFFFF', description: 'Two white stars flanking the chest number 23', bbox: [0.14, 0.59, 0.33, 0.65], hints: { symbol: 'star', count: 2, size: 'medium', position: 'mid', spread: 'wide' } }],
    } }).graphics;
    expect(row.xStart!).toBeGreaterThan(0.2);
    expect(row.xEnd!).toBeLessThan(0.8);
    expect(row.y!).toBeCloseTo(((0.59 + 0.65) / 2 - 0.21) / 0.68, 2);
  });

  it('still uses spread when there is no box', () => {
    const [row] = compileReferenceAnalysis({ backVisible: false, front: { baseColor: '#181D3B', elements: [
      { type: 'symbol-row', color: '#FFFFFF', description: 'row of stars across the chest', hints: { symbol: 'star', count: 5, spread: 'wide' } },
    ] } }).graphics;
    expect(row.xStart!).toBeLessThan(0.15);
  });
});
