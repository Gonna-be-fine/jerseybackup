/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-explicit-any */
/**
 * Read -> route -> compile -> render for reference images (no Agent, no image
 * generation). The Agent only executes the compiled calls, so this isolates
 * vision + routing + graphics library. Image-routed parts are listed, not drawn.
 *
 *   $env:VISION_PROVIDER='gemini'
 *   $env:SAMPLE_DIR='samples/1212'            # or $env:SAMPLES='a.jpg,b.jpg'
 *   $env:LIMIT='20'; $env:CONCURRENCY='3'; $env:FORCE='1' (ignore cache)
 *   npx ts-node --transpile-only test/rebuild-samples.ts
 *
 * Output: debug-ai-images/rebuild-samples/<name>.{svg,json} and summary.json
 */
import * as path from 'path';
import { promises as fs } from 'fs';
import { renderPreview } from './verify-ai-design';

require('dotenv').config({ path: process.env.ENV_FILE || '.env.development' });
require('reflect-metadata');

async function listInputs(): Promise<string[]> {
  if (process.env.SAMPLES) return process.env.SAMPLES.split(',').map((s) => s.trim()).filter(Boolean);
  const dir = process.env.SAMPLE_DIR || 'samples';
  const names = (await fs.readdir(dir)).filter((n) => /\.(jpe?g|png|webp)$/i.test(n)).sort();
  return names.slice(0, Number(process.env.LIMIT) || names.length).map((n) => path.join(dir, n));
}

async function main() {
  const { Logger } = require('@nestjs/common');
  const { AiService } = require('../src/ai/ai.service');
  const { BoundaryService } = require('../src/boundary/boundary.service');
  const { SvgBoundaryParser } = require('../src/boundary/svg-boundary.parser');
  const { PlacementValidator } = require('../src/boundary/placement-validator.service');
  const { GarmentGraphicsService } = require('../src/agent/graphics/garment-graphics.service');
  const { GraphicSpecSchema } = require('../src/agent/graphics/garment-graphics');
  const { compileReferenceAnalysis } = require('../src/agent/graphics/reference-compiler');
  const { planReferenceArtwork } = require('../src/agent/graphics/reference-artwork');

  const ai = Object.create(AiService.prototype);
  ai.logger = new Logger('AiService');
  const boundaryService = new BoundaryService(new SvgBoundaryParser(), new PlacementValidator());
  const graphics = new GarmentGraphicsService(boundaryService);
  const boundary = await boundaryService.getBoundary('basketball');
  const out = path.join('debug-ai-images', 'rebuild-samples');
  await fs.mkdir(out, { recursive: true });

  const files = await listInputs();
  const summary: any[] = [];
  const concurrency = Math.max(1, Number(process.env.CONCURRENCY) || 3);
  let next = 0;

  const runOne = async (file: string) => {
    const name = path.basename(file).replace(/\.\w+$/, '');
    const jsonPath = path.join(out, `${name}.json`);
    let analysis: any;
    if (!process.env.FORCE) {
      try { analysis = JSON.parse(await fs.readFile(jsonPath, 'utf8')).analysis; } catch { /* not cached */ }
    }
    const startedAt = Date.now();
    if (!analysis) {
      const buf = await fs.readFile(file);
      const mimeType = buf[0] === 0xff && buf[1] === 0xd8 ? 'image/jpeg' : buf.toString('ascii', 8, 12) === 'WEBP' ? 'image/webp' : 'image/png';
      analysis = await ai.analyzeConceptImagePart({ data: buf.toString('base64'), mimeType });
    }
    const compiled = compileReferenceAnalysis(analysis);
    const jobs = planReferenceArtwork(compiled, analysis);
    const overlays: any[] = [];
    const errors: string[] = [];
    for (const spec of compiled.graphics) {
      try {
        overlays.push(...(await graphics.render('basketball', GraphicSpecSchema.parse(spec))).overlays);
      } catch (error) {
        errors.push(`${spec.primitive}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const doc = { layers: { colorControls: compiled.colors, overlays, decals: [], texts: [], patterns: [] } };
    await fs.writeFile(path.join(out, `${name}.svg`), renderPreview(doc, boundary, new Map()), 'utf8');
    const row = {
      name,
      file,
      ms: Date.now() - startedAt,
      routing: analysis.routing || null,
      graphics: compiled.graphics.map((g: any) => `${g.regionId === 'BACK_BODY' ? 'B:' : ''}${g.primitive}`),
      imageJobs: jobs.map((j: any) => `${j.side}:${j.cropSource}`),
      unresolved: compiled.unresolved.map((u: any) => `${u.side}:${u.type}`),
      errors,
    };
    await fs.writeFile(jsonPath, JSON.stringify({ analysis, compiled, jobs, errors, row }, null, 2), 'utf8');
    summary.push(row);
    console.log(`[rebuild] ${name} ${row.ms}ms routing=${JSON.stringify(row.routing)} graphics=${row.graphics.join(',') || '-'} image=${row.imageJobs.join(',') || '-'} errors=${errors.join(' | ') || '-'}`);
  };

  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (next < files.length) {
      const file = files[next++];
      try {
        await runOne(file);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        summary.push({ name: path.basename(file), file, failed: message });
        console.log(`[rebuild] ${path.basename(file)} FAILED ${message}`);
      }
    }
  }));
  summary.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  await fs.writeFile(path.join(out, 'summary.json'), JSON.stringify(summary, null, 2), 'utf8');
  console.log(`[rebuild] DONE ${summary.length} images -> ${path.resolve(out)}`);
}

main().catch((error) => {
  console.error('[rebuild] FAILED', error);
  process.exit(1);
});
