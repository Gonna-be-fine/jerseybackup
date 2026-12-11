/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-explicit-any */
/**
 * Offline verification of the V2 design Agent (no MySQL, no auth, no points).
 *
 *   npx ts-node --transpile-only test/verify-ai-design.ts "设计提示词" "SHARKS"
 *
 * Writes result.json, generated assets and a rough preview.svg to
 * debug-ai-images/verify/<timestamp>/. The preview is an approximation of the
 * Fabric renderer (colors, vector overlays, image overlays, text, decal slots);
 * repeat patterns are listed but not drawn.
 */
import * as path from 'path';
import { promises as fs } from 'fs';

require('dotenv').config({ path: process.env.ENV_FILE || '.env.development' });
require('reflect-metadata');

const DEFAULT_PROMPT = '设计一款黑金配色的篮球队服，整体风格未来、速度感强，胸前突出球队名称，侧面加入锐利的斜向分割线。';

async function main() {
  // Environment variables avoid Windows npx.cmd mangling non-ASCII arguments.
  const prompt = process.env.VERIFY_PROMPT || process.argv[2] || DEFAULT_PROMPT;
  const primaryText = process.env.VERIFY_TEXT ?? process.argv[3] ?? 'SHARKS';
  const productType = process.argv[4] || 'basketball';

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
      JerseyBoundaryTools,
      JerseyDesignTools,
      ZhipuChatModelProvider,
      JerseyDesignAgent,
      JerseyDesignStateService,
      JerseyDesignStateTools,
      GarmentGraphicsService,
      // Asset library search needs MySQL; an empty library is fine for this check.
      { provide: ResourcesService, useValue: { searchResources: async () => ({ total: 0, items: [] }) } },
    ],
  }).compile();
  // The testing module only prints errors by default; show the Agent trace.
  moduleRef.useLogger(new ConsoleLogger());

  const agent = moduleRef.get(JerseyDesignAgent);
  const imageGeneration = moduleRef.get(ImageGenerationService);
  const boundaryService = moduleRef.get(BoundaryService);

  // Use the real prompt builder in AiService without its DB/points dependencies.
  const ai = Object.create(AiService.prototype);
  Object.assign(ai, {
    logger: new Logger('AiService'),
    jerseyDesignAgent: agent,
    imageGenerationService: imageGeneration,
  });

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir = path.join('debug-ai-images', 'verify', stamp);
  await fs.mkdir(outDir, { recursive: true });

  const dto = { workflow: 'legacy', prompt, productType, primaryText: primaryText || undefined, currentColors: {} };
  console.log(`[verify] prompt=${prompt} primaryText=${primaryText} out=${outDir}`);
  const startedAt = Date.now();
  imageGeneration.beginDesignRequest?.();
  let result: any;
  try {
    result = await ai.tryBuildToolDrivenDesignResult(dto, `verify-${stamp}`);
  } finally {
    await imageGeneration.endDesignRequest?.();
  }
  const elapsed = Date.now() - startedAt;

  // Persist generated assets locally and keep data URLs for the preview.
  const assets = new Map<string, string>();
  for (const asset of result._generatedAssets || []) {
    assets.set(asset.id, asset.dataUrl);
    const match = /^data:([^;]+);base64,(.+)$/.exec(asset.dataUrl || '');
    if (match) {
      const ext = match[1].includes('svg') ? 'svg' : match[1].includes('jpeg') ? 'jpg' : 'png';
      await fs.writeFile(path.join(outDir, `asset-${asset.id}.${ext}`), Buffer.from(match[2], 'base64'));
    }
  }

  const doc = result.designDocumentV2;
  const boundary = await boundaryService.getBoundary(agent.resolveProductType(productType));
  const svg = renderPreview(doc, boundary, assets);
  await fs.writeFile(path.join(outDir, 'preview.svg'), svg, 'utf8');

  const summary = {
    prompt,
    primaryText,
    elapsedMs: elapsed,
    explanation: result.explanation,
    designRuleReport: result.designRuleReport,
    visualDesignSystem: doc.visualDesignSystem,
    counts: {
      colorControls: Object.keys(doc.layers.colorControls).length,
      overlays: doc.layers.overlays.length,
      patterns: doc.layers.patterns.length,
      decals: doc.layers.decals.length,
      texts: doc.layers.texts.length,
      generatedAssets: assets.size,
    },
    designDocumentV2: JSON.parse(JSON.stringify(doc, (key, value) =>
      typeof value === 'string' && value.startsWith('data:') ? '[data-url]' : value)),
  };
  await fs.writeFile(path.join(outDir, 'result.json'), JSON.stringify(summary, null, 2), 'utf8');
  console.log(`[verify] DONE ${elapsed}ms score=${result.designRuleReport?.score} issues=${result.designRuleReport?.issues?.length} fixes=${result.designRuleReport?.fixes?.length}`);
  console.log(`[verify] OUTPUT ${path.resolve(outDir)}`);
  await moduleRef.close();
}

function esc(value: string) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function renderPreview(doc: any, boundary: any, assets: Map<string, string>): string {
  const vb = boundary.viewBox;
  const regions = new Map<string, any>(boundary.garmentRegions.map((r: any) => [r.id, r]));
  const matrix = (m: any) => (m ? `matrix(${m.a} ${m.b} ${m.c} ${m.d} ${m.e} ${m.f})` : '');
  const toRoot = (r: any, x: number, y: number) => {
    const b = r.geometryBounds;
    return { x: b.x + x * b.width, y: b.y + y * b.height };
  };
  const defs: string[] = [];
  const body: string[] = [];

  for (const region of boundary.garmentRegions) {
    if (!region.geometry || !region.geometryBounds) continue;
    defs.push(`<clipPath id="clip-${region.id}"><path d="${region.geometry}" transform="${matrix(region.matrix)}"/></clipPath>`);
    const fill = doc.layers.colorControls[region.id] || region.fill || '#DDDDDD';
    body.push(`<path d="${region.geometry}" transform="${matrix(region.matrix)}" fill="${fill}"/>`);

    const overlays = doc.layers.overlays
      .filter((o: any) => o.regionId === region.id)
      .sort((a: any, b: any) => (a.zIndex ?? 0) - (b.zIndex ?? 0));
    const parts: string[] = [];
    for (const o of overlays) {
      const p = o.position;
      const tl = toRoot(region, p.x, p.y);
      const br = toRoot(region, p.x + p.width, p.y + p.height);
      const cx = (tl.x + br.x) / 2;
      const cy = (tl.y + br.y) / 2;
      const rot = o.rotation ? ` transform="rotate(${o.rotation} ${cx} ${cy})"` : '';
      const opacity = o.opacity ?? 1;
      if (o.type === 'shape' && o.points?.length) {
        const pts = o.points
          .map((pt: any) => toRoot(region, p.x + pt.x * p.width, p.y + pt.y * p.height))
          .map((pt: any) => `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`)
          .join(' ');
        const stroke = o.stroke && o.strokeWidth ? ` stroke="${o.stroke}" stroke-width="${o.strokeWidth}"` : '';
        parts.push(`<polygon points="${pts}" fill="${o.fill}" opacity="${opacity}"${stroke}${rot}/>`);
      } else if (o.type === 'template-shape') {
        const src = regions.get(o.sourceRegionId);
        if (src?.geometry) parts.push(`<path d="${src.geometry}" transform="${matrix(src.matrix)}" fill="${o.fill}" opacity="${opacity}"/>`);
      } else if (o.type === 'image' || o.type === 'svg') {
        const url: string = o.asset?.url || '';
        const href = url.startsWith('generated://') ? assets.get(url.slice('generated://'.length)) || '' : url;
        const par = o.fit === 'stretch' ? 'none' : o.fit === 'contain' ? 'xMidYMid meet' : 'xMidYMid slice';
        if (href) parts.push(`<image href="${esc(href)}" x="${tl.x}" y="${tl.y}" width="${br.x - tl.x}" height="${br.y - tl.y}" preserveAspectRatio="${par}" opacity="${opacity}"${rot}/>`);
      }
    }
    if (parts.length) body.push(`<g clip-path="url(#clip-${region.id})">${parts.join('')}</g>`);
    body.push(`<path d="${region.geometry}" transform="${matrix(region.matrix)}" fill="none" stroke="#333" stroke-width="3"/>`);
  }

  for (const slot of boundary.imageSlots || []) {
    const decal = doc.layers.decals.find((d: any) => d.targetSlotId === slot.id);
    if (!decal) continue;
    const b = slot.bounds;
    body.push(`<rect x="${b.x}" y="${b.y}" width="${b.width}" height="${b.height}" fill="none" stroke="#FF00AA" stroke-width="4" stroke-dasharray="12 8"/>`);
    body.push(`<text x="${b.x + b.width / 2}" y="${b.y + b.height / 2}" font-size="${Math.max(16, b.height / 6)}" fill="#FF00AA" text-anchor="middle" dominant-baseline="central" font-family="Arial">${esc(decal.role || 'decal')}</text>`);
  }

  for (const t of doc.layers.texts) {
    const regionId = t.targetRegion || (['PLAYER_NAME', 'NUMBER_BACK'].includes(t.targetPathId) ? 'BACK_BODY' : 'FRONT_BODY');
    const region = regions.get(regionId);
    if (!region?.geometryBounds || typeof t.x !== 'number' || typeof t.y !== 'number') continue;
    const pt = toRoot(region, t.x, t.y);
    const stroke = t.stroke && t.strokeWidth ? ` stroke="${t.stroke}" stroke-width="${t.strokeWidth}" paint-order="stroke"` : '';
    body.push(`<text x="${pt.x}" y="${pt.y}" font-size="${t.fontSize}" font-weight="${t.fontWeight || 800}" fill="${t.fill}"${stroke} text-anchor="middle" dominant-baseline="central" font-family="Arial Black, Impact, sans-serif" letter-spacing="${((t.charSpacing || 0) / 1000) * t.fontSize}">${esc(t.text)}</text>`);
  }

  const legend = doc.layers.patterns.length
    ? `<text x="${vb.x + 20}" y="${vb.y + vb.height - 20}" font-size="28" fill="#666" font-family="Arial">patterns (not drawn): ${esc(doc.layers.patterns.map((p: any) => `${p.id}:${p.brief}`).join(' | '))}</text>`
    : '';

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb.x} ${vb.y} ${vb.width} ${vb.height}" width="${vb.width}" height="${vb.height}">`
    + `<defs>${defs.join('')}</defs><rect x="${vb.x}" y="${vb.y}" width="${vb.width}" height="${vb.height}" fill="#F4F4F5"/>`
    + body.join('') + legend + '</svg>';
}

if (require.main === module) {
  main().catch((error) => {
    console.error('[verify] FAILED', error);
    process.exit(1);
  });
}
