/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-explicit-any */
/**
 * Full-set graphics-library gap report for samples/1216, built from the
 * already-cached vision analyses in debug-ai-images/vision-1216/<hash8>/analysis.json.
 * No vision API calls are made; this only re-runs the CURRENT reference-compiler
 * against the same 28 cached analyses to see what today's library covers.
 *
 *   npx ts-node --transpile-only test/collect-graphics-gaps-1216-cached.ts
 *
 * Output: debug-ai-images/graphics-gaps/1216-full/{report.json, report.md}
 */
import * as path from 'path';
import { promises as fs } from 'fs';

const { compileReferenceAnalysis } = require('../src/agent/graphics/reference-compiler');

const SAMPLES_DIR = path.join('samples', '1216');
const VISION_DIR = path.join('debug-ai-images', 'vision-1216');
const OUT = path.join('debug-ai-images', 'graphics-gaps', '1216-full');

type Row = {
  image: string;
  ok: boolean;
  error?: string;
  elements: Array<{ side: string; type: string; description: string; mapped: boolean }>;
  primitives: string[];
  unresolved: Array<{ side: string; type: string; description: string }>;
};

async function main() {
  await fs.mkdir(OUT, { recursive: true });

  const sampleFiles = (await fs.readdir(SAMPLES_DIR)).filter((f) => /\.(jpe?g|png)$/i.test(f));
  const byPrefix = new Map<string, string>();
  for (const f of sampleFiles) byPrefix.set(f.slice(0, 8), f);

  const hashDirs = (await fs.readdir(VISION_DIR, { withFileTypes: true }))
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();

  console.log(`[gaps-1216] samples=${sampleFiles.length} cached-vision-dirs=${hashDirs.length}`);

  const rows: Row[] = [];
  for (const hash of hashDirs) {
    const imageName = byPrefix.get(hash) || hash;
    const analysisPath = path.join(VISION_DIR, hash, 'analysis.json');
    try {
      const analysis = JSON.parse(await fs.readFile(analysisPath, 'utf8'));
      const compiled = compileReferenceAnalysis(analysis);
      const unresolvedKeys = new Set(compiled.unresolved.map((u: any) => `${u.side}|${u.description}`));
      const elements: Row['elements'] = [];
      for (const side of ['front', 'back'] as const) {
        for (const el of analysis?.[side]?.elements || []) {
          const description = String(el?.description || '');
          elements.push({ side, type: String(el?.type || 'unknown'), description, mapped: !unresolvedKeys.has(`${side}|${description}`) });
        }
      }
      const row: Row = {
        image: imageName,
        ok: true,
        elements,
        primitives: compiled.graphics.map((g: any) => g.primitive),
        unresolved: compiled.unresolved.map((u: any) => ({ side: u.side, type: u.type, description: u.description })),
      };
      rows.push(row);
      console.log(`[gaps-1216] ${imageName} primitives=${row.primitives.join(',') || '-'} unresolved=${row.unresolved.length}`);
    } catch (error) {
      rows.push({ image: imageName, ok: false, error: error instanceof Error ? error.message : String(error), elements: [], primitives: [], unresolved: [] });
      console.log(`[gaps-1216] ${imageName} ERROR ${error instanceof Error ? error.message : error}`);
    }
  }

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

  const report = {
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
  };
  await fs.writeFile(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2), 'utf8');

  const pct = (v: number | null) => (v === null ? 'n/a' : `${(v * 100).toFixed(1)}%`);
  const md = [
    '# 图形库覆盖率报告（samples/1216 全量 28 张，基于已缓存视觉解析 + 当前最新编译器）',
    '',
    `- 图片：${report.analysed}/${report.images} 成功`,
    `- 元素覆盖率：${pct(report.coverage.elementCoverage)}（${report.coverage.mappedElements}/${report.coverage.totalElements}）`,
    `- 完全可用图形库还原的图片：${pct(report.coverage.imageCoverage)}（${fullyCovered}/${ok.length}）`,
    '',
    '## 识别到的元素类型',
    ...Object.entries(typeCount).sort((a, b) => b[1] - a[1]).map(([t, n]) => `- ${t}: ${n}`),
    '',
    '## 使用到的图形库原语',
    ...Object.entries(primitiveCount).sort((a, b) => b[1] - a[1]).map(([t, n]) => `- ${t}: ${n}`),
    '',
    '## 未覆盖元素明细',
    ...(gaps.length ? gaps.map((g) => `- ${g.image} [${g.side}/${g.type}] ${g.description}`) : ['（全部覆盖，无缺口）']),
  ].join('\n');
  await fs.writeFile(path.join(OUT, 'report.md'), md, 'utf8');
  console.log(`[gaps-1216] DONE coverage=${report.coverage.elementCoverage} fullyCovered=${fullyCovered}/${ok.length} report=${path.resolve(OUT, 'report.md')}`);
}

main().catch((error) => {
  console.error('[gaps-1216] FAILED', error);
  process.exit(1);
});
