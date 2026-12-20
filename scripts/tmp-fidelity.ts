/**
 * Fidelity measurement (test tool, not part of the app flow).
 *
 * For each sample: crop the reference photo by the vision garmentBox, stretch it
 * to the template region (FRONT_BODY / BACK_BODY), render what our compiler +
 * graphics library produce for that region, and compare inside the region
 * silhouette. Writes <out>/<name>/<side>.png = [reference | ours | difference]
 * and <out>/summary.json with a 0-100 similarity score.
 *
 * Needs debug-ai-images/vision-1216/<name>/analysis.json (tmp-vision-compile.ts).
 *
 *   npx ts-node --transpile-only -r tsconfig-paths/register scripts/tmp-fidelity.ts <analysis-dir> <out-dir> [sample ...]
 *   (no samples = every folder in <analysis-dir>; the photo is found in samples/*)
 */
import { promises as fs, existsSync, readdirSync } from 'fs';
import * as path from 'path';
import { BoundaryService } from '../src/boundary/boundary.service';
import { SvgBoundaryParser } from '../src/boundary/svg-boundary.parser';
import { PlacementValidator } from '../src/boundary/placement-validator.service';
import { GarmentGraphicsService } from '../src/agent/graphics/garment-graphics.service';
import { compileReferenceAnalysis } from '../src/agent/graphics/reference-compiler';
import { validGarmentBoxes } from '../src/agent/graphics/reference-artwork';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const sharp = require('sharp');

const W = 360; // working width of the region
const BLUR = 5; // compare softened images: position matters, 1px edges do not
const m = (x: any) => `matrix(${x.a} ${x.b} ${x.c} ${x.d} ${x.e} ${x.f})`;

function findPhoto(name: string): string | null {
  for (const dir of readdirSync('samples')) {
    const d = path.join('samples', dir);
    try {
      const hit = readdirSync(d).find((f) => f.startsWith(name));
      if (hit) return path.join(d, hit);
    } catch { /* not a directory */ }
  }
  return null;
}

async function main() {
  const [analysisDir, outDir, ...samples] = process.argv.slice(2);
  const boundary = new BoundaryService(new SvgBoundaryParser(), new PlacementValidator());
  const graphics = new GarmentGraphicsService(boundary);
  const ctx = await boundary.getBoundary('basketball');
  const names = samples.length ? samples.map((s) => path.basename(s, path.extname(s)).slice(0, 8)) : readdirSync(analysisDir).filter((d) => existsSync(path.join(analysisDir, d, 'analysis.json')));
  await fs.mkdir(outDir, { recursive: true });
  const summary: any[] = [];

  for (const name of names) {
    const photoPath = findPhoto(name);
    if (!photoPath) { console.log(`${name}: no photo`); continue; }
    const analysis = JSON.parse(await fs.readFile(path.join(analysisDir, name, 'analysis.json'), 'utf8'));
    const meta = await sharp(photoPath).metadata();
    const boxes = validGarmentBoxes(analysis, meta.width / meta.height);
    const compiled = compileReferenceAnalysis(analysis);
    const specs: any[] = [];
    const overlays: any[] = [];
    for (const spec of compiled.graphics) {
      try { overlays.push(...(await graphics.render('basketball', spec)).overlays); specs.push(spec); } catch { /* reported by tmp-vision-compile */ }
    }
    const entry: any = { name, sides: {} };
    await fs.mkdir(path.join(outDir, name), { recursive: true });

    for (const [side, regionId] of [['front', 'FRONT_BODY'], ['back', 'BACK_BODY']] as const) {
      const box = (boxes as any)[side];
      const mode = analysis?.routing?.[side]?.mode;
      if (!box) { entry.sides[side] = { skipped: 'no usable garmentBox' }; continue; }
      const r = ctx.garmentRegions.find((g: any) => g.id === regionId)!;
      const b = r.geometryBounds!;
      const H = Math.round((W * b.height) / b.width);

      // Ours: base color + overlays, clipped to the silhouette, on white.
      const body = [`<path d="${r.geometry}" transform="${m(r.matrix)}" fill="${compiled.colors[regionId] || '#cccccc'}"/>`];
      for (const o of overlays.filter((x) => x.regionId === regionId).sort((a, c) => (a.zIndex || 0) - (c.zIndex || 0))) {
        const px = b.x + o.position.x * b.width;
        const py = b.y + o.position.y * b.height;
        if (o.type === 'shape') body.push(`<polygon points="${o.points.map((p: any) => `${(px + p.x * b.width * o.position.width).toFixed(1)},${(py + p.y * b.height * o.position.height).toFixed(1)}`).join(' ')}" fill="${o.fill}" opacity="${o.opacity ?? 1}"/>`);
        else if (o.type === 'svg') body.push(`<image href="${o.asset.url}" x="${px}" y="${py}" width="${b.width * o.position.width}" height="${b.height * o.position.height}" preserveAspectRatio="none" opacity="${o.opacity ?? 1}"/>`);
      }
      const wrap = (inner: string, bg: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${b.x} ${b.y} ${b.width} ${b.height}" width="${W}" height="${H}"><rect x="${b.x}" y="${b.y}" width="${b.width}" height="${b.height}" fill="${bg}"/>${inner}</svg>`;
      const oursSvg = wrap(`<clipPath id="c"><path d="${r.geometry}" transform="${m(r.matrix)}"/></clipPath><g clip-path="url(#c)">${body.join('')}</g>`, '#ffffff');
      const maskSvg = wrap(`<path d="${r.geometry}" transform="${m(r.matrix)}" fill="#ffffff"/>`, '#000000');

      const ours = sharp(Buffer.from(oursSvg)).removeAlpha();
      const oursRaw = await ours.clone().blur(BLUR).raw().toBuffer();
      const oursPng = await ours.clone().png().toBuffer();
      const maskRaw = await sharp(Buffer.from(maskSvg)).removeAlpha().greyscale().raw().toBuffer();

      // Reference: crop by the vision box, stretched to the region.
      const left = Math.max(0, Math.round(box.x * meta.width));
      const top = Math.max(0, Math.round(box.y * meta.height));
      const width = Math.max(1, Math.min(meta.width - left, Math.round(box.width * meta.width)));
      const height = Math.max(1, Math.min(meta.height - top, Math.round(box.height * meta.height)));
      const ref = sharp(photoPath).extract({ left, top, width, height }).resize(W, H, { fit: 'fill' }).removeAlpha();
      const refRaw = await ref.clone().blur(BLUR).raw().toBuffer();
      const refPng = await ref.clone().png().toBuffer();

      // Score + difference heat map inside the silhouette.
      let sum = 0;
      let n = 0;
      const diff = Buffer.alloc(W * H * 3, 255);
      for (let i = 0; i < W * H; i += 1) {
        if (maskRaw[i] < 128) { diff[i * 3] = diff[i * 3 + 1] = diff[i * 3 + 2] = 235; continue; }
        const d = Math.hypot(refRaw[i * 3] - oursRaw[i * 3], refRaw[i * 3 + 1] - oursRaw[i * 3 + 1], refRaw[i * 3 + 2] - oursRaw[i * 3 + 2]) / 441.67;
        sum += d;
        n += 1;
        const v = Math.min(1, d * 2.2);
        diff[i * 3] = 255;
        diff[i * 3 + 1] = Math.round(255 * (1 - v));
        diff[i * 3 + 2] = Math.round(255 * (1 - v));
      }
      const score = Math.round((1 - sum / Math.max(1, n)) * 1000) / 10;
      const diffPng = await sharp(diff, { raw: { width: W, height: H, channels: 3 } }).png().toBuffer();
      const sheet = await sharp({ create: { width: W * 3 + 20, height: H, channels: 3, background: '#ffffff' } })
        .composite([{ input: refPng, left: 0, top: 0 }, { input: oursPng, left: W + 10, top: 0 }, { input: diffPng, left: W * 2 + 20, top: 0 }])
        .png().toBuffer();
      await fs.writeFile(path.join(outDir, name, `${side}.png`), sheet);
      entry.sides[side] = { score, mode, box: [box.x, box.y, box.width, box.height].map((v: number) => Math.round(v * 1000) / 1000), graphics: specs.filter((s) => s.regionId === regionId || s.counterpart !== 'none').map((s) => s.primitive).join(',') };
    }
    summary.push(entry);
    console.log(JSON.stringify(entry));
  }
  await fs.writeFile(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 1));
  const scores = summary.flatMap((e) => Object.values(e.sides).map((s: any) => s.score).filter((v: any) => typeof v === 'number'));
  console.log(`scored ${scores.length} sides, mean ${Math.round((scores.reduce((a: number, c: number) => a + c, 0) / Math.max(1, scores.length)) * 10) / 10}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
