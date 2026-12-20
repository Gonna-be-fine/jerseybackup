/**
 * Pixel route experiment (test tool, not wired into the app).
 *
 * reference photo -> crop by garmentBox -> stretch to the template region ->
 * remove lettering / occluders (filled from their surroundings) -> colour
 * clusters that mostly ignore shading -> cleaned label map. Compares the result
 * with the compiler + graphics-library route, using the same score, inside the
 * silhouette and outside lettering / occluder boxes.
 *
 *   npx ts-node --transpile-only -r tsconfig-paths/register scripts/tmp-trace.ts <analysis-dir> <out-dir> <sample ...>
 */
import { promises as fs, readdirSync } from 'fs';
import * as path from 'path';
import { BoundaryService } from '../src/boundary/boundary.service';
import { SvgBoundaryParser } from '../src/boundary/svg-boundary.parser';
import { PlacementValidator } from '../src/boundary/placement-validator.service';
import { GarmentGraphicsService } from '../src/agent/graphics/garment-graphics.service';
import { compileReferenceAnalysis } from '../src/agent/graphics/reference-compiler';
import { validGarmentBoxes } from '../src/agent/graphics/reference-artwork';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const sharp = require('sharp');

const W = 300;
const BLUR = 3;
const L_WEIGHT = 0.3; // lightness counts less than chroma: shading must not split colours
const K = 9;
const MERGE_DE = 13; // clusters closer than this (weighted Lab) are one colour
const MIN_AREA = 0.0025; // components smaller than this share of the garment are absorbed
const m = (x: any) => `matrix(${x.a} ${x.b} ${x.c} ${x.d} ${x.e} ${x.f})`;

type Lab = [number, number, number];
export function rgb2lab(r: number, g: number, b: number): Lab {
  const f = (v: number) => { v /= 255; return v > 0.04045 ? Math.pow((v + 0.055) / 1.055, 2.4) : v / 12.92; };
  const [R, G, B] = [f(r), f(g), f(b)];
  const X = (R * 0.4124 + G * 0.3576 + B * 0.1805) / 0.95047;
  const Y = R * 0.2126 + G * 0.7152 + B * 0.0722;
  const Z = (R * 0.0193 + G * 0.1192 + B * 0.9505) / 1.08883;
  const g2 = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const [fx, fy, fz] = [g2(X), g2(Y), g2(Z)];
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}
export const dist = (a: Lab, b: Lab) => Math.hypot((a[0] - b[0]) * L_WEIGHT, a[1] - b[1], a[2] - b[2]);

function rng(seed: number) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

export function findPhoto(name: string): string | null {
  for (const dir of readdirSync('samples')) {
    try {
      const hit = readdirSync(path.join('samples', dir)).find((f) => f.startsWith(name));
      if (hit) return path.join('samples', dir, hit);
    } catch { /* not a directory */ }
  }
  return null;
}

/** Fill `hole` pixels from the nearest known pixels (frontier growth). */
export function fillHoles(rgb: Uint8Array, known: Uint8Array, w: number, h: number) {
  const have = Uint8Array.from(known);
  let frontier: number[] = [];
  for (let i = 0; i < w * h; i += 1) if (!have[i]) frontier.push(i);
  for (let guard = 0; guard < 400 && frontier.length; guard += 1) {
    const next: number[] = [];
    const done: Array<[number, number, number, number]> = [];
    for (const i of frontier) {
      const x = i % w; const y = (i / w) | 0;
      let r = 0; let g = 0; let b = 0; let c = 0;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = x + dx; const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const j = ny * w + nx;
        if (have[j]) { r += rgb[j * 3]; g += rgb[j * 3 + 1]; b += rgb[j * 3 + 2]; c += 1; }
      }
      if (c) done.push([i, r / c, g / c, b / c]); else next.push(i);
    }
    for (const [i, r, g, b] of done) { rgb[i * 3] = r; rgb[i * 3 + 1] = g; rgb[i * 3 + 2] = b; have[i] = 1; }
    frontier = next;
  }
}

/** Colour clustering on the masked pixels; returns labels (-1 outside) and palette. */
export function cluster(rgb: Uint8Array, mask: Uint8Array, w: number, h: number) {
  const idx: number[] = [];
  for (let i = 0; i < w * h; i += 1) if (mask[i]) idx.push(i);
  const labs: Lab[] = idx.map((i) => rgb2lab(rgb[i * 3], rgb[i * 3 + 1], rgb[i * 3 + 2]));
  const rand = rng(7);
  // k-means++ start
  const centres: Lab[] = [labs[Math.floor(rand() * labs.length)]];
  while (centres.length < K) {
    const d2 = labs.map((p) => Math.min(...centres.map((c) => dist(p, c) ** 2)));
    const total = d2.reduce((a, c) => a + c, 0);
    let t = rand() * total;
    let pick = 0;
    for (let i = 0; i < d2.length; i += 1) { t -= d2[i]; if (t <= 0) { pick = i; break; } }
    centres.push(labs[pick]);
  }
  const assign = new Int32Array(labs.length);
  for (let it = 0; it < 14; it += 1) {
    const sum = centres.map(() => [0, 0, 0, 0]);
    for (let i = 0; i < labs.length; i += 1) {
      let best = 0; let bd = Infinity;
      for (let c = 0; c < centres.length; c += 1) { const d = dist(labs[i], centres[c]); if (d < bd) { bd = d; best = c; } }
      assign[i] = best;
      sum[best][0] += labs[i][0]; sum[best][1] += labs[i][1]; sum[best][2] += labs[i][2]; sum[best][3] += 1;
    }
    for (let c = 0; c < centres.length; c += 1) if (sum[c][3]) centres[c] = [sum[c][0] / sum[c][3], sum[c][1] / sum[c][3], sum[c][2] / sum[c][3]];
  }
  // merge close centres (union-find)
  const parent = centres.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let a = 0; a < centres.length; a += 1) for (let b = a + 1; b < centres.length; b += 1) if (dist(centres[a], centres[b]) < MERGE_DE) parent[find(b)] = find(a);
  const roots = Array.from(new Set(centres.map((_, i) => find(i))));
  const remap = new Map(roots.map((r, i) => [r, i]));
  const labels = new Int16Array(w * h).fill(-1);
  const acc = roots.map(() => [0, 0, 0, 0]);
  idx.forEach((pi, i) => {
    const l = remap.get(find(assign[i]))!;
    labels[pi] = l;
    acc[l][0] += rgb[pi * 3]; acc[l][1] += rgb[pi * 3 + 1]; acc[l][2] += rgb[pi * 3 + 2]; acc[l][3] += 1;
  });
  const palette = acc.map((a) => [Math.round(a[0] / Math.max(1, a[3])), Math.round(a[1] / Math.max(1, a[3])), Math.round(a[2] / Math.max(1, a[3]))]);
  return { labels, palette };
}

/** Majority filter inside the mask, then absorb tiny components. */
export function clean(labels: Int16Array, mask: Uint8Array, w: number, h: number, n: number) {
  let cur = labels;
  for (let it = 0; it < 3; it += 1) {
    const next = Int16Array.from(cur);
    for (let y = 1; y < h - 1; y += 1) for (let x = 1; x < w - 1; x += 1) {
      const i = y * w + x;
      if (!mask[i]) continue;
      const count = new Array(n).fill(0);
      for (let dy = -2; dy <= 2; dy += 1) for (let dx = -2; dx <= 2; dx += 1) {
        const nx = x + dx; const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const l = cur[ny * w + nx];
        if (l >= 0) count[l] += 1;
      }
      let best = cur[i]; let bc = -1;
      for (let l = 0; l < n; l += 1) if (count[l] > bc) { bc = count[l]; best = l; }
      next[i] = best;
    }
    cur = next;
  }
  const total = mask.reduce((a, c) => a + c, 0);
  const seen = new Uint8Array(w * h);
  for (let s = 0; s < w * h; s += 1) {
    if (seen[s] || cur[s] < 0) continue;
    const label = cur[s];
    const comp: number[] = [s];
    seen[s] = 1;
    const border = new Array(n).fill(0);
    for (let q = 0; q < comp.length; q += 1) {
      const i = comp[q]; const x = i % w; const y = (i / w) | 0;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = x + dx; const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const j = ny * w + nx;
        if (cur[j] === label && !seen[j]) { seen[j] = 1; comp.push(j); } else if (cur[j] >= 0 && cur[j] !== label) border[cur[j]] += 1;
      }
    }
    if (comp.length < MIN_AREA * total) {
      let best = -1; let bc = 0;
      for (let l = 0; l < n; l += 1) if (border[l] > bc) { bc = border[l]; best = l; }
      if (best >= 0) for (const i of comp) cur[i] = best;
    }
  }
  return cur;
}

async function main() {
  const [analysisDir, outDir, ...samples] = process.argv.slice(2);
  const boundary = new BoundaryService(new SvgBoundaryParser(), new PlacementValidator());
  const graphics = new GarmentGraphicsService(boundary);
  const ctx = await boundary.getBoundary('basketball');
  await fs.mkdir(outDir, { recursive: true });
  const summary: any[] = [];

  for (const sample of samples) {
    const name = path.basename(sample, path.extname(sample)).slice(0, 8);
    const photoPath = findPhoto(name);
    if (!photoPath) continue;
    const analysis = JSON.parse(await fs.readFile(path.join(analysisDir, name, 'analysis.json'), 'utf8'));
    const meta = await sharp(photoPath).metadata();
    const boxes: any = validGarmentBoxes(analysis, meta.width / meta.height);
    const compiled = compileReferenceAnalysis(analysis);
    const overlays: any[] = [];
    for (const spec of compiled.graphics) { try { overlays.push(...(await graphics.render('basketball', spec)).overlays); } catch { /* ignore */ } }
    await fs.mkdir(path.join(outDir, name), { recursive: true });
    const entry: any = { name, sides: {} };

    for (const [side, regionId] of [['front', 'FRONT_BODY'], ['back', 'BACK_BODY']] as const) {
      const box = boxes[side];
      if (!box) continue;
      const region = ctx.garmentRegions.find((g: any) => g.id === regionId)!;
      const b = region.geometryBounds!;
      const H = Math.round((W * b.height) / b.width);
      const vb = `${b.x} ${b.y} ${b.width} ${b.height}`;

      // reference crop
      const left = Math.max(0, Math.round(box.x * meta.width));
      const top = Math.max(0, Math.round(box.y * meta.height));
      const crop = { left, top, width: Math.max(1, Math.min(meta.width - left, Math.round(box.width * meta.width))), height: Math.max(1, Math.min(meta.height - top, Math.round(box.height * meta.height))) };
      const refSharp = sharp(photoPath).extract(crop).resize(W, H, { fit: 'fill' }).removeAlpha();
      const refRgb = new Uint8Array(await refSharp.clone().median(3).raw().toBuffer());
      const refPlain = await refSharp.clone().raw().toBuffer();

      // silhouette (eroded) and holes
      const maskSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb}" width="${W}" height="${H}"><rect x="${b.x}" y="${b.y}" width="${b.width}" height="${b.height}" fill="#000"/><path d="${region.geometry}" transform="${m(region.matrix)}" fill="#fff"/></svg>`;
      const maskRaw = await sharp(Buffer.from(maskSvg)).removeAlpha().greyscale().blur(3).raw().toBuffer();
      const mask = new Uint8Array(W * H);
      for (let i = 0; i < mask.length; i += 1) mask[i] = maskRaw[i] > 250 ? 1 : 0;
      // `full` keeps the silhouette edge (side seams carry details); `mask` (eroded) is only used to learn colours.
      const full = new Uint8Array(W * H);
      for (let i = 0; i < full.length; i += 1) full[i] = maskRaw[i] > 110 ? 1 : 0;
      const known = Uint8Array.from(full);
      const view = analysis[side] || {};
      const holeBoxes: number[][] = [
        ...(Array.isArray(view.textBoxes) ? view.textBoxes : []),
        ...(Array.isArray(view.occluders) ? view.occluders : []),
        ...(Array.isArray(view.lettering) ? view.lettering.map((l: any) => l?.box) : []),
      ].filter((hb: any) => Array.isArray(hb) && hb.length === 4);
      const holeMask = new Uint8Array(W * H);
      for (const [x0, y0, x1, y1] of holeBoxes) {
        const rx0 = Math.floor(((x0 - box.x) / box.width) * W) - 3; const rx1 = Math.ceil(((x1 - box.x) / box.width) * W) + 3;
        const ry0 = Math.floor(((y0 - box.y) / box.height) * H) - 3; const ry1 = Math.ceil(((y1 - box.y) / box.height) * H) + 3;
        for (let y = Math.max(0, ry0); y < Math.min(H, ry1); y += 1) for (let x = Math.max(0, rx0); x < Math.min(W, rx1); x += 1) { known[y * W + x] = 0; holeMask[y * W + x] = 1; }
      }
      // pixels outside the silhouette must not leak in as colour: fill them from inside
      const inside = Uint8Array.from(known);
      fillHoles(refRgb, inside, W, H);

      const { labels: coreLabels, palette } = cluster(refRgb, mask, W, H);
      void coreLabels;
      // every silhouette pixel (edge included) takes the nearest learned colour
      const palLab = palette.map((p) => rgb2lab(p[0], p[1], p[2]));
      const labels = new Int16Array(W * H).fill(-1);
      for (let i = 0; i < W * H; i += 1) {
        if (!full[i]) continue;
        const lab = rgb2lab(refRgb[i * 3], refRgb[i * 3 + 1], refRgb[i * 3 + 2]);
        let best = 0; let bd = Infinity;
        for (let c = 0; c < palLab.length; c += 1) { const d = dist(lab, palLab[c]); if (d < bd) { bd = d; best = c; } }
        labels[i] = best;
      }
      const cleaned = clean(labels, full, W, H, palette.length);

      // trace image: palette colours inside the silhouette, white outside
      const trace = Buffer.alloc(W * H * 3, 255);
      for (let i = 0; i < W * H; i += 1) if (cleaned[i] >= 0) { const p = palette[cleaned[i]]; trace[i * 3] = p[0]; trace[i * 3 + 1] = p[1]; trace[i * 3 + 2] = p[2]; }

      // baseline (compiler + graphics library)
      const body = [`<path d="${region.geometry}" transform="${m(region.matrix)}" fill="${compiled.colors[regionId] || '#cccccc'}"/>`];
      for (const o of overlays.filter((x) => x.regionId === regionId).sort((a, c) => (a.zIndex || 0) - (c.zIndex || 0))) {
        const px = b.x + o.position.x * b.width; const py = b.y + o.position.y * b.height;
        if (o.type === 'shape') body.push(`<polygon points="${o.points.map((p: any) => `${(px + p.x * b.width * o.position.width).toFixed(1)},${(py + p.y * b.height * o.position.height).toFixed(1)}`).join(' ')}" fill="${o.fill}" opacity="${o.opacity ?? 1}"/>`);
        else if (o.type === 'svg') body.push(`<image href="${o.asset.url}" x="${px}" y="${py}" width="${b.width * o.position.width}" height="${b.height * o.position.height}" preserveAspectRatio="none" opacity="${o.opacity ?? 1}"/>`);
      }
      const baseSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb}" width="${W}" height="${H}"><rect x="${b.x}" y="${b.y}" width="${b.width}" height="${b.height}" fill="#fff"/><clipPath id="c"><path d="${region.geometry}" transform="${m(region.matrix)}"/></clipPath><g clip-path="url(#c)">${body.join('')}</g></svg>`;
      const basePng = await sharp(Buffer.from(baseSvg)).removeAlpha().png().toBuffer();
      const baseRaw = await sharp(Buffer.from(baseSvg)).removeAlpha().blur(BLUR).raw().toBuffer();

      // score both against the plain (blurred) reference, outside lettering / occluders
      const refBlur = await sharp(refPlain, { raw: { width: W, height: H, channels: 3 } }).blur(BLUR).raw().toBuffer();
      const traceBlur = await sharp(trace, { raw: { width: W, height: H, channels: 3 } }).blur(BLUR).raw().toBuffer();
      const score = (ours: Buffer) => {
        let s = 0; let n = 0;
        for (let i = 0; i < W * H; i += 1) {
          if (!full[i] || holeMask[i]) continue;
          s += Math.hypot(refBlur[i * 3] - ours[i * 3], refBlur[i * 3 + 1] - ours[i * 3 + 1], refBlur[i * 3 + 2] - ours[i * 3 + 2]) / 441.67; n += 1;
        }
        return Math.round((1 - s / Math.max(1, n)) * 1000) / 10;
      };
      const refPng = await sharp(refPlain, { raw: { width: W, height: H, channels: 3 } }).png().toBuffer();
      const tracePng = await sharp(trace, { raw: { width: W, height: H, channels: 3 } }).png().toBuffer();
      const sheet = await sharp({ create: { width: W * 3 + 20, height: H, channels: 3, background: '#ffffff' } })
        .composite([{ input: refPng, left: 0, top: 0 }, { input: basePng, left: W + 10, top: 0 }, { input: tracePng, left: W * 2 + 20, top: 0 }])
        .png().toBuffer();
      await fs.writeFile(path.join(outDir, name, `${side}.png`), sheet);
      entry.sides[side] = { mode: analysis?.routing?.[side]?.mode, baseline: score(baseRaw), trace: score(traceBlur), colours: palette.length, holes: holeBoxes.length, edgePx: full.reduce((a, c) => a + c, 0) - mask.reduce((a, c) => a + c, 0), lw: L_WEIGHT };
    }
    summary.push(entry);
    console.log(JSON.stringify(entry));
  }
  await fs.writeFile(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 1));
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
