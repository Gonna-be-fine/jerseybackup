/**
 * Region experiment (test tool, not wired into the app).
 *
 * reference photo -> colour blocks (see tmp-trace.ts) -> one vector outline per
 * block -> render: base colour fills the garment, every other block is a
 * polygon filled with its flat colour and clipped by the silhouette. Only the
 * REGIONS are judged here (no texture inside). Same score as tmp-trace /
 * tmp-fidelity, so the numbers are comparable.
 *
 *   npx ts-node --transpile-only -r tsconfig-paths/register scripts/tmp-regions.ts <analysis-dir> <out-dir> <sample ...>
 */
import { promises as fs } from 'fs';
import * as path from 'path';
import { BoundaryService } from '../src/boundary/boundary.service';
import { SvgBoundaryParser } from '../src/boundary/svg-boundary.parser';
import { PlacementValidator } from '../src/boundary/placement-validator.service';
import { GarmentGraphicsService } from '../src/agent/graphics/garment-graphics.service';
import { compileReferenceAnalysis } from '../src/agent/graphics/reference-compiler';
import { validGarmentBoxes } from '../src/agent/graphics/reference-artwork';
import { rgb2lab, dist, findPhoto, fillHoles, cluster, clean } from './tmp-trace';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const sharp = require('sharp');

const W = 300;
const BLUR = 3;
const EPS = Number(process.env.EPS || 1.3); // outline simplification, pixels
const MIN_LOOP = 8; // px^2, smaller loops are dropped
const m = (x: any) => `matrix(${x.a} ${x.b} ${x.c} ${x.d} ${x.e} ${x.f})`;

export type Pt = [number, number];

/** Boundary loops of one label (outer loops and holes), pixel-corner coordinates. */
export function traceLoops(labels: Int16Array, w: number, h: number, label: number): Pt[][] {
  const at = (x: number, y: number) => (x < 0 || y < 0 || x >= w || y >= h ? -2 : labels[y * w + x]);
  const edges = new Map<number, Array<[number, number, number, number]>>();
  const add = (x0: number, y0: number, x1: number, y1: number) => {
    const k = y0 * (w + 1) + x0;
    const list = edges.get(k);
    if (list) list.push([x0, y0, x1, y1]); else edges.set(k, [[x0, y0, x1, y1]]);
  };
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      if (labels[y * w + x] !== label) continue;
      if (at(x, y - 1) !== label) add(x, y, x + 1, y);
      if (at(x + 1, y) !== label) add(x + 1, y, x + 1, y + 1);
      if (at(x, y + 1) !== label) add(x + 1, y + 1, x, y + 1);
      if (at(x - 1, y) !== label) add(x, y + 1, x, y);
    }
  }
  const loops: Pt[][] = [];
  for (const [startKey, list] of edges) {
    while (list.length) {
      const first = list.pop()!;
      const loop: Pt[] = [[first[0], first[1]]];
      let cur = first;
      for (let guard = 0; guard < 400000; guard += 1) {
        const [, , ex, ey] = cur;
        if (ey * (w + 1) + ex === startKey) break;
        loop.push([ex, ey]);
        const nextList = edges.get(ey * (w + 1) + ex);
        if (!nextList || !nextList.length) break;
        let pick = nextList.length - 1;
        if (nextList.length > 1) {
          // saddle: prefer the right turn so diagonal neighbours stay separate
          const dx1 = cur[2] - cur[0]; const dy1 = cur[3] - cur[1];
          let bestCross = -Infinity;
          nextList.forEach((e, i) => { const cr = dx1 * (e[3] - e[1]) - dy1 * (e[2] - e[0]); if (cr > bestCross) { bestCross = cr; pick = i; } });
        }
        cur = nextList.splice(pick, 1)[0];
      }
      loops.push(loop);
    }
  }
  return loops;
}

export function area(loop: Pt[]): number {
  let a = 0;
  for (let i = 0; i < loop.length; i += 1) { const p = loop[i]; const q = loop[(i + 1) % loop.length]; a += p[0] * q[1] - q[0] * p[1]; }
  return Math.abs(a) / 2;
}

export function rdp(pts: Pt[], eps: number): Pt[] {
  if (pts.length < 3) return pts;
  const [ax, ay] = pts[0]; const [bx, by] = pts[pts.length - 1];
  const dx = bx - ax; const dy = by - ay; const len = Math.hypot(dx, dy) || 1;
  let far = 0; let fd = -1;
  for (let i = 1; i < pts.length - 1; i += 1) {
    const d = Math.abs(dy * pts[i][0] - dx * pts[i][1] + bx * ay - by * ax) / len;
    if (d > fd) { fd = d; far = i; }
  }
  if (fd <= eps) return [pts[0], pts[pts.length - 1]];
  const left = rdp(pts.slice(0, far + 1), eps);
  const right = rdp(pts.slice(far), eps);
  return [...left.slice(0, -1), ...right];
}

export function simplifyClosed(loop: Pt[], eps: number): Pt[] {
  if (loop.length < 8) return loop;
  let i1 = 0; let best = -1;
  for (let i = 1; i < loop.length; i += 1) { const d = Math.hypot(loop[i][0] - loop[0][0], loop[i][1] - loop[0][1]); if (d > best) { best = d; i1 = i; } }
  const a = rdp(loop.slice(0, i1 + 1), eps);
  const b = rdp([...loop.slice(i1), loop[0]], eps);
  return [...a.slice(0, -1), ...b.slice(0, -1)];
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
      if (!box) { entry.sides[side] = { skipped: 'no usable garmentBox' }; continue; }
      const region = ctx.garmentRegions.find((g: any) => g.id === regionId)!;
      const b = region.geometryBounds!;
      const H = Math.round((W * b.height) / b.width);
      const vb = `${b.x} ${b.y} ${b.width} ${b.height}`;
      const left = Math.max(0, Math.round(box.x * meta.width));
      const top = Math.max(0, Math.round(box.y * meta.height));
      const crop = { left, top, width: Math.max(1, Math.min(meta.width - left, Math.round(box.width * meta.width))), height: Math.max(1, Math.min(meta.height - top, Math.round(box.height * meta.height))) };
      const refSharp = sharp(photoPath).extract(crop).resize(W, H, { fit: 'fill' }).removeAlpha();
      const refRgb = new Uint8Array(await refSharp.clone().median(3).raw().toBuffer());
      const refPlain = await refSharp.clone().raw().toBuffer();

      const maskSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb}" width="${W}" height="${H}"><rect x="${b.x}" y="${b.y}" width="${b.width}" height="${b.height}" fill="#000"/><path d="${region.geometry}" transform="${m(region.matrix)}" fill="#fff"/></svg>`;
      const maskRaw = await sharp(Buffer.from(maskSvg)).removeAlpha().greyscale().blur(3).raw().toBuffer();
      const mask = new Uint8Array(W * H);
      const full = new Uint8Array(W * H);
      for (let i = 0; i < mask.length; i += 1) { mask[i] = maskRaw[i] > 250 ? 1 : 0; full[i] = maskRaw[i] > 110 ? 1 : 0; }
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
      fillHoles(refRgb, Uint8Array.from(known), W, H);

      const { palette } = cluster(refRgb, mask, W, H);
      const palLab = palette.map((p: number[]) => rgb2lab(p[0], p[1], p[2]));
      const labels = new Int16Array(W * H).fill(-1);
      for (let i = 0; i < W * H; i += 1) {
        if (!full[i]) continue;
        const lab = rgb2lab(refRgb[i * 3], refRgb[i * 3 + 1], refRgb[i * 3 + 2]);
        let best = 0; let bd = Infinity;
        for (let c = 0; c < palLab.length; c += 1) { const d = dist(lab, palLab[c]); if (d < bd) { bd = d; best = c; } }
        labels[i] = best;
      }
      const cleaned = clean(labels, full, W, H, palette.length);

      // vectorise: base = biggest block, the rest are outlines on top
      const areas = new Array(palette.length).fill(0);
      for (let i = 0; i < W * H; i += 1) if (cleaned[i] >= 0) areas[cleaned[i]] += 1;
      const order = areas.map((a: number, i: number) => ({ a, i })).filter((o: any) => o.a > 0).sort((p: any, q: any) => q.a - p.a);
      const toRoot = ([x, y]: Pt) => `${(b.x + (x / W) * b.width).toFixed(1)} ${(b.y + (y / H) * b.height).toFixed(1)}`;
      const hex = (c: number[]) => `#${c.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
      const layers: Array<{ color: string; path: string; loops: number; vertices: number; share: number }> = [];
      for (const { i: label, a } of order.slice(1)) {
        const loops = traceLoops(cleaned, W, H, label).filter((l) => area(l) >= MIN_LOOP).map((l) => simplifyClosed(l, EPS));
        if (!loops.length) continue;
        layers.push({
          color: hex(palette[label]),
          path: loops.map((l) => `M${l.map(toRoot).join('L')}Z`).join(''),
          loops: loops.length,
          vertices: loops.reduce((s, l) => s + l.length, 0),
          share: Math.round((a / Math.max(1, areas.reduce((x: number, y: number) => x + y, 0))) * 1000) / 10,
        });
      }
      const baseColor = hex(palette[order[0].i]);
      const regionsSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb}" width="${W}" height="${H}"><rect x="${b.x}" y="${b.y}" width="${b.width}" height="${b.height}" fill="#fff"/><clipPath id="c"><path d="${region.geometry}" transform="${m(region.matrix)}"/></clipPath><g clip-path="url(#c)"><rect x="${b.x}" y="${b.y}" width="${b.width}" height="${b.height}" fill="${baseColor}"/>${layers.map((l) => `<path d="${l.path}" fill="${l.color}" fill-rule="evenodd"/>`).join('')}</g></svg>`;
      await fs.writeFile(path.join(outDir, name, `${side}.svg`), regionsSvg);
      await fs.writeFile(path.join(outDir, name, `${side}.layers.json`), JSON.stringify({ baseColor, layers }, null, 1));

      // baseline (compiler + graphics library)
      const body = [`<path d="${region.geometry}" transform="${m(region.matrix)}" fill="${compiled.colors[regionId] || '#cccccc'}"/>`];
      for (const o of overlays.filter((x) => x.regionId === regionId).sort((a, c) => (a.zIndex || 0) - (c.zIndex || 0))) {
        const px = b.x + o.position.x * b.width; const py = b.y + o.position.y * b.height;
        if (o.type === 'shape') body.push(`<polygon points="${o.points.map((p: any) => `${(px + p.x * b.width * o.position.width).toFixed(1)},${(py + p.y * b.height * o.position.height).toFixed(1)}`).join(' ')}" fill="${o.fill}" opacity="${o.opacity ?? 1}"/>`);
        else if (o.type === 'svg') body.push(`<image href="${o.asset.url}" x="${px}" y="${py}" width="${b.width * o.position.width}" height="${b.height * o.position.height}" preserveAspectRatio="none" opacity="${o.opacity ?? 1}"/>`);
      }
      const baseSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb}" width="${W}" height="${H}"><rect x="${b.x}" y="${b.y}" width="${b.width}" height="${b.height}" fill="#fff"/><clipPath id="c"><path d="${region.geometry}" transform="${m(region.matrix)}"/></clipPath><g clip-path="url(#c)">${body.join('')}</g></svg>`;

      const refBlur = await sharp(refPlain, { raw: { width: W, height: H, channels: 3 } }).blur(BLUR).raw().toBuffer();
      const score = async (svg: string) => {
        const ours = await sharp(Buffer.from(svg)).removeAlpha().blur(BLUR).raw().toBuffer();
        let s = 0; let n = 0;
        for (let i = 0; i < W * H; i += 1) {
          if (!full[i] || holeMask[i]) continue;
          s += Math.hypot(refBlur[i * 3] - ours[i * 3], refBlur[i * 3 + 1] - ours[i * 3 + 1], refBlur[i * 3 + 2] - ours[i * 3 + 2]) / 441.67; n += 1;
        }
        return Math.round((1 - s / Math.max(1, n)) * 1000) / 10;
      };
      const refPng = await sharp(refPlain, { raw: { width: W, height: H, channels: 3 } }).png().toBuffer();
      const basePng = await sharp(Buffer.from(baseSvg)).removeAlpha().png().toBuffer();
      const regionsPng = await sharp(Buffer.from(regionsSvg)).removeAlpha().png().toBuffer();
      const sheet = await sharp({ create: { width: W * 3 + 20, height: H, channels: 3, background: '#ffffff' } })
        .composite([{ input: refPng, left: 0, top: 0 }, { input: basePng, left: W + 10, top: 0 }, { input: regionsPng, left: W * 2 + 20, top: 0 }])
        .png().toBuffer();
      await fs.writeFile(path.join(outDir, name, `${side}.png`), sheet);
      entry.sides[side] = {
        mode: analysis?.routing?.[side]?.mode,
        baseline: await score(baseSvg),
        regions: await score(regionsSvg),
        blocks: layers.length + 1,
        loops: layers.reduce((s, l) => s + l.loops, 0),
        vertices: layers.reduce((s, l) => s + l.vertices, 0),
      };
    }
    summary.push(entry);
    console.log(JSON.stringify(entry));
  }
  await fs.writeFile(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 1));
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
