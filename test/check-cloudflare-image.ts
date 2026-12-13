/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * Smoke test for the Cloudflare Workers AI image provider (real API calls).
 *
 *   # .env.development: CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN
 *   npx ts-node --transpile-only test/check-cloudflare-image.ts [reference.jpg]
 *
 * Runs text-to-image and, with a reference image, a reference edit and an
 * emulated inpaint (centre hole). Output: debug-ai-images/cloudflare/*.png
 * Each run costs a few hundred Neurons (free tier: 10,000 per day).
 */
import { promises as fs } from 'fs';
import * as path from 'path';

require('dotenv').config({ path: process.env.ENV_FILE || '.env.development' });
require('reflect-metadata');
const sharp = require('sharp');
const { CloudflareImageProvider } = require('../src/image-generation/providers/cloudflare-image.provider');

const OUT = path.join('debug-ai-images', 'cloudflare');
const save = async (name: string, dataUrl: string) => {
  const file = path.join(OUT, `${name}.png`);
  await fs.writeFile(file, await sharp(Buffer.from(dataUrl.split(',')[1], 'base64')).png().toBuffer());
  console.log(`[cf] saved ${path.resolve(file)}`);
};
const timed = async <T>(label: string, fn: () => Promise<T>) => {
  const t = Date.now();
  const r = await fn();
  console.log(`[cf] ${label} ${Date.now() - t}ms`);
  return r;
};

async function main() {
  await fs.mkdir(OUT, { recursive: true });
  const provider = new CloudflareImageProvider();
  try {
    await save('generate', await timed('generate', () => provider.generateImage(
      'Seamless all-over sportswear sublimation print, navy blue base with sharp white geometric shards and thin gold lines, flat fabric texture, no text, no garment',
      '1:1',
    )));
    const ref = process.argv[2];
    if (!ref) {
      console.log('[cf] pass a reference image path to also test edit + inpaint');
      return;
    }
    const buf = await sharp(await fs.readFile(ref)).resize(768, 768, { fit: 'cover' }).png().toBuffer();
    const refUrl = `data:image/png;base64,${buf.toString('base64')}`;
    await save('edit', await timed('edit', () => provider.editImage({
      referenceDataUrl: refUrl,
      prompt: 'Turn the jersey print in this photo into a flat, seamless, full-bleed fabric print. No garment, no person, no text, no logos.',
      width: 768,
      height: 768,
    })));
    const mask = Buffer.alloc(768 * 768);
    for (let y = 288; y < 480; y += 1) for (let x = 288; x < 480; x += 1) mask[y * 768 + x] = 255;
    const maskUrl = `data:image/png;base64,${(await sharp(mask, { raw: { width: 768, height: 768, channels: 1 } }).png().toBuffer()).toString('base64')}`;
    await save('inpaint', await timed('inpaint', () => provider.inpaintImage({
      imageDataUrl: refUrl,
      maskDataUrl: maskUrl,
      prompt: 'Seamless sportswear fabric print.',
      width: 768,
      height: 768,
    })));
  } finally {
    await provider.onModuleDestroy();
  }
}

main().catch((error) => {
  console.error('[cf] FAILED', error);
  process.exit(1);
});
