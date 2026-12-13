/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-explicit-any */
/**
 * Batch survey: which jersey graphics does the parametric library NOT cover?
 *
 *   $env:VISION_PROVIDER='gemini'      # or zhipu
 *   $env:IMAGE_DIR='E:\兼职\aijerseygit\public\images\clothes'
 *   $env:PER_DESIGN='1'; $env:LIMIT='40'
 *   npx ts-node --transpile-only test/collect-graphics-gaps.ts
 *
 * For every image: vision analysis -> reference compiler -> record which
 * elements mapped to a primitive and which stayed unresolved. Results are
 * cached per image (re-runs skip finished images). Finally the unresolved
 * descriptions are grouped by a text model into candidate new primitives.
 *
 * Output: debug-ai-images/graphics-gaps/<provider>/{cache/*.json, report.json, report.md}
 */
import * as path from 'path';
import { promises as fs } from 'fs';

require('dotenv').config({ path: process.env.ENV_FILE || '.env.development' });
require('reflect-metadata');

const { Logger } = require('@nestjs/common');
const { AiService } = require('../src/ai/ai.service');
const { compileReferenceAnalysis } = require('../src/agent/graphics/reference-compiler');

const PROVIDER = (process.env.VISION_PROVIDER || 'gemini').toLowerCase();
const IMAGE_DIR = process.env.IMAGE_DIR || 'E:\\兼职\\aijerseygit\\public\\images\\clothes';
const PER_DESIGN = Number(process.env.PER_DESIGN || 1);
const LIMIT = Number(process.env.LIMIT || 1000);
const CONCURRENCY = Number(process.env.CONCURRENCY || 2);
const DELAY_MS = Number(process.env.DELAY_MS || 0);
const PROMPT_VERSION = 3; // bump when the vision prompt changes
const OUT = path.join('debug-ai-images', 'graphics-gaps', PROVIDER);
const IMAGE_EXT = /\.(png|jpe?g|webp)$/i;

type Row = {
  image: string;
  ok: boolean;
  error?: string;
  elements: Array<{ side: string; type: string; description: string; mapped: boolean }>;
  primitives: string[];
  unresolved: Array<{ side: string; type: string; description: string }>;
  ms: number;
  promptVersion?: number;
  analysis?: unknown;
};

async function listImages(): Promise<string[]> {
  const entries = await fs.readdir(IMAGE_DIR, { withFileTypes: true });
  const images: string[] = [];
  const looseImages = entries.filter((e) => e.isFile() && IMAGE_EXT.test(e.name)).map((e) => path.join(IMAGE_DIR, e.name));
  images.push(...looseImages);
  for (const dir of entries.filter((e) => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const files = (await fs.readdir(path.join(IMAGE_DIR, dir.name)))
      .filter((f) => IMAGE_EXT.test(f))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    images.push(...files.slice(0, PER_DESIGN).map((f) => path.join(IMAGE_DIR, dir.name, f)));
  }
  return images.slice(0, LIMIT);
}

const mimeOf = (buf: Buffer) => (buf[0] === 0xff && buf[1] === 0xd8 ? 'image/jpeg' : buf.subarray(8, 12).toString('ascii') === 'WEBP' ? 'image/webp' : 'image/png');
const cacheName = (image: string) => path.relative(IMAGE_DIR, image).replace(/[\\/:]+/g, '__') + '.json';

async function analyzeOne(ai: any, image: string): Promise<Row> {
  const cacheFile = path.join(OUT, 'cache', cacheName(image));
  try {
    return JSON.parse(await fs.readFile(cacheFile, 'utf8'));
  } catch { /* not cached */ }

  const startedAt = Date.now();
  let row: Row;
  try {
    const buf = await fs.readFile(image);
    let analysis: any;
    for (let attempt = 1; ; attempt += 1) {
      try {
        analysis = await ai.analyzeConceptImagePart({ data: buf.toString('base64'), mimeType: mimeOf(buf) });
        break;
      } catch (error) {
        if (attempt >= 3) throw error;
        await new Promise((r) => setTimeout(r, 3000 * attempt));
      }
    }
    const compiled = compileReferenceAnalysis(analysis);
    const unresolvedKeys = new Set(compiled.unresolved.map((u: any) => `${u.side}|${u.description}`));
    const elements: Row['elements'] = [];
    for (const side of ['front', 'back'] as const) {
      for (const el of analysis?.[side]?.elements || []) {
        const description = String(el?.description || '');
        elements.push({ side, type: String(el?.type || 'unknown'), description, mapped: !unresolvedKeys.has(`${side}|${description}`) });
      }
    }
    row = {
      image: path.relative(IMAGE_DIR, image),
      ok: true,
      elements,
      primitives: compiled.graphics.map((g: any) => g.primitive),
      unresolved: compiled.unresolved.map((u: any) => ({ side: u.side, type: u.type, description: u.description })),
      ms: Date.now() - startedAt,
      promptVersion: PROMPT_VERSION,
      analysis,
    };
  } catch (error) {
    row = { image: path.relative(IMAGE_DIR, image), ok: false, error: error instanceof Error ? error.message : String(error), elements: [], primitives: [], unresolved: [], ms: Date.now() - startedAt };
  }
  if (row.ok) await fs.writeFile(cacheFile, JSON.stringify(row, null, 2), 'utf8');
  return row;
}

/** Group unresolved descriptions into candidate primitives (text-only task, Zhipu chat is fine). */
async function clusterGaps(gaps: Array<{ image: string; type: string; description: string }>) {
  const apiKey = process.env.ZHIPUAI_API_KEY?.trim();
  if (!gaps.length || !apiKey) return null;
  // Text-only grouping: the Zhipu chat model is enough here, no vision needed.
  const baseUrl = (process.env.ZHIPU_BASE_URL || 'https://open.bigmodel.cn/api/paas/v4').replace(/\/$/, '');
  const prompt = [
    'Below are jersey graphic elements that a parametric graphics library could not express. Existing primitives: sash, pinstripes, side-panel, side-stripes, hem-band, chevron, shoulder-yoke, chest-band, color-split, gradient-fade, halftone, geometric-mosaic, slash-strokes, side-symbols, symbol-row.',
    'Group them into candidate NEW primitives (or "use image fallback" for one-off illustrations). For each group return: name (kebab-case), description, count, suggestedParameters (list), recommendation ("add-primitive" | "image-fallback" | "extend-existing:<primitive>"), exampleImages (up to 3).',
    'Return JSON only: {"groups":[{"name":"...","description":"...","count":3,"suggestedParameters":["..."],"recommendation":"add-primitive","exampleImages":["..."]}]}',
    'Elements:',
    JSON.stringify(gaps.map((g) => ({ image: g.image, type: g.type, description: g.description }))),
  ].join('\n');
  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: process.env.ZHIPU_MODEL || 'glm-4-flash', messages: [{ role: 'user', content: prompt }], temperature: 0.2 }),
    signal: AbortSignal.timeout(180_000),
  });
  const body: any = await response.json().catch(() => ({}));
  const text: string = body?.choices?.[0]?.message?.content || '';
  const json = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1);
  try {
    return JSON.parse(json);
  } catch {
    return { raw: text.slice(0, 4000), error: `HTTP ${response.status}` };
  }
}

async function main() {
  await fs.mkdir(path.join(OUT, 'cache'), { recursive: true });
  const ai = Object.create(AiService.prototype);
  Object.assign(ai, { logger: new Logger('AiService') });

  const images = await listImages();
  console.log(`[gaps] provider=${PROVIDER} images=${images.length} dir=${IMAGE_DIR}`);
  const rows: Row[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (next < images.length) {
      const index = next++;
      const row = await analyzeOne(ai, images[index]);
      if (DELAY_MS && !row.promptVersion) { /* cached old row, no call made */ } else if (DELAY_MS) await new Promise((r) => setTimeout(r, DELAY_MS));
      rows[index] = row;
      console.log(`[gaps] ${index + 1}/${images.length} ${row.ok ? 'OK ' : 'ERR'} ${row.image} primitives=${row.primitives.join(',') || '-'} unresolved=${row.unresolved.length}${row.error ? ' ' + row.error.slice(0, 120) : ''}`);
    }
  }));

  const ok = rows.filter((r) => r.ok);
  const typeCount: Record<string, number> = {};
  const primitiveCount: Record<string, number> = {};
  ok.forEach((r) => {
    r.elements.forEach((e) => { typeCount[e.type] = (typeCount[e.type] || 0) + 1; });
    r.primitives.forEach((p) => { primitiveCount[p] = (primitiveCount[p] || 0) + 1; });
  });
  const gaps = ok.flatMap((r) => r.unresolved.map((u) => ({ image: r.image, ...u })));
  const totalElements = ok.reduce((n, r) => n + r.elements.length, 0);
  const fullyCovered = ok.filter((r) => r.unresolved.length === 0).length;
  console.log(`[gaps] clustering ${gaps.length} unresolved elements...`);
  const clusters = await clusterGaps(gaps);

  const report = {
    provider: PROVIDER,
    images: rows.length,
    analysed: ok.length,
    failed: rows.filter((r) => !r.ok).map((r) => ({ image: r.image, error: r.error })),
    coverage: {
      totalElements,
      mappedElements: totalElements - gaps.length,
      elementCoverage: totalElements ? +((totalElements - gaps.length) / totalElements).toFixed(3) : null,
      imagesFullyCovered: fullyCovered,
      imageCoverage: ok.length ? +(fullyCovered / ok.length).toFixed(3) : null,
    },
    elementTypes: typeCount,
    primitivesUsed: primitiveCount,
    gaps,
    clusters,
  };
  await fs.writeFile(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2), 'utf8');

  const pct = (v: number | null) => (v === null ? 'n/a' : `${(v * 100).toFixed(1)}%`);
  const md = [
    `# 图形库覆盖率报告（${PROVIDER}）`,
    '',
    `- 图片：${report.analysed}/${report.images} 成功`,
    `- 元素覆盖率：${pct(report.coverage.elementCoverage)}（${report.coverage.mappedElements}/${report.coverage.totalElements}）`,
    `- 完全可用图形库还原的图片：${pct(report.coverage.imageCoverage)}（${fullyCovered}/${ok.length}）`,
    '',
    '## 识别到的元素类型',
    ...Object.entries(typeCount).sort((a, b) => b[1] - a[1]).map(([t, n]) => `- ${t}: ${n}`),
    '',
    '## 图形库之外的候选图形',
    ...(Array.isArray(clusters?.groups)
      ? clusters.groups.map((g: any) => `- **${g.name}** ×${g.count}（${g.recommendation}）：${g.description}；参数：${(g.suggestedParameters || []).join('、')}；示例：${(g.exampleImages || []).join(', ')}`)
      : ['（未聚类）']),
    '',
    '## 未覆盖元素明细',
    ...gaps.map((g) => `- ${g.image} [${g.side}/${g.type}] ${g.description}`),
  ].join('\n');
  await fs.writeFile(path.join(OUT, 'report.md'), md, 'utf8');
  console.log(`[gaps] DONE coverage=${report.coverage.elementCoverage} report=${path.resolve(OUT, 'report.md')}`);
}

main().catch((error) => {
  console.error('[gaps] FAILED', error);
  process.exit(1);
});
