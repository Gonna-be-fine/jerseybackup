/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-explicit-any */
/**
 * Offline end-to-end check of "preview image -> build it" (no MySQL/auth/points).
 *
 *   $env:VERIFY_PROMPT='参考 NBA 快船队设计一套专业比赛球衣'; $env:VERIFY_TEXT='CLIPPERS'
 *   npx ts-node --transpile-only test/verify-concept.ts
 *
 * Writes concept.png, analysis.json, result.json and preview.svg to
 * debug-ai-images/verify-concept/<timestamp>/.
 */
import * as path from 'path';
import { promises as fs } from 'fs';
import { renderPreview } from './verify-ai-design';

require('dotenv').config({ path: process.env.ENV_FILE || '.env.development' });
require('reflect-metadata');

async function main() {
  const prompt = process.env.VERIFY_PROMPT || '参考 NBA 快船队设计一套专业的比赛球衣，要有口号和号码';
  const primaryText = process.env.VERIFY_TEXT ?? 'CLIPPERS';
  const productType = 'basketball';

  const { Test } = require('@nestjs/testing');
  const { Logger, ConsoleLogger } = require('@nestjs/common');
  const { BoundaryModule } = require('../src/boundary/boundary.module');
  const { BoundaryService } = require('../src/boundary/boundary.service');
  const { ImageGenerationModule } = require('../src/image-generation/image-generation.module');
  const { ImageGenerationService } = require('../src/image-generation/image-generation.service');
  const { ResourcesService } = require('../src/resources/resources.service');
  const { JerseyBoundaryTools } = require('../src/ai/tools/jersey-boundary.tools');
  const { JerseyDesignTools } = require('../src/agent/tools/jersey-design.tools');
  const { JerseyDesignStateTools } = require('../src/agent/tools/jersey-design-state.tools');
  const { JerseyDesignStateService } = require('../src/agent/jersey-design-state.service');
  const { JerseyDesignAgent } = require('../src/agent/jersey-design-agent.service');
  const { ZhipuChatModelProvider } = require('../src/agent/providers/zhipu-chat-model.provider');
  const { GarmentGraphicsService } = require('../src/agent/graphics/garment-graphics.service');
  const { AiService } = require('../src/ai/ai.service');

  const moduleRef = await Test.createTestingModule({
    imports: [BoundaryModule, ImageGenerationModule],
    providers: [
      JerseyBoundaryTools, JerseyDesignTools, ZhipuChatModelProvider, JerseyDesignAgent,
      JerseyDesignStateService, JerseyDesignStateTools, GarmentGraphicsService,
      { provide: ResourcesService, useValue: { searchResources: async () => ({ total: 0, items: [] }) } },
    ],
  }).compile();
  moduleRef.useLogger(new ConsoleLogger());

  const agent = moduleRef.get(JerseyDesignAgent);
  const imageGeneration = moduleRef.get(ImageGenerationService);
  const boundaryService = moduleRef.get(BoundaryService);
  const ai = Object.create(AiService.prototype);
  Object.assign(ai, { logger: new Logger('AiService'), jerseyDesignAgent: agent, imageGenerationService: imageGeneration });

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir = path.join('debug-ai-images', 'verify-concept', `${stamp}-${process.env.VISION_PROVIDER || 'gemini'}`);
  await fs.mkdir(outDir, { recursive: true });
  const timings: Record<string, number> = {};
  const step = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    const t = Date.now();
    console.log(`[verify-concept] START ${name}`);
    const value = await fn();
    timings[name] = Date.now() - t;
    console.log(`[verify-concept] DONE ${name} (${timings[name]}ms)`);
    return value;
  };

  // 1. Reference image: either a given file (VERIFY_IMAGE) or a generated preview.
  let concept: any = { name: 'reference image' };
  let brief: any = {};
  let imagePrompt = '';
  let match: RegExpExecArray;
  if (process.env.VERIFY_IMAGE) {
    const file = await fs.readFile(process.env.VERIFY_IMAGE);
    const mime = file[0] === 0xff && file[1] === 0xd8 ? 'image/jpeg' : 'image/png';
    match = /^data:([^;]+);base64,(.+)$/.exec(`data:${mime};base64,${file.toString('base64')}`)!;
    await fs.copyFile(process.env.VERIFY_IMAGE, path.join(outDir, 'concept' + path.extname(process.env.VERIFY_IMAGE)));
  } else {
    const plan: any = await step('concept plan', () => agent.generateConceptPlan(prompt, productType, primaryText));
    concept = plan.concepts[0];
    brief = plan.brief;
    imagePrompt = [
      'Flat product catalog image of ONE sleeveless sports jersey shown twice: front view on the left, back view on the right, same design and colors on both.',
      'Clean light grey background, even studio light, no people, no mannequin, no shorts, no text, no numbers, no logos.',
      concept.imagePrompt,
    ].join(' ');
    const dataUrl: string = await step('preview image', () => imageGeneration.generateImage(imagePrompt, '3:2'));
    match = /^data:([^;]+);base64,(.+)$/.exec(dataUrl)!;
    const ext = match[1].includes('jpeg') ? 'jpg' : 'png';
    await fs.writeFile(path.join(outDir, `concept.${ext}`), Buffer.from(match[2], 'base64'));
  }

  // 2. Read the image back.
  const analysis = process.env.VERIFY_ANALYSIS
    ? JSON.parse(await fs.readFile(process.env.VERIFY_ANALYSIS, 'utf8'))
    : await step('vision analysis', () => ai.analyzeConceptImagePart({ data: match[2], mimeType: match[1] }));
  await fs.writeFile(path.join(outDir, 'analysis.json'), JSON.stringify(analysis, null, 2), 'utf8');
  console.log(`[verify-concept] ANALYSIS ${JSON.stringify(analysis)}`);
  if (process.env.ANALYSIS_ONLY) {
    await moduleRef.close();
    return;
  }

  // 3. Build the editable design from it.
  const designPrompt = ai.buildConceptRealizationPrompt(prompt, analysis, concept, brief, primaryText);
  await fs.writeFile(path.join(outDir, 'design-prompt.txt'), designPrompt, 'utf8');
  // Reference artwork fallback (complex prints) runs in parallel, like selectDesignConcept.
  // Images are written into outDir instead of RESOURCE_BASE_DIR.
  const assetsFromArtwork = new Map<string, string>();
  let artworkIndex = 0;
  ai.persistConceptImage = async (dataUrl: string) => {
    const m = /^data:image\/(\w+);base64,(.+)$/s.exec(dataUrl);
    const file = `artwork-${++artworkIndex}.${m?.[1] === 'jpeg' ? 'jpg' : m?.[1] || 'png'}`;
    if (m) await fs.writeFile(path.join(outDir, file), Buffer.from(m[2], 'base64'));
    return `file://${file}`;
  };
  const artworkPromise = process.env.SKIP_ARTWORK
    ? Promise.resolve({ overlays: [], generated: 0, skipped: [], previews: {} })
    : step('reference artwork', () => ai.buildReferenceArtworkOverlays({ data: match[2], mimeType: match[1] }, analysis, `concept-${stamp}`));
  imageGeneration.beginDesignRequest?.();
  let result: any;
  try {
    result = await step('design agent', () => ai.tryBuildToolDrivenDesignResult(
      { workflow: 'legacy', prompt: designPrompt, productType, primaryText, currentColors: {} },
      `concept-${stamp}`,
    ));
    const artwork: any = await artworkPromise;
    ai.mergeReferenceArtwork(result, artwork);
    for (const o of result.designDocumentV2.layers.overlays) {
      if (o.asset?.url && artwork.previews[o.asset.url]) {
        assetsFromArtwork.set(o.asset.url, artwork.previews[o.asset.url]);
      }
    }
  } finally {
    await imageGeneration.endDesignRequest?.();
  }

  const assets = new Map<string, string>();
  for (const asset of result._generatedAssets || []) assets.set(asset.id, asset.dataUrl);
  // The preview SVG embeds artwork as data URLs.
  const doc = JSON.parse(JSON.stringify(result.designDocumentV2));
  for (const o of doc.layers.overlays) {
    if (o.asset?.url && assetsFromArtwork.has(o.asset.url)) o.asset.url = assetsFromArtwork.get(o.asset.url);
  }
  const boundary = await boundaryService.getBoundary(agent.resolveProductType(productType));
  await fs.writeFile(path.join(outDir, 'preview.svg'), renderPreview(doc, boundary, assets), 'utf8');
  await fs.writeFile(path.join(outDir, 'result.json'), JSON.stringify({
    prompt, primaryText, timings, concept: { name: concept.name, palette: concept.palette, imagePrompt },
    explanation: result.explanation, designRuleReport: result.designRuleReport,
    referenceArtwork: result.referenceArtwork,
    graphics: doc.layers.graphics, colorControls: doc.layers.colorControls,
    texts: doc.layers.texts.map((t: any) => ({ targetPathId: t.targetPathId, text: t.text, fill: t.fill })),
    overlayTypes: doc.layers.overlays.reduce((acc: any, o: any) => ({ ...acc, [o.type]: (acc[o.type] || 0) + 1 }), {}),
  }, null, 2), 'utf8');
  console.log(`[verify-concept] OUTPUT ${path.resolve(outDir)}`);
  console.log(`[verify-concept] TIMINGS ${JSON.stringify(timings)}`);
  await moduleRef.close();
}

main().catch((error) => {
  console.error('[verify-concept] FAILED', error);
  process.exit(1);
});
