/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-explicit-any */
/**
 * Read -> compile -> render for a list of reference images (no Agent, no text).
 * The Agent only executes the compiled calls, so this isolates vision + library.
 *
 *   $env:SAMPLES='a.jpg,b.jpg'; npx ts-node --transpile-only test/rebuild-samples.ts
 */
import * as path from 'path';
import { promises as fs } from 'fs';
import { renderPreview } from './verify-ai-design';

require('dotenv').config({ path: process.env.ENV_FILE || '.env.development' });
require('reflect-metadata');

async function main() {
  const { Logger } = require('@nestjs/common');
  const { AiService } = require('../src/ai/ai.service');
  const { BoundaryService } = require('../src/boundary/boundary.service');
  const { SvgBoundaryParser } = require('../src/boundary/svg-boundary.parser');
  const { PlacementValidator } = require('../src/boundary/placement-validator.service');
  const { GarmentGraphicsService } = require('../src/agent/graphics/garment-graphics.service');
  const { GraphicSpecSchema } = require('../src/agent/graphics/garment-graphics');
  const { compileReferenceAnalysis } = require('../src/agent/graphics/reference-compiler');

  const ai = Object.create(AiService.prototype);
  ai.logger = new Logger('AiService');
  const boundaryService = new BoundaryService(new SvgBoundaryParser(), new PlacementValidator());
  const graphics = new GarmentGraphicsService(boundaryService);
  const boundary = await boundaryService.getBoundary('basketball');
  const out = path.join('debug-ai-images', 'rebuild-samples');
  await fs.mkdir(out, { recursive: true });

  for (const file of (process.env.SAMPLES || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const name = path.basename(file).replace(/\.\w+$/, '');
    const buf = await fs.readFile(file);
    const mimeType = buf[0] === 0xff && buf[1] === 0xd8 ? 'image/jpeg' : 'image/png';
    const analysis = await ai.analyzeConceptImagePart({ data: buf.toString('base64'), mimeType });
    const compiled = compileReferenceAnalysis(analysis);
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
    await fs.writeFile(path.join(out, `${name}.json`), JSON.stringify({ analysis, compiled, errors }, null, 2), 'utf8');
    console.log(`[rebuild] ${name} graphics=${compiled.graphics.map((g: any) => g.primitive).join(',')} unresolved=${compiled.unresolved.map((u: any) => u.type).join(',') || '-'} errors=${errors.length}`);
    console.log(`[rebuild] ${name} SPECS ${JSON.stringify(compiled.graphics)}`);
  }
}

main().catch((error) => {
  console.error('[rebuild] FAILED', error);
  process.exit(1);
});
