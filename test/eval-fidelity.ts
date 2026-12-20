/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-explicit-any */
/**
 * Offline fidelity eval for the reference pipeline: cached vision analysis ->
 * (optional pixel color refinement) -> compiler -> graphics library -> compare
 * with the photo. No model calls, no DB, no points.
 *
 *   $env:EVAL_LIST='debug-ai-images/eval-set-1216-first10.txt'   # one sample path per line
 *   $env:ANALYSIS_DIR='debug-ai-images/vision-1216'               # <name>/analysis.json (name = first 8 chars)
 *   $env:OUT='debug-ai-images/eval-fidelity'
 *   npx ts-node --transpile-only test/eval-fidelity.ts
 *
 * For every side it renders two variants, `base` (analysis as the vision model
 * returned it) and `pixel` (colors snapped to measured clusters), and writes
 * <OUT>/<name>/<side>-<variant>.png = [reference | ours | difference] plus
 * <OUT>/summary.json and summary.md.
 *
 * score   = 100 * (1 - mean RGB distance), blurred, inside the template silhouette (higher is better)
 * deltaE  = mean CIE76 distance in Lab over the same pixels (lower is better)
 */
import * as path from 'path';
import { promises as fs } from 'fs';
import sharp = require('sharp');
import { BoundaryService } from '../src/boundary/boundary.service';
import { SvgBoundaryParser } from '../src/boundary/svg-boundary.parser';
import { PlacementValidator } from '../src/boundary/placement-validator.service';
import { GarmentGraphicsService } from '../src/agent/graphics/garment-graphics.service';
import { compileReferenceAnalysis } from '../src/agent/graphics/reference-compiler';
import { validGarmentBoxes } from '../src/agent/graphics/reference-artwork';
import { refineAnalysisColors, renderSilhouetteMask, rgbToLab, deltaE } from '../src/agent/graphics/reference-measure';

const W = 360;
const BLUR = 5;
const VARIANTS = ['base', 'pixel'] as const;
type Variant = (typeof VARIANTS)[number];
const matrixOf = (x: any) => `matrix(${x.a} ${x.b} ${x.c} ${x.d} ${x.e} ${x.f})`;

async function main() {
  const listFile = process.env.EVAL_LIST || 'debug-ai-images/eval-set-1216-first10.txt';
  const analysisDir = process.env.ANALYSIS_DIR || 'debug-ai-images/vision-1216';
  const outDir = process.env.OUT || 'debug-ai-images/eval-fidelity';
  const samples = (await fs.readFile(listFile, 'utf8')).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);

  const boundary = new BoundaryService(new SvgBoundaryParser(), new PlacementValidator());
  const graphics = new GarmentGraphicsService(boundary);
  const ctx = await boundary.getBoundary('basketball');
  const regionOf = (id: string) => ctx.garmentRegions.find((g: any) => g.id === id) as any;
  const masks = {
    front: await renderSilhouetteMask(regionOf('FRONT_BODY'), W),
    back: await renderSilhouetteMask(regionOf('BACK_BODY'), W),
  };
  await fs.mkdir(outDir, { recursive: true });

  const rows: any[] = [];
  for (const sample of samples) {
    const name = path.basename(sample).replace(/\.\w+$/, '').slice(0, 8);
    let analysis: any;
    try {
      analysis = JSON.parse(await fs.readFile(path.join(analysisDir, name, 'analysis.json'), 'utf8'));
    } catch {
      console.log(`${name}: no cached analysis`);
      continue;
    }
    const photo = await fs.readFile(sample);
    const meta = await sharp(photo).metadata();
    const boxes = validGarmentBoxes(analysis, (meta.width || 1) / (meta.height || 1));
    await fs.mkdir(path.join(outDir, name), { recursive: true });

    const refined = await refineAnalysisColors(photo, analysis, { masks });
    const variants: Record<Variant, any> = { base: analysis, pixel: refined.analysis };
    const row: any = { name, sides: {}, colorChanges: refined.report.changes, unmatched: refined.report.unmatched, measured: refined.report.sides };

    for (const variant of VARIANTS) {
      const compiled = compileReferenceAnalysis(variants[variant]);
      const overlays: any[] = [];
      for (const spec of compiled.graphics) {
        try { overlays.push(...(await graphics.render('basketball', spec)).overlays); } catch { /* unrenderable spec: same in both variants */ }
      }
      for (const [side, regionId] of [['front', 'FRONT_BODY'], ['back', 'BACK_BODY']] as const) {
        const box = (boxes as any)[side];
        if (!box) { row.sides[side] = { skipped: 'no usable garmentBox' }; continue; }
        const r = regionOf(regionId);
        const b = r.geometryBounds;
        const H = Math.round((W * b.height) / b.width);
        const body = [`<path d="${r.geometry}" transform="${matrixOf(r.matrix)}" fill="${compiled.colors[regionId] || '#cccccc'}"/>`];
        for (const o of overlays.filter((x) => x.regionId === regionId).sort((a, c) => (a.zIndex || 0) - (c.zIndex || 0))) {
          const px = b.x + o.position.x * b.width;
          const py = b.y + o.position.y * b.height;
          if (o.type === 'shape') body.push(`<polygon points="${o.points.map((p: any) => `${(px + p.x * b.width * o.position.width).toFixed(1)},${(py + p.y * b.height * o.position.height).toFixed(1)}`).join(' ')}" fill="${o.fill}" opacity="${o.opacity ?? 1}"/>`);
          else if (o.type === 'svg') body.push(`<image href="${o.asset.url}" x="${px}" y="${py}" width="${b.width * o.position.width}" height="${b.height * o.position.height}" preserveAspectRatio="none" opacity="${o.opacity ?? 1}"/>`);
        }
        const oursSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${b.x} ${b.y} ${b.width} ${b.height}" width="${W}" height="${H}"><rect x="${b.x}" y="${b.y}" width="${b.width}" height="${b.height}" fill="#fff"/><clipPath id="c"><path d="${r.geometry}" transform="${matrixOf(r.matrix)}"/></clipPath><g clip-path="url(#c)">${body.join('')}</g></svg>`;
        const ours = sharp(Buffer.from(oursSvg)).removeAlpha();
        const oursRaw = await ours.clone().blur(BLUR).raw().toBuffer();
        const oursPng = await ours.clone().png().toBuffer();
        const mask = masks[side].data;

        const left = Math.max(0, Math.round(box.x * (meta.width || 1)));
        const top = Math.max(0, Math.round(box.y * (meta.height || 1)));
        const width = Math.max(1, Math.min((meta.width || 1) - left, Math.round(box.width * (meta.width || 1))));
        const height = Math.max(1, Math.min((meta.height || 1) - top, Math.round(box.height * (meta.height || 1))));
        const ref = sharp(photo).extract({ left, top, width, height }).resize(W, H, { fit: 'fill' }).removeAlpha();
        const refRaw = await ref.clone().blur(BLUR).raw().toBuffer();
        const refPng = await ref.clone().png().toBuffer();

        let sum = 0; let sumE = 0; let n = 0;
        const diff = Buffer.alloc(W * H * 3, 255);
        for (let i = 0; i < W * H; i += 1) {
          if (mask[i] < 128) { diff[i * 3] = diff[i * 3 + 1] = diff[i * 3 + 2] = 235; continue; }
          const d = Math.hypot(refRaw[i * 3] - oursRaw[i * 3], refRaw[i * 3 + 1] - oursRaw[i * 3 + 1], refRaw[i * 3 + 2] - oursRaw[i * 3 + 2]) / 441.67;
          sum += d;
          sumE += deltaE(rgbToLab(refRaw[i * 3], refRaw[i * 3 + 1], refRaw[i * 3 + 2]), rgbToLab(oursRaw[i * 3], oursRaw[i * 3 + 1], oursRaw[i * 3 + 2]));
          n += 1;
          const v = Math.min(1, d * 2.2);
          diff[i * 3] = 255; diff[i * 3 + 1] = Math.round(255 * (1 - v)); diff[i * 3 + 2] = Math.round(255 * (1 - v));
        }
        const diffPng = await sharp(diff, { raw: { width: W, height: H, channels: 3 } }).png().toBuffer();
        const sheet = await sharp({ create: { width: W * 3 + 20, height: H, channels: 3, background: '#ffffff' } })
          .composite([{ input: refPng, left: 0, top: 0 }, { input: oursPng, left: W + 10, top: 0 }, { input: diffPng, left: W * 2 + 20, top: 0 }])
          .png().toBuffer();
        await fs.writeFile(path.join(outDir, name, `${side}-${variant}.png`), sheet);
        row.sides[side] = row.sides[side] || {};
        row.sides[side][variant] = {
          score: Math.round((1 - sum / Math.max(1, n)) * 1000) / 10,
          deltaE: Math.round((sumE / Math.max(1, n)) * 10) / 10,
          body: compiled.colors[regionId],
        };
        row.sides[side].mode = variants[variant]?.routing?.[side]?.mode;
      }
    }
    rows.push(row);
    console.log(`${name} ` + (['front', 'back'] as const).map((s) => {
      const v = row.sides[s];
      return v?.base ? `${s} ${v.base.score}->${v.pixel.score} (dE ${v.base.deltaE}->${v.pixel.deltaE})` : `${s} skipped`;
    }).join(' | ') + ` | ${row.colorChanges.length} colors snapped`);
  }

  const sides = rows.flatMap((r) => Object.entries<any>(r.sides).filter(([, v]) => v.base).map(([side, v]) => ({ name: r.name, side, ...v })));
  const mean = (xs: number[]) => Math.round((xs.reduce((a, c) => a + c, 0) / Math.max(1, xs.length)) * 10) / 10;
  const total = {
    sides: sides.length,
    scoreBase: mean(sides.map((s) => s.base.score)),
    scorePixel: mean(sides.map((s) => s.pixel.score)),
    deltaEBase: mean(sides.map((s) => s.base.deltaE)),
    deltaEPixel: mean(sides.map((s) => s.pixel.deltaE)),
    improved: sides.filter((s) => s.pixel.score > s.base.score + 0.05).length,
    worse: sides.filter((s) => s.pixel.score < s.base.score - 0.05).length,
  };
  await fs.writeFile(path.join(outDir, 'summary.json'), JSON.stringify({ total, rows }, null, 1));
  const md = [
    '# Fidelity eval',
    '',
    `sides: ${total.sides} | score ${total.scoreBase} -> ${total.scorePixel} | deltaE ${total.deltaEBase} -> ${total.deltaEPixel} | improved ${total.improved}, worse ${total.worse}`,
    '',
    '| sample | side | mode | score base | score pixel | dE base | dE pixel | body base | body pixel |',
    '|---|---|---|---|---|---|---|---|---|',
    ...sides.map((s) => `| ${s.name} | ${s.side} | ${s.mode || ''} | ${s.base.score} | ${s.pixel.score} | ${s.base.deltaE} | ${s.pixel.deltaE} | ${s.base.body || ''} | ${s.pixel.body || ''} |`),
  ].join('\n');
  await fs.writeFile(path.join(outDir, 'summary.md'), md);
  console.log(`\nTOTAL ${JSON.stringify(total)}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
