/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-explicit-any */
/**
 * Structure readout for a set of cached analyses: what the vision model said (prompt only) next to
 * what the pixel measurements change (bar counts, yoke edges, colors). Pair with test/eval-fidelity.ts
 * (scores base = prompt only vs pixel = prompt + measurements).
 *
 *   $env:EVAL_LIST='debug-ai-images/eval-set-1216-first10.txt'; $env:ANALYSIS_DIR='debug-ai-images/vision-36p'
 *   npx ts-node --transpile-only test/compare-measure.ts
 */
import * as path from 'path';
import { promises as fs } from 'fs';
import { refineAnalysisColors } from '../src/agent/graphics/reference-measure';

async function main() {
  const listFile = process.env.EVAL_LIST || 'debug-ai-images/eval-set-1216-first10.txt';
  const analysisDir = process.env.ANALYSIS_DIR || 'debug-ai-images/vision-36p';
  const samples = (await fs.readFile(listFile, 'utf8')).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const rows: string[] = ['| sample | model | elements (front / back) | bands: model -> pixel | yoke: model -> pixel | colors snapped |', '|---|---|---|---|---|---|'];
  for (const sample of samples) {
    const name = path.basename(sample).replace(/\.\w+$/, '').slice(0, 8);
    let analysis: any;
    try { analysis = JSON.parse(await fs.readFile(path.join(analysisDir, name, 'analysis.json'), 'utf8')); } catch { rows.push(`| ${name} | (no analysis) | | | | |`); continue; }
    const { report } = await refineAnalysisColors(await fs.readFile(sample), analysis);
    const types = ['front', 'back'].map((s) => (analysis?.[s]?.elements || []).map((e: any) => e.type).join(',') || '-').join(' / ');
    const bands = ['front', 'back'].flatMap((s) => (analysis?.[s]?.elements || []).map((e: any, i: number) => ({ s, i, e }))
      .filter(({ e }) => e?.type === 'side-panel' && (e?.hints?.bands !== undefined)))
      .map(({ s, i, e }) => {
        const m = report.bands.find((b) => b.path === `${s}.elements[${i}].hints.bands`);
        return `${s[0]}:${e.hints.bands}->${m ? m.to : '='}`;
      }).join(' ') || '-';
    const yokes = ['front', 'back'].flatMap((s) => (analysis?.[s]?.elements || []).map((e: any, i: number) => ({ s, i, e }))
      .filter(({ e }) => e?.type === 'shoulder-yoke'))
      .map(({ s, i, e }) => {
        const h = e.hints || {};
        const said = `${h.edgeShape || 'arc'}${h.bulge ? '/' + h.bulge : ''}`;
        const m = report.yokes.find((y) => y.path === `${s}.elements[${i}].hints`);
        return `${s[0]}:${said}->${m ? `${m.edgeShape}${m.curve ? (m.curve < 0 ? '/up' : '/down') : ''} d${m.depth}` : 'skip'}`;
      }).join(' ') || '-';
    rows.push(`| ${name} | ${analysis.visionModel || ''} | ${types} | ${bands} | ${yokes} | ${report.changes.length} |`);
  }
  const md = rows.join('\n');
  await fs.writeFile(path.join(analysisDir, 'compare-measure.md'), md);
  console.log(md);
}

main().catch((e) => { console.error(e); process.exit(1); });
