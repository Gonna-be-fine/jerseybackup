/**
 * Position calibration experiment (test tool, not wired into the app).
 *
 * Takes the compiler's specs for a sample and, WITHOUT adding / removing /
 * changing the kind of any graphic, searches the numeric parameters that carry
 * position and size (yoke depth, split line, panel width, band height, dot
 * extent...) for the values whose render is closest to the reference photo.
 * Lettering / logo / occluder boxes are ignored in the comparison. Only
 * vector-mode sides count. A change is kept only when it improves the score.
 *
 *   npx ts-node --transpile-only -r tsconfig-paths/register scripts/tmp-calibrate.ts <analysis-dir> <out-dir> <sample ...>
 */
import { promises as fs, readdirSync } from 'fs';
import * as path from 'path';
import { BoundaryService } from '../src/boundary/boundary.service';
import { SvgBoundaryParser } from '../src/boundary/svg-boundary.parser';
import { PlacementValidator } from '../src/boundary/placement-validator.service';
import { GarmentGraphicsService } from '../src/agent/graphics/garment-graphics.service';
import { GraphicSpecSchema } from '../src/agent/graphics/garment-graphics';
import { compileReferenceAnalysis } from '../src/agent/graphics/reference-compiler';
import { validGarmentBoxes } from '../src/agent/graphics/reference-artwork';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const sharp = require('sharp');

const W = 160;
const SHEET_W = 300;
const BLUR = 3.5;
const MIN_GAIN = 0.4; // score points a spec's change must gain to be kept
const m = (x: any) => `matrix(${x.a} ${x.b} ${x.c} ${x.d} ${x.e} ${x.f})`;

interface Tunable { key: string | ((s: any) => string); min: number; max: number; int?: boolean }
const TUNABLE: Record<string, Tunable[]> = {
  'shoulder-yoke': [{ key: 'depth', min: 0.06, max: 0.6 }],
  'color-split': [{ key: (s) => (s.solidEdge === 'left' || s.solidEdge === 'right' ? 'x' : 'y'), min: 0.12, max: 0.88 }],
  'side-panel': [{ key: 'width', min: 0.03, max: 0.22 }],
  halftone: [{ key: 'extent', min: 0.1, max: 1 }, { key: 'columns', min: 6, max: 24, int: true }],
  'chest-band': [{ key: 'y', min: 0.15, max: 0.6 }, { key: 'height', min: 0.02, max: 0.14 }],
  'symbol-row': [{ key: 'y', min: 0.1, max: 0.92 }, { key: 'width', min: 0.03, max: 0.32 }],
  'side-symbols': [{ key: 'y', min: 0.2, max: 0.9 }, { key: 'width', min: 0.04, max: 0.3 }],
  'gradient-fade': [{ key: 'extent', min: 0.15, max: 1 }],
  'stripe-fade': [{ key: 'extent', min: 0.2, max: 1 }],
  'wave-lines': [{ key: 'extent', min: 0.2, max: 1 }],
  'hem-band': [{ key: 'height', min: 0.02, max: 0.2 }],
  sash: [{ key: 'width', min: 0.06, max: 0.3 }],
};

function findPhoto(name: string): string | null {
  for (const dir of readdirSync('samples')) {
    try {
      const hit = readdirSync(path.join('samples', dir)).find((f) => f.startsWith(name));
      if (hit) return path.join('samples', dir, hit);
    } catch { /* not a directory */ }
  }
  return null;
}

interface Side {
  side: 'front' | 'back';
  regionId: string;
  region: any;
  W: number;
  H: number;
  ref: Buffer;
  mask: Uint8Array;
  vector: boolean;
  refPng: Buffer;
}

async function main() {
  const [analysisDir, outDir, ...samples] = process.argv.slice(2);
  const boundary = new BoundaryService(new SvgBoundaryParser(), new PlacementValidator());
  const graphics = new GarmentGraphicsService(boundary);
  const ctx = await boundary.getBoundary('basketball');
  await fs.mkdir(outDir, { recursive: true });
  const cache = new Map<string, any[]>();
  const render = async (spec: any): Promise<any[]> => {
    const key = JSON.stringify(spec);
    if (!cache.has(key)) {
      try { cache.set(key, (await graphics.render('basketball', GraphicSpecSchema.parse(spec))).overlays); } catch { cache.set(key, []); }
    }
    return cache.get(key)!;
  };
  const summary: any[] = [];

  for (const sample of samples) {
    const name = path.basename(sample, path.extname(sample)).slice(0, 8);
    const photoPath = findPhoto(name);
    if (!photoPath) continue;
    const analysis = JSON.parse(await fs.readFile(path.join(analysisDir, name, 'analysis.json'), 'utf8'));
    const meta = await sharp(photoPath).metadata();
    const boxes: any = validGarmentBoxes(analysis, meta.width / meta.height);
    const compiled = compileReferenceAnalysis(analysis);

    // Per-side reference (blurred) and silhouette mask without lettering / occluders.
    const sides: Side[] = [];
    for (const [side, regionId] of [['front', 'FRONT_BODY'], ['back', 'BACK_BODY']] as const) {
      const box = boxes[side];
      if (!box) continue;
      const region = ctx.garmentRegions.find((g: any) => g.id === regionId)!;
      const b = region.geometryBounds!;
      const H = Math.round((W * b.height) / b.width);
      const left = Math.max(0, Math.round(box.x * meta.width));
      const top = Math.max(0, Math.round(box.y * meta.height));
      const ref = sharp(photoPath)
        .extract({ left, top, width: Math.max(1, Math.min(meta.width - left, Math.round(box.width * meta.width))), height: Math.max(1, Math.min(meta.height - top, Math.round(box.height * meta.height))) })
        .resize(W, H, { fit: 'fill' }).removeAlpha();
      const refRaw = await ref.clone().blur(BLUR).raw().toBuffer();
      const refPng = await sharp(photoPath)
        .extract({ left, top, width: Math.max(1, Math.min(meta.width - left, Math.round(box.width * meta.width))), height: Math.max(1, Math.min(meta.height - top, Math.round(box.height * meta.height))) })
        .resize(SHEET_W, Math.round((SHEET_W * b.height) / b.width), { fit: 'fill' }).removeAlpha().png().toBuffer();
      const maskSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${b.x} ${b.y} ${b.width} ${b.height}" width="${W}" height="${H}"><rect x="${b.x}" y="${b.y}" width="${b.width}" height="${b.height}" fill="#000"/><path d="${region.geometry}" transform="${m(region.matrix)}" fill="#fff"/></svg>`;
      const maskRaw = await sharp(Buffer.from(maskSvg)).removeAlpha().greyscale().blur(4).raw().toBuffer();
      const mask = new Uint8Array(W * H);
      for (let i = 0; i < mask.length; i += 1) mask[i] = maskRaw[i] > 245 ? 1 : 0;
      const view = analysis[side] || {};
      const holes: number[][] = [
        ...(Array.isArray(view.textBoxes) ? view.textBoxes : []),
        ...(Array.isArray(view.occluders) ? view.occluders : []),
        ...(Array.isArray(view.lettering) ? view.lettering.map((l: any) => l?.box) : []),
      ].filter((h: any) => Array.isArray(h) && h.length === 4);
      for (const [x0, y0, x1, y1] of holes) {
        const rx0 = Math.floor(((x0 - box.x) / box.width) * W) - 2;
        const rx1 = Math.ceil(((x1 - box.x) / box.width) * W) + 2;
        const ry0 = Math.floor(((y0 - box.y) / box.height) * H) - 2;
        const ry1 = Math.ceil(((y1 - box.y) / box.height) * H) + 2;
        for (let y = Math.max(0, ry0); y < Math.min(H, ry1); y += 1) for (let x = Math.max(0, rx0); x < Math.min(W, rx1); x += 1) mask[y * W + x] = 0;
      }
      sides.push({ side, regionId, region, W, H, ref: refRaw, mask, vector: analysis?.routing?.[side]?.mode !== 'image', refPng });
    }
    if (!sides.length) { console.log(`${name}: no usable garmentBox`); continue; }

    const svgOf = (s: Side, overlays: any[], width: number, height: number) => {
      const b = s.region.geometryBounds;
      const body = [`<path d="${s.region.geometry}" transform="${m(s.region.matrix)}" fill="${compiled.colors[s.regionId] || '#cccccc'}"/>`];
      for (const o of overlays.filter((x) => x.regionId === s.regionId).sort((a, c) => (a.zIndex || 0) - (c.zIndex || 0))) {
        const px = b.x + o.position.x * b.width;
        const py = b.y + o.position.y * b.height;
        if (o.type === 'shape') body.push(`<polygon points="${o.points.map((p: any) => `${(px + p.x * b.width * o.position.width).toFixed(1)},${(py + p.y * b.height * o.position.height).toFixed(1)}`).join(' ')}" fill="${o.fill}" opacity="${o.opacity ?? 1}"/>`);
        else if (o.type === 'svg') body.push(`<image href="${o.asset.url}" x="${px}" y="${py}" width="${b.width * o.position.width}" height="${b.height * o.position.height}" preserveAspectRatio="none" opacity="${o.opacity ?? 1}"/>`);
      }
      return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${b.x} ${b.y} ${b.width} ${b.height}" width="${width}" height="${height}"><rect x="${b.x}" y="${b.y}" width="${b.width}" height="${b.height}" fill="#fff"/><clipPath id="c"><path d="${s.region.geometry}" transform="${m(s.region.matrix)}"/></clipPath><g clip-path="url(#c)">${body.join('')}</g></svg>`;
    };
    const meanDiff = async (s: Side, overlays: any[]): Promise<number> => {
      const ours = await sharp(Buffer.from(svgOf(s, overlays, s.W, s.H))).removeAlpha().blur(BLUR).raw().toBuffer();
      let sum = 0;
      let n = 0;
      for (let i = 0; i < s.W * s.H; i += 1) {
        if (!s.mask[i]) continue;
        sum += Math.hypot(s.ref[i * 3] - ours[i * 3], s.ref[i * 3 + 1] - ours[i * 3 + 1], s.ref[i * 3 + 2] - ours[i * 3 + 2]) / 441.67;
        n += 1;
      }
      return n ? (sum / n) * 100 : 100; // lower is better (0 = identical)
    };
    const overlaysOf = async (specs: any[]) => (await Promise.all(specs.map(render))).flat();
    const objective = async (specs: any[]) => {
      const overlays = await overlaysOf(specs);
      const used = sides.filter((s) => s.vector);
      let total = 0;
      for (const s of used) total += await meanDiff(s, overlays);
      return used.length ? total / used.length : 0;
    };

    const before = compiled.graphics.map((g: any) => ({ ...g }));
    let specs = before.map((g: any) => ({ ...g }));
    const startScore = await objective(specs);
    const changes: string[] = [];

    for (let pass = 0; pass < 2; pass += 1) {
      for (let i = 0; i < specs.length; i += 1) {
        const tunables = TUNABLE[specs[i].primitive] || [];
        for (const t of tunables) {
          const key = typeof t.key === 'function' ? t.key(specs[i]) : t.key;
          const current = specs[i][key] ?? (t.min + t.max) / 2;
          const span = pass === 0 ? t.max - t.min : (t.max - t.min) / 6;
          const lo = pass === 0 ? t.min : Math.max(t.min, current - span);
          const hi = pass === 0 ? t.max : Math.min(t.max, current + span);
          const steps = pass === 0 ? 12 : 8;
          const candidates = new Set<number>([current]);
          for (let k = 0; k <= steps; k += 1) {
            const v = lo + ((hi - lo) * k) / steps;
            candidates.add(t.int ? Math.round(v) : Math.round(v * 1000) / 1000);
          }
          let best = current;
          let bestScore = await objective(specs);
          for (const v of candidates) {
            if (v === current) continue;
            const trial = specs.map((s: any, j: number) => (j === i ? { ...s, [key]: v } : s));
            const score = await objective(trial);
            if (score < bestScore - 1e-9) { bestScore = score; best = v; }
          }
          specs[i] = { ...specs[i], [key]: best };
        }
      }
    }

    // Keep a spec's tuned values only when they gain enough on their own.
    let finalSpecs = before.map((g: any) => ({ ...g }));
    let baseScore = await objective(finalSpecs);
    for (let i = 0; i < specs.length; i += 1) {
      if (JSON.stringify(specs[i]) === JSON.stringify(before[i])) continue;
      const trial = finalSpecs.map((s: any, j: number) => (j === i ? specs[i] : s));
      const score = await objective(trial);
      if (baseScore - score >= MIN_GAIN) {
        const diffKeys = Object.keys(specs[i]).filter((k) => specs[i][k] !== before[i][k]);
        changes.push(`${specs[i].id} ${specs[i].primitive}: ${diffKeys.map((k) => `${k} ${before[i][k] ?? '-'} -> ${specs[i][k]}`).join(', ')} (+${(baseScore - score).toFixed(1)})`);
        finalSpecs = trial;
        baseScore = score;
      }
    }

    const beforeOverlays = await overlaysOf(before);
    const afterOverlays = await overlaysOf(finalSpecs);
    const entry: any = { name, startScore: Math.round((100 - startScore) * 10) / 10, endScore: Math.round((100 - baseScore) * 10) / 10, sides: {}, changes };
    await fs.mkdir(path.join(outDir, name), { recursive: true });
    for (const s of sides) {
      const h = Math.round((SHEET_W * s.region.geometryBounds.height) / s.region.geometryBounds.width);
      const a = await sharp(Buffer.from(svgOf(s, beforeOverlays, SHEET_W, h))).png().toBuffer();
      const c = await sharp(Buffer.from(svgOf(s, afterOverlays, SHEET_W, h))).png().toBuffer();
      const sheet = await sharp({ create: { width: SHEET_W * 3 + 20, height: h, channels: 3, background: '#ffffff' } })
        .composite([{ input: s.refPng, left: 0, top: 0 }, { input: a, left: SHEET_W + 10, top: 0 }, { input: c, left: SHEET_W * 2 + 20, top: 0 }])
        .png().toBuffer();
      await fs.writeFile(path.join(outDir, name, `${s.side}.png`), sheet);
      entry.sides[s.side] = { mode: s.vector ? 'vector' : 'image', before: Math.round((100 - (await meanDiff(s, beforeOverlays))) * 10) / 10, after: Math.round((100 - (await meanDiff(s, afterOverlays))) * 10) / 10 };
    }
    await fs.writeFile(path.join(outDir, name, 'tuned-specs.json'), JSON.stringify(finalSpecs, null, 1));
    summary.push(entry);
    console.log(JSON.stringify(entry));
  }
  await fs.writeFile(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 1));
}

main().catch((e) => { console.error(e); process.exit(1); });
