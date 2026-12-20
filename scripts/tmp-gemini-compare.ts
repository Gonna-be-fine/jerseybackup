// Temporary comparison (deleted after use): Gemini image edit on the raw garment crop vs the smoothed extract input.
import { promises as fs, readFileSync, existsSync } from 'fs';
import * as path from 'path';
import sharp = require('sharp');

for (const file of ['.env.development', '.env']) {
  if (!existsSync(file)) continue;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/\s+#.*$/, '').trim().replace(/^["']|["']$/g, '');
  }
}

const hex = (v: unknown) => (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v.trim()) ? v.trim().toUpperCase() : null);

(async () => {
  const { GeminiImageProvider } = await import('../src/image-generation/providers/gemini-image.provider');
  const { BoundaryService } = await import('../src/boundary/boundary.service');
  const { SvgBoundaryParser } = await import('../src/boundary/svg-boundary.parser');
  const { PlacementValidator } = await import('../src/boundary/placement-validator.service');
  const { GarmentGraphicsService } = await import('../src/agent/graphics/garment-graphics.service');
  const { compileReferenceAnalysis } = await import('../src/agent/graphics/reference-compiler');
  const art = await import('../src/agent/graphics/reference-artwork');
  const { prepareExtractInput } = await import('../src/agent/graphics/reference-prep');
  const { getImageSize } = await import('../src/image-generation/image-edit.types');
  const gemini = new GeminiImageProvider();
  const graphics = new GarmentGraphicsService(new BoundaryService(new SvgBoundaryParser(), new PlacementValidator()));

  for (const dir of process.argv.slice(2)) {
    const name = path.basename(dir);
    const raw = JSON.parse(await fs.readFile(path.join(dir, 'result.json'), 'utf8'));
    const analysis = (raw.data ?? raw).result.visualAnalysis;
    const reference = await fs.readFile(path.join(dir, 'reference.jpg'));
    const size = getImageSize(reference)!;
    const compiled = compileReferenceAnalysis(analysis);
    const jobs = art.planReferenceArtwork(compiled, analysis, undefined, size.width / size.height);
    const out = path.join(dir, 'gemini');
    await fs.mkdir(out, { recursive: true });
    for (const job of jobs) {
      if (!job.crop || job.cropSource !== 'garment') continue;
      const view = analysis[job.side] || {};
      const baseColor = hex(view.baseColor) || undefined;
      const palette = Array.isArray(analysis.colorPalette) ? analysis.colorPalette : [];
      const motifColors = Array.from(new Set([...(view.artwork?.colors || []), ...palette.map((c: any) => c?.hex)].map(hex).filter((c): c is string => Boolean(c) && c !== baseColor)));
      const regionId = job.side === 'back' ? 'BACK_BODY' : 'FRONT_BODY';
      const outline = (await graphics.getRegionShape('basketball', regionId)).outline;
      const sidePanels = compiled.graphics.filter((g) => g.primitive === 'side-panel').map((g) => ({ width: g.width ?? 0.08, sides: (g.sides || 'both') as 'both' }));
      const ex = await prepareExtractInput(reference, { crop: job.crop, outline, visibleFraction: job.visibleFraction, sidePanels, textBoxes: art.inpaintMaskBoxes(view) });

      // Raw crop of the photo (no smoothing): the model removes everything itself.
      const px = { left: Math.round(job.crop.x * size.width), top: Math.round(job.crop.y * size.height) };
      const cropBuf = await sharp(reference).extract({
        left: px.left, top: px.top,
        width: Math.min(size.width - px.left, Math.round(job.crop.width * size.width)),
        height: Math.min(size.height - px.top, Math.round(job.crop.height * size.height)),
      }).png().toBuffer();
      const rawPrompt = [
        art.GARMENT_PRINT_PROMPT,
        job.description ? `The print in the photo: ${job.description}.` : '',
        job.occluded ? 'The bottom of the panel is hidden in the photo: continue the print down to the bottom edge.' : '',
        'Anything lying over the jersey (shorts, hands, tags) must also be replaced by the surrounding print.',
        baseColor ? `Keep the photo's colors: the dominant background color is about ${baseColor}.` : '',
        'The result must look like a clean vector-style print file: flat solid colors with crisp edges, no photographic shading, no fabric folds, no highlights.',
        'Remove every letter, word, number and logo and continue the pattern where they were.',
      ].filter(Boolean).join(' ');
      const variants: Array<[string, string, string]> = [
        ['raw', `data:image/png;base64,${cropBuf.toString('base64')}`, rawPrompt],
        ['smoothed', ex.imageDataUrl, art.buildExtractPrompt({ description: job.description, baseColor, motifColors, occluded: job.occluded })],
      ];
      for (const [tag, url, prompt] of variants) {
        const started = Date.now();
        try {
          const dataUrl = await gemini.editImage({ referenceDataUrl: url, prompt, negativePrompt: art.EXTRACT_NEGATIVE, width: ex.width, height: ex.height });
          await fs.writeFile(path.join(out, `${job.side}-${tag}.png`), await sharp(Buffer.from(dataUrl.split(',')[1], 'base64')).png().toBuffer());
          console.log(`${name} ${job.side} ${tag} ok ${Math.round((Date.now() - started) / 1000)}s`);
        } catch (error) {
          console.log(`${name} ${job.side} ${tag} FAILED ${Math.round((Date.now() - started) / 1000)}s: ${(error instanceof Error ? error.message : String(error)).slice(0, 200)}`);
          if (/quota|429|exceeded/i.test(String(error))) process.exit(0);
        }
      }
    }
  }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
