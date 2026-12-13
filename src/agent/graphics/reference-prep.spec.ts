import sharp = require('sharp');
import { buildFabricMask, prepareInpaintInputs, GENERIC_TANK_OUTLINE } from './reference-prep';
import { compositeOutsideMask } from '../../image-generation/image-generation.service';

const GRID_W = 96;
const GRID_H = 128;
const at = (mask: Uint8Array, u: number, v: number) => mask[Math.min(GRID_H - 1, Math.floor(v * GRID_H)) * GRID_W + Math.min(GRID_W - 1, Math.floor(u * GRID_W))];
const pngUrl = async (raw: Buffer, w: number, h: number, ch: 1 | 3) =>
  `data:image/png;base64,${(await sharp(raw, { raw: { width: w, height: h, channels: ch } }).png().toBuffer()).toString('base64')}`;
const rawOf = async (url: string, ch: 1 | 3) => {
  const img = sharp(Buffer.from(url.split(',')[1], 'base64'));
  return (ch === 1 ? img.greyscale().extractChannel(0) : img.removeAlpha()).raw().toBuffer();
};

describe('inpainting inputs for reference artwork', () => {
  it('keeps only printed body fabric: no neck, background, side panels or text', () => {
    const plain = buildFabricMask({ outline: GENERIC_TANK_OUTLINE });
    expect(at(plain, 0.5, 0.6)).toBe(1);
    expect(at(plain, 0.5, 0.05)).toBe(0);
    expect(at(plain, 0.03, 0.15)).toBe(0);
    expect(at(plain, 0.01, 0.7)).toBe(0);
    const panels = buildFabricMask({ outline: GENERIC_TANK_OUTLINE, sidePanels: [{ width: 0.08, sides: 'both' }] });
    expect(at(panels, 0.08, 0.7)).toBe(0);
    expect(at(panels, 0.5, 0.7)).toBe(1);
    const text = buildFabricMask({
      outline: GENERIC_TANK_OUTLINE,
      crop: { x: 0.1, y: 0.1, width: 0.4, height: 0.5 },
      textBoxes: [{ x: 0.2, y: 0.3, width: 0.2, height: 0.06 }],
    });
    expect(at(text, 0.5, 0.48)).toBe(0);
    expect(at(text, 0.5, 0.8)).toBe(1);
  });

  it('keeps the original pixels, masks the rest, and pads a hidden hem', async () => {
    const W = 200;
    const H = 260;
    const raw = Buffer.alloc(W * H * 3);
    for (let p = 0; p < W * H; p += 1) { raw[p * 3] = 20; raw[p * 3 + 1] = 40; raw[p * 3 + 2] = 200; }
    const png = await sharp(raw, { raw: { width: W, height: H, channels: 3 } }).png().toBuffer();
    const full = await prepareInpaintInputs(png, { crop: { x: 0, y: 0, width: 1, height: 1 }, outline: GENERIC_TANK_OUTLINE });
    expect(full.width % 64).toBe(0);
    expect(full.height % 64).toBe(0);
    expect(full.maskedRatio).toBeGreaterThan(0.15); // background, neck, trims
    expect(full.maskedRatio).toBeLessThan(0.8);
    const mask = await rawOf(full.maskDataUrl, 1);
    const centre = Math.floor(full.height * 0.6) * full.width + Math.floor(full.width / 2);
    expect(mask[centre]).toBeLessThan(40);   // chest kept
    expect(mask[5 * full.width + Math.floor(full.width / 2)]).toBeGreaterThan(200); // neck repainted
    const image = await rawOf(full.imageDataUrl, 3);
    expect(image[centre * 3 + 2]).toBeGreaterThan(180); // original blue, untouched

    const hidden = await prepareInpaintInputs(png, { crop: { x: 0, y: 0, width: 1, height: 1 }, outline: GENERIC_TANK_OUTLINE, visibleFraction: 0.6 });
    const hmask = await rawOf(hidden.maskDataUrl, 1);
    expect(hidden.height).toBeGreaterThan(hidden.width); // canvas extended below the crop
    expect(hmask[(hidden.height - 3) * hidden.width + Math.floor(hidden.width / 2)]).toBeGreaterThan(200); // hem repainted
  });

  it('composites generated pixels only inside the mask', async () => {
    const w = 64;
    const h = 64;
    const orig = await pngUrl(Buffer.alloc(w * h * 3, 10), w, h, 3);
    const gen = await pngUrl(Buffer.alloc(w * h * 3, 250), w, h, 3);
    const m = Buffer.alloc(w * h, 0);
    for (let y = 0; y < h; y += 1) for (let x = 32; x < w; x += 1) m[y * w + x] = 255;
    const out = await rawOf(await compositeOutsideMask(orig, gen, await pngUrl(m, w, h, 1), w, h), 3);
    expect(out[(10 * w + 5) * 3]).toBe(10);
    expect(out[(10 * w + 50) * 3]).toBe(250);
  });
});
