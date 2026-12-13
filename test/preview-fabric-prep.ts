/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-explicit-any */
/**
 * Offline check of the inpainting inputs (image + mask) built before ComfyUI (no model calls).
 * Uses cached analyses from test/rebuild-samples.ts.
 *
 *   $env:SAMPLES='samples/1212/658756525f94acf504cf56f9f51f1ceb.jpg'
 *   npx ts-node --transpile-only test/preview-fabric-prep.ts
 *
 * Writes debug-ai-images/fabric-prep/<name>-<side>-{image,mask,preview}.png.
 */
import * as path from 'path';
import { promises as fs } from 'fs';

require('reflect-metadata');

async function main() {
  const { BoundaryService } = require('../src/boundary/boundary.service');
  const { SvgBoundaryParser } = require('../src/boundary/svg-boundary.parser');
  const { PlacementValidator } = require('../src/boundary/placement-validator.service');
  const { GarmentGraphicsService } = require('../src/agent/graphics/garment-graphics.service');
  const { compileReferenceAnalysis } = require('../src/agent/graphics/reference-compiler');
  const { planReferenceArtwork, routeReferenceAnalysis } = require('../src/agent/graphics/reference-artwork');
  const { prepareInpaintInputs } = require('../src/agent/graphics/reference-prep');
  const graphics = new GarmentGraphicsService(new BoundaryService(new SvgBoundaryParser(), new PlacementValidator()));
  const out = path.join('debug-ai-images', 'fabric-prep');
  await fs.mkdir(out, { recursive: true });

  for (const file of (process.env.SAMPLES || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const name = path.basename(file).replace(/\.\w+$/, '');
    const cached = JSON.parse(await fs.readFile(path.join('debug-ai-images', 'rebuild-samples', `${name}.json`), 'utf8'));
    // Force image mode on every side that has a garment box, to exercise the prep.
    const analysis = process.env.FORCE_IMAGE ? routeReferenceAnalysis(markApproximate(cached.analysis)) : cached.analysis;
    const compiled = compileReferenceAnalysis(analysis);
    const jobs = planReferenceArtwork(compiled, analysis);
    const buf = await fs.readFile(file);
    for (const job of jobs.filter((j: any) => j.cropSource === 'garment')) {
      const regionId = job.side === 'back' ? 'BACK_BODY' : 'FRONT_BODY';
      const outline = (await graphics.getRegionShape('basketball', regionId)).outline;
      const sidePanels = compiled.graphics
        .filter((g: any) => g.primitive === 'side-panel' && (g.regionId === regionId || g.counterpart !== 'none'))
        .map((g: any) => ({ width: g.width ?? 0.08, sides: g.sides || 'both' }));
      const { inpaintMaskBoxes } = require('../src/agent/graphics/reference-artwork');
      const textBoxes = inpaintMaskBoxes(analysis?.[job.side]);
      const result = await prepareInpaintInputs(buf, { crop: job.crop, outline, visibleFraction: job.visibleFraction, sidePanels, textBoxes });
      const base = path.join(out, `${name.slice(0, 8)}-${job.side}`);
      for (const [suffix, url] of [['image', result.imageDataUrl], ['mask', result.maskDataUrl], ['preview', result.previewDataUrl]]) {
        await fs.writeFile(`${base}-${suffix}.png`, Buffer.from(String(url).split(',')[1], 'base64'));
      }
      console.log(`[prep] ${base} ${result.width}x${result.height} repaint=${(result.maskedRatio * 100).toFixed(0)}% panels=${JSON.stringify(sidePanels)} text=${textBoxes.length}`);
    }
  }
}

function markApproximate(analysis: any) {
  const copy = JSON.parse(JSON.stringify(analysis));
  for (const side of ['front', 'back']) {
    for (const e of copy[side]?.elements || []) if (!['side-panel', 'sash', 'hem-band', 'shoulder-yoke'].includes(e.type)) e.libraryFit = 'approximate';
  }
  return copy;
}

main().catch((error) => {
  console.error('[prep] FAILED', error);
  process.exit(1);
});
