import sharp = require('sharp');
import { letterPixelMask, prepareExtractInput, prepareInpaintInputs } from './reference-prep';
import { buildExtractPrompt, complexPrintOf, routeReferenceAnalysis } from './reference-artwork';

// Image processing with sharp: slow when the whole suite runs in parallel.
jest.setTimeout(60_000);

/** Diagonal two-color stripes. */
function stripes(width: number, height: number): Buffer {
  const rgb = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const p = (y * width + x) * 3;
      const on = Math.floor((x + y) / 8) % 2 === 0;
      rgb[p] = on ? 20 : 30; rgb[p + 1] = on ? 160 : 40; rgb[p + 2] = on ? 230 : 110;
    }
  }
  return rgb;
}

describe('reference artwork masks', () => {
  it('masks only the letter pixels inside a text box, or the whole box for an unknown logo', () => {
    const w = 100, h = 100;
    const crop = stripes(w, h);
    for (let y = 40; y < 60; y += 1) for (let x = 45; x < 55; x += 1) crop.fill(255, (y * w + x) * 3, (y * w + x) * 3 + 3);
    const box = { x: 0.3, y: 0.3, width: 0.4, height: 0.4 };
    const letters = letterPixelMask(crop, w, h, { crop: { x: 0, y: 0, width: 1, height: 1 }, textBoxes: [box], letterColors: ['#FFFFFF'] });
    expect(letters.reduce((s, v) => s + v, 0)).toBe(200); // the 10x20 white bar, not the 40x40 box
    const logo = letterPixelMask(crop, w, h, { crop: { x: 0, y: 0, width: 1, height: 1 }, textBoxes: [box], letterColors: ['#FF0000'] });
    expect(logo.reduce((s, v) => s + v, 0)).toBeGreaterThan(1600);
  });

  it('reports the share of the fabric to repaint, ignoring the background outside the outline', async () => {
    const reference = await sharp(stripes(200, 300), { raw: { width: 200, height: 300, channels: 3 } }).png().toBuffer();
    const inputs = await prepareInpaintInputs(reference, { crop: { x: 0, y: 0, width: 1, height: 1 } });
    expect(inputs.fabricMaskedRatio).toBeLessThan(inputs.maskedRatio);
    expect(inputs.fabricMaskedRatio).toBeGreaterThan(0);
  });

  it('smooths the non-print areas for extraction instead of keeping a hard garment edge', async () => {
    // Blue fabric on a white background: the white must not survive as a hard edge.
    const w = 200, h = 300;
    const rgb = Buffer.alloc(w * h * 3, 255);
    for (let y = 0; y < h; y += 1) for (let x = 30; x < 170; x += 1) { const p = (y * w + x) * 3; rgb[p] = 20; rgb[p + 1] = 60; rgb[p + 2] = 180; }
    const reference = await sharp(rgb, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
    const ex = await prepareExtractInput(reference, { crop: { x: 0, y: 0, width: 1, height: 1 } });
    const out = await sharp(Buffer.from(ex.imageDataUrl.split(',')[1], 'base64')).removeAlpha().raw().toBuffer();
    // A corner pixel (background in the photo) now carries the fabric color.
    expect(out[0]).toBeLessThan(120);
    expect(out[2]).toBeGreaterThan(120);
  });
});

describe('routing complex prints to image mode', () => {
  const box = [0.09, 0.02, 0.49, 0.65];
  const side = (elements: unknown[]) => ({ garmentBox: box, baseColor: '#1E3A8A', artwork: { present: false }, elements });

  it('promotes ethnic ornament, multi-color shard camo and textures clipped inside shapes', () => {
    expect(complexPrintOf([{ type: 'geometric-mosaic', color: '#14532D', description: 'All-over tone-on-tone traditional ethnic geometric mosaic' }])?.printKind).toBe('repeat');
    expect(complexPrintOf([{ type: 'halftone', color: '#DB2777', description: 'Magenta honeycomb hexagon grid pattern inside diagonal slash shapes' }])).not.toBeNull();
    expect(complexPrintOf([{ type: 'geometric-mosaic', color: '#DC2626', description: 'sharp angular shards', hints: { colors: ['#DC2626', '#2563EB'] } }], '#1E3A8A')).not.toBeNull();
  });

  it('keeps plain textures, tone-on-tone shards and lone claw marks as vectors', () => {
    expect(complexPrintOf([{ type: 'geometric-mosaic', color: '#00C3B6', description: 'Polygon shard mosaic', hints: { colors: ['#00C3B6', '#0C1214'] } }], '#00C3B2')).toBeNull();
    expect(complexPrintOf([{ type: 'halftone', color: '#ffffff', description: 'white dots shrinking toward the hem' }])).toBeNull();
    expect(complexPrintOf([{ type: 'slash-strokes', color: '#111111', description: 'three claw scratch marks' }])).toBeNull();
  });

  it('routes a promoted side to image mode and drops the claw marks it contains', () => {
    const routed = routeReferenceAnalysis({
      front: side([
        { type: 'halftone', color: '#DB2777', description: 'Magenta honeycomb grid inside diagonal slash shapes', bbox: [0.1, 0.1, 0.4, 0.5] },
        { type: 'slash-strokes', color: '#111111', description: 'claw marks', bbox: [0.2, 0.3, 0.3, 0.4] },
        { type: 'side-panel', color: '#000000', description: 'black side panels' },
      ]),
      back: { ...side([{ type: 'hem-band', color: '#ffffff', description: 'white hem' }]), garmentBox: [0.51, 0.02, 0.91, 0.65] },
    }, 1);
    expect(routed.routing.front).toMatchObject({ mode: 'image', vectorElements: ['side-panel'], promotedFrom: ['halftone'] });
    expect(routed.front.artwork.present).toBe(true);
    expect(routed.routing.back.mode).toBe('vector');
  });
});

describe('buildExtractPrompt', () => {
  it('names the base color and keeps accents off the background', () => {
    const prompt = buildExtractPrompt({ description: 'cyan radial burst', baseColor: '#0A2254', motifColors: ['#0A2254', '#12B7EA', '#136D71'], occluded: true });
    expect(prompt).toContain('Background and dominant color: #0A2254');
    expect(prompt).toContain('The motifs use only #12B7EA, #136D71');
    expect(prompt).toContain('never make #12B7EA the background');
    expect(prompt).toContain('continue the print down to the bottom edge');
    expect(prompt).toContain('cyan radial burst');
  });
});
