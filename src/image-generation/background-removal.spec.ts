import sharp = require('sharp');
import { removeFlatBackground } from './background-removal';

/** 200x200 white canvas, a red ring (outer r=60, inner r=30) whose hole is white too. */
async function ringOnWhite(background = { r: 255, g: 255, b: 255 }) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200">
    <rect width="200" height="200" fill="rgb(${background.r},${background.g},${background.b})"/>
    <circle cx="100" cy="100" r="60" fill="#D0103A"/>
    <circle cx="100" cy="100" r="30" fill="#FFFFFF"/>
  </svg>`;
  return sharp(Buffer.from(svg)).jpeg({ quality: 92 }).toBuffer();
}

const alphaAt = async (png: Buffer, x: number, y: number) => {
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return data[(y * info.width + x) * 4 + 3];
};

describe('removeFlatBackground', () => {
  it('clears the edge-connected background but keeps white enclosed by the artwork', async () => {
    const result = await removeFlatBackground(await ringOnWhite());
    expect(result.removed).toBe(true);
    const meta = await sharp(result.buffer).metadata();
    expect(meta.format).toBe('png');
    // Trimmed to the ring (120px) plus ~6% padding on each side.
    expect(meta.width).toBeGreaterThan(120);
    expect(meta.width).toBeLessThan(150);
    const w = meta.width!;
    expect(await alphaAt(result.buffer, 1, 1)).toBe(0); // corner = background
    expect(await alphaAt(result.buffer, Math.round(w / 2), Math.round(w / 2))).toBe(255); // white hole stays
    expect(await alphaAt(result.buffer, Math.round(w / 2), Math.round(w / 2 - 45))).toBe(255); // red ring
  });

  it('works on a light grey background too', async () => {
    const result = await removeFlatBackground(await ringOnWhite({ r: 236, g: 236, b: 236 }));
    expect(result.removed).toBe(true);
  });

  it('leaves images without a flat border alone', async () => {
    const noisy = await sharp({
      create: { width: 64, height: 64, channels: 3, background: { r: 0, g: 0, b: 0 } },
    }).composite([{
      input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64">
        <rect width="32" height="64" fill="#ff0000"/><rect x="32" width="32" height="64" fill="#00ff00"/></svg>`),
    }]).png().toBuffer();
    const result = await removeFlatBackground(noisy);
    expect(result.removed).toBe(false);
    expect(result.buffer).toBe(noisy);
  });

  it('leaves already transparent images alone', async () => {
    const transparent = await sharp({
      create: { width: 64, height: 64, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    }).png().toBuffer();
    expect((await removeFlatBackground(transparent)).reason).toBe('already transparent');
  });

  it('can also clear background-colored islands enclosed by the artwork (letter counters)', async () => {
    const png = await ringOnWhite();
    const stillFilled = await removeFlatBackground(png);
    const stillMeta = await sharp(stillFilled.buffer).metadata();
    expect(await alphaAt(stillFilled.buffer, Math.round(stillMeta.width! / 2), Math.round(stillMeta.height! / 2))).toBe(255);

    const keyed = await removeFlatBackground(png, { removeEnclosed: true });
    expect(keyed.removed).toBe(true);
    const meta = await sharp(keyed.buffer).metadata();
    const centerX = Math.round(meta.width! / 2);
    const centerY = Math.round(meta.height! / 2);
    expect(await alphaAt(keyed.buffer, centerX, centerY)).toBe(0);
    expect(await alphaAt(keyed.buffer, centerX, Math.round(centerY - 45))).toBe(255);
  });
});
