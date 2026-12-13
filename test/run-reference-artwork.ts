/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-explicit-any */
/**
 * Run the reference-artwork step (fabric prep + image model) for cached
 * analyses from test/rebuild-samples.ts, without DB / Agent / points.
 *
 *   $env:IMAGE_GENERATION_PROVIDER='gemini'   # or comfyui
 *   $env:SAMPLES='samples/1212/916370f1bffb1bf872ed001e9b03db86.jpg'
 *   npx ts-node --transpile-only test/run-reference-artwork.ts
 *
 * Writes debug-ai-images/reference-artwork/<name>/{<job>-input.png,<job>-output.*,report.json}.
 */
import * as path from 'path';
import { promises as fs } from 'fs';

require('dotenv').config({ path: process.env.ENV_FILE || '.env.development' });
require('reflect-metadata');

async function main() {
  const { Test } = require('@nestjs/testing');
  const { Logger, ConsoleLogger } = require('@nestjs/common');
  const { ImageGenerationModule } = require('../src/image-generation/image-generation.module');
  const { ImageGenerationService } = require('../src/image-generation/image-generation.service');
  const { BoundaryService } = require('../src/boundary/boundary.service');
  const { SvgBoundaryParser } = require('../src/boundary/svg-boundary.parser');
  const { PlacementValidator } = require('../src/boundary/placement-validator.service');
  const { GarmentGraphicsService } = require('../src/agent/graphics/garment-graphics.service');
  const { AiService } = require('../src/ai/ai.service');

  const moduleRef = await Test.createTestingModule({ imports: [ImageGenerationModule] }).compile();
  moduleRef.useLogger(new ConsoleLogger());
  const imageGeneration = moduleRef.get(ImageGenerationService);
  const ai = Object.create(AiService.prototype);
  Object.assign(ai, {
    logger: new Logger('AiService'),
    imageGenerationService: imageGeneration,
    garmentGraphics: new GarmentGraphicsService(new BoundaryService(new SvgBoundaryParser(), new PlacementValidator())),
  });

  for (const file of (process.env.SAMPLES || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const name = path.basename(file).replace(/\.\w+$/, '');
    const outDir = path.join('debug-ai-images', 'reference-artwork', name.slice(0, 8));
    await fs.mkdir(outDir, { recursive: true });
    let index = 0;
    ai.persistConceptImage = async (dataUrl: string) => {
      const m = /^data:image\/(\w+);base64,(.+)$/s.exec(dataUrl);
      const f = `img-${++index}.${m?.[1] === 'jpeg' ? 'jpg' : m?.[1] || 'png'}`;
      if (m) await fs.writeFile(path.join(outDir, f), Buffer.from(m[2], 'base64'));
      return `file://${f}`;
    };
    const cached = JSON.parse(await fs.readFile(path.join('debug-ai-images', 'rebuild-samples', `${name}.json`), 'utf8'));
    const buf = await fs.readFile(file);
    const mimeType = buf[0] === 0xff && buf[1] === 0xd8 ? 'image/jpeg' : 'image/png';
    const startedAt = Date.now();
    imageGeneration.beginDesignRequest?.();
    let result: any;
    try {
      result = await ai.buildReferenceArtworkOverlays({ data: buf.toString('base64'), mimeType }, cached.analysis, `ref-${name.slice(0, 8)}`, 'basketball');
    } finally {
      await imageGeneration.endDesignRequest?.();
    }
    await fs.writeFile(path.join(outDir, 'report.json'), JSON.stringify({ routing: cached.analysis.routing, jobs: result.jobs, skipped: result.skipped }, null, 2), 'utf8');
    console.log(`[artwork] ${name.slice(0, 8)} ${Date.now() - startedAt}ms generated=${result.generated} skipped=${JSON.stringify(result.skipped)}`);
    for (const j of result.jobs) console.log(`[artwork]   ${j.id} mode=${j.mode} input=${j.inputUrl} output=${j.url} kept=${j.keptRatio} err=${j.error || '-'}`);
  }
  await moduleRef.close();
}

main().catch((error) => {
  console.error('[artwork] FAILED', error);
  process.exit(1);
});
