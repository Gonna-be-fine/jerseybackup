/**
 * Region experiment v2 (test tool, not wired into the app).
 *
 * reference photo -> colour blocks -> smooth bezier outlines -> one
 * <clipPath> per block with a fill slot (flat colour for now) -> optionally
 * Gemini reviews the numbered blocks (fabric / pattern / shadow / residue /
 * artwork) and shadow + residue blocks are merged into their surroundings.
 *
 *   npx ts-node --transpile-only -r tsconfig-paths/register scripts/tmp-vectorize.ts <analysis-dir> <out-dir> <sample ...>
 *   CLASSIFY=1 enables the Gemini review (uses the vision key).
 */
import { NestFactory } from '@nestjs/core';
import { promises as fs } from 'fs';
import * as path from 'path';
import { AppModule } from '../src/app.module';
import { AiService } from '../src/ai/ai.service';
import { BoundaryService } from '../src/boundary/boundary.service';
import { validGarmentBoxes } from '../src/agent/graphics/reference-artwork';
import { rgb2lab, dist, findPhoto, fillHoles, cluster, clean } from './tmp-trace';
import { traceLoops, area, rdp, type Pt } from './tmp-regions';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const sharp = require('sharp');

const W = 400;
const PW = 300; // palette is learned at this width
const BLUR = 3;
const MIN_LOOP = 10;
const CLASSIFY = Boolean(process.env.CLASSIFY);
const m = (x: any) => `matrix(${x.a} ${x.b} ${x.c} ${x.d} ${x.e} ${x.f})`;
const hex = (c: number[]) => `#${c.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;

// ---------- smooth outline -------------------------------------------------

function dropCollinear(loop: Pt[]): Pt[] {
  const out: Pt[] = [];
  for (let i = 0; i < loop.length; i += 1) {
    const a = loop[(i + loop.length - 1) % loop.length]; const b = loop[i]; const c = loop[(i + 1) % loop.length];
    if ((b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]) !== 0) out.push(b);
  }
  return out.length >= 3 ? out : loop;
}

function resample(loop: Pt[], step: number): Pt[] {
  const out: Pt[] = [];
  for (let i = 0; i < loop.length; i += 1) {
    const a = loop[i]; const b = loop[(i + 1) % loop.length];
    const n = Math.max(1, Math.round(Math.hypot(b[0] - a[0], b[1] - a[1]) / step));
    for (let k = 0; k < n; k += 1) out.push([a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n]);
  }
  return out;
}

function smoothLoop(loop: Pt[], radius: number): Pt[] {
  const n = loop.length;
  return loop.map((_, i) => {
    let x = 0; let y = 0;
    for (let k = -radius; k <= radius; k += 1) { const p = loop[(i + k + n) % n]; x += p[0]; y += p[1]; }
    return [x / (2 * radius + 1), y / (2 * radius + 1)] as Pt;
  });
}

function simplifyClosedLoop(loop: Pt[], eps: number): Pt[] {
  if (loop.length < 8) return loop;
  let i1 = 0; let best = -1;
  for (let i = 1; i < loop.length; i += 1) { const d = Math.hypot(loop[i][0] - loop[0][0], loop[i][1] - loop[0][1]); if (d > best) { best = d; i1 = i; } }
  const a = rdp(loop.slice(0, i1 + 1), eps);
  const b = rdp([...loop.slice(i1), loop[0]], eps);
  return [...a.slice(0, -1), ...b.slice(0, -1)];
}

/** Closed bezier path through the points; sharp corners stay sharp. */
function bezierPath(pts: Pt[], toRoot: (p: Pt) => [number, number], cornerDeg = 128): string {
  const n = pts.length;
  if (n < 3) return '';
  const corner = pts.map((p, i) => {
    const a = pts[(i + n - 1) % n]; const c = pts[(i + 1) % n];
    const v1: Pt = [a[0] - p[0], a[1] - p[1]]; const v2: Pt = [c[0] - p[0], c[1] - p[1]];
    const cos = (v1[0] * v2[0] + v1[1] * v2[1]) / ((Math.hypot(...v1) * Math.hypot(...v2)) || 1);
    return (Math.acos(Math.max(-1, Math.min(1, cos))) * 180) / Math.PI < cornerDeg;
  });
  const tan = pts.map((_, i) => {
    if (corner[i]) return [0, 0] as Pt;
    const a = pts[(i + n - 1) % n]; const c = pts[(i + 1) % n];
    return [(c[0] - a[0]) / 6, (c[1] - a[1]) / 6] as Pt;
  });
  const R = (p: Pt) => toRoot(p).map((v) => v.toFixed(1));
  let d = `M${R(pts[0]).join(' ')}`;
  for (let i = 0; i < n; i += 1) {
    const p = pts[i]; const q = pts[(i + 1) % n];
    const c1 = R([p[0] + tan[i][0], p[1] + tan[i][1]]);
    const c2 = R([q[0] - tan[(i + 1) % n][0], q[1] - tan[(i + 1) % n][1]]);
    d += `C${c1.join(' ')} ${c2.join(' ')} ${R(q).join(' ')}`;
  }
  return `${d}Z`;
}

// ---------- label helpers --------------------------------------------------

/** Pixels of `drop` labels take the label of their surroundings (or `into`). */
function absorbLabels(labels: Int16Array, w: number, h: number, drop: Set<number>, into: Map<number, number>) {
  const cur = Int16Array.from(labels);
  for (let i = 0; i < cur.length; i += 1) {
    if (drop.has(cur[i])) { const t = into.get(cur[i]); cur[i] = t !== undefined && !drop.has(t) ? t : -3; }
  }
  for (let guard = 0; guard < 300; guard += 1) {
    let left = 0;
    const next = Int16Array.from(cur);
    for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) {
      const i = y * w + x;
      if (cur[i] !== -3) continue;
      const count = new Map<number, number>();
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]]) {
        const nx = x + dx; const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const l = cur[ny * w + nx];
        if (l >= 0) count.set(l, (count.get(l) || 0) + 1);
      }
      if (!count.size) { left += 1; continue; }
      next[i] = [...count.entries()].sort((a, b) => b[1] - a[1])[0][0];
    }
    cur.set(next);
    if (!left) break;
  }
  for (let i = 0; i < cur.length; i += 1) if (cur[i] === -3) cur[i] = -1;
  return cur;
}

async function main() {
  const [analysisDir, outDir, ...samples] = process.argv.slice(2);
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  const ai = app.get(AiService) as any;
  const boundary = app.get(BoundaryService);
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
    await fs.mkdir(path.join(outDir, name), { recursive: true });
    const entry: any = { name, sides: {} };

    for (const [side, regionId] of [['front', 'FRONT_BODY'], ['back', 'BACK_BODY']] as const) {
      const box = boxes[side];
      if (!box) { entry.sides[side] = { skipped: 'no usable garmentBox' }; continue; }
      const region = ctx.garmentRegions.find((g: any) => g.id === regionId)!;
      const b = region.geometryBounds!;
      const vb = `${b.x} ${b.y} ${b.width} ${b.height}`;
      const left = Math.max(0, Math.round(box.x * meta.width));
      const top = Math.max(0, Math.round(box.y * meta.height));
      const crop = { left, top, width: Math.max(1, Math.min(meta.width - left, Math.round(box.width * meta.width))), height: Math.max(1, Math.min(meta.height - top, Math.round(box.height * meta.height))) };
      const view = analysis[side] || {};
      const holeBoxes: number[][] = [
        ...(Array.isArray(view.textBoxes) ? view.textBoxes : []),
        ...(Array.isArray(view.occluders) ? view.occluders : []),
        ...(Array.isArray(view.lettering) ? view.lettering.map((l: any) => l?.box) : []),
      ].filter((hb: any) => Array.isArray(hb) && hb.length === 4);

      const prep = async (Wd: number) => {
        const H = Math.round((Wd * b.height) / b.width);
        const refSharp = sharp(photoPath).extract(crop).resize(Wd, H, { fit: 'fill' }).removeAlpha();
        const refRgb = new Uint8Array(await refSharp.clone().median(3).raw().toBuffer());
        const plain = await refSharp.clone().raw().toBuffer();
        const maskSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb}" width="${Wd}" height="${H}"><rect x="${b.x}" y="${b.y}" width="${b.width}" height="${b.height}" fill="#000"/><path d="${region.geometry}" transform="${m(region.matrix)}" fill="#fff"/></svg>`;
        const maskRaw = await sharp(Buffer.from(maskSvg)).removeAlpha().greyscale().blur(Wd / 100).raw().toBuffer();
        const mask = new Uint8Array(Wd * H); const full = new Uint8Array(Wd * H);
        for (let i = 0; i < mask.length; i += 1) { mask[i] = maskRaw[i] > 250 ? 1 : 0; full[i] = maskRaw[i] > 110 ? 1 : 0; }
        const known = Uint8Array.from(full); const holeMask = new Uint8Array(Wd * H);
        const pad = Math.round(Wd / 70);
        for (const [x0, y0, x1, y1] of holeBoxes) {
          const rx0 = Math.floor(((x0 - box.x) / box.width) * Wd) - pad; const rx1 = Math.ceil(((x1 - box.x) / box.width) * Wd) + pad;
          const ry0 = Math.floor(((y0 - box.y) / box.height) * H) - pad; const ry1 = Math.ceil(((y1 - box.y) / box.height) * H) + pad;
          for (let y = Math.max(0, ry0); y < Math.min(H, ry1); y += 1) for (let x = Math.max(0, rx0); x < Math.min(Wd, rx1); x += 1) { known[y * Wd + x] = 0; holeMask[y * Wd + x] = 1; }
        }
        fillHoles(refRgb, Uint8Array.from(known), Wd, H);
        return { H, refRgb, plain, mask, full, holeMask };
      };
      const small = await prep(PW);
      const big = await prep(W);
      const { H } = big;
      const { palette } = cluster(small.refRgb, small.mask, PW, small.H);
      const palLab = palette.map((p: number[]) => rgb2lab(p[0], p[1], p[2]));
      const assign = (p: typeof big, only?: Uint8Array) => {
        const labels = new Int16Array(W * H).fill(-1);
        for (let i = 0; i < W * H; i += 1) {
          if (!p.full[i]) continue;
          const lab = rgb2lab(p.refRgb[i * 3], p.refRgb[i * 3 + 1], p.refRgb[i * 3 + 2]);
          let best = 0; let bd = Infinity;
          for (let c = 0; c < palLab.length; c += 1) { const d = dist(lab, palLab[c]); if (d < bd) { bd = d; best = c; } }
          labels[i] = best;
        }
        void only;
        return clean(labels, p.full, W, H, palette.length);
      };
      let labels = assign(big);

      const toRoot = ([x, y]: Pt): [number, number] => [b.x + (x / W) * b.width, b.y + (y / H) * b.height];
      const build = (lab: Int16Array) => {
        const areas = new Array(palette.length).fill(0);
        for (let i = 0; i < W * H; i += 1) if (lab[i] >= 0) areas[lab[i]] += 1;
        const total = areas.reduce((a: number, c: number) => a + c, 0) || 1;
        const order = areas.map((a: number, i: number) => ({ a, i })).filter((o: any) => o.a > 0).sort((p: any, q: any) => q.a - p.a);
        const blocks: Array<{ id: number; label: number; color: string; path: string; share: number; vertices: number }> = [];
        order.forEach(({ i: label, a }: any, idx: number) => {
          const loops = traceLoops(lab, W, H, label).filter((l) => area(l) >= MIN_LOOP).map((l) => {
            const stair = dropCollinear(l);
            return simplifyClosedLoop(smoothLoop(resample(stair, 1.5), 3), 0.9);
          });
          if (!loops.length) return;
          blocks.push({ id: idx + 1, label, color: hex(palette[label]), path: loops.map((l) => bezierPath(l, toRoot)).join(''), share: Math.round((a / total) * 1000) / 10, vertices: loops.reduce((s, l) => s + l.length, 0) });
        });
        return blocks;
      };
      const svgOf = (blocks: ReturnType<typeof build>) => {
        const base = blocks[0];
        const defs = blocks.slice(1).map((k) => `<clipPath id="blk${k.id}"><path d="${k.path}" clip-rule="evenodd"/></clipPath>`).join('');
        const fills = blocks.slice(1).map((k) => `<g clip-path="url(#blk${k.id})" data-block="${k.id}"><rect x="${b.x}" y="${b.y}" width="${b.width}" height="${b.height}" fill="${k.color}"/></g>`).join('');
        return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb}" width="${W}" height="${H}"><defs><clipPath id="silhouette"><path d="${region.geometry}" transform="${m(region.matrix)}"/></clipPath>${defs}</defs><rect x="${b.x}" y="${b.y}" width="${b.width}" height="${b.height}" fill="#fff"/><g clip-path="url(#silhouette)"><rect x="${b.x}" y="${b.y}" width="${b.width}" height="${b.height}" fill="${base?.color || '#ccc'}"/>${fills}</g></svg>`;
      };
      const refBlur = await sharp(big.plain, { raw: { width: W, height: H, channels: 3 } }).blur(BLUR).raw().toBuffer();
      const score = async (svg: string) => {
        const ours = await sharp(Buffer.from(svg)).removeAlpha().blur(BLUR).raw().toBuffer();
        let s = 0; let n = 0;
        for (let i = 0; i < W * H; i += 1) {
          if (!big.full[i] || big.holeMask[i]) continue;
          s += Math.hypot(refBlur[i * 3] - ours[i * 3], refBlur[i * 3 + 1] - ours[i * 3 + 1], refBlur[i * 3 + 2] - ours[i * 3 + 2]) / 441.67; n += 1;
        }
        return Math.round((1 - s / Math.max(1, n)) * 1000) / 10;
      };

      const blocks1 = build(labels);
      const svg1 = svgOf(blocks1);
      await fs.writeFile(path.join(outDir, name, `${side}.svg`), svg1);
      const refPng = await sharp(big.plain, { raw: { width: W, height: H, channels: 3 } }).png().toBuffer();
      const png1 = await sharp(Buffer.from(svg1)).removeAlpha().png().toBuffer();
      const record: any = { mode: analysis?.routing?.[side]?.mode, blocks: blocks1.length, vertices: blocks1.reduce((s, k) => s + k.vertices, 0), svgBytes: svg1.length, score1: await score(svg1) };
      let png2: Buffer | null = null;

      if (CLASSIFY) {
        // numbered colour map for the model
        const px = Buffer.alloc(W * H * 3, 255);
        const sums = new Map<number, [number, number, number]>();
        for (let i = 0; i < W * H; i += 1) {
          const l = labels[i];
          if (l < 0) continue;
          px[i * 3] = palette[l][0]; px[i * 3 + 1] = palette[l][1]; px[i * 3 + 2] = palette[l][2];
          const s = sums.get(l) || [0, 0, 0]; s[0] += i % W; s[1] += ((i / W) | 0); s[2] += 1; sums.set(l, s);
        }
        const idOf = new Map(blocks1.map((k) => [k.label, k.id]));
        const texts: string[] = [];
        for (const [l, s] of sums) {
          const id = idOf.get(l); if (!id) continue;
          // the block pixel nearest to the centroid (always inside the block)
          const cx = s[0] / s[2]; const cy = s[1] / s[2];
          let bx = cx; let by = cy; let bd = Infinity;
          for (let i = 0; i < W * H; i += 3) if (labels[i] === l) { const d = (i % W - cx) ** 2 + (((i / W) | 0) - cy) ** 2; if (d < bd) { bd = d; bx = i % W; by = (i / W) | 0; } }
          texts.push(`<text x="${bx}" y="${by + 7}" font-size="22" font-family="Arial" font-weight="bold" text-anchor="middle" fill="#fff" stroke="#000" stroke-width="3" paint-order="stroke">${id}</text>`);
        }
        const mapPng = await sharp(px, { raw: { width: W, height: H, channels: 3 } })
          .composite([{ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">${texts.join('')}</svg>`), left: 0, top: 0 }]).png().toBuffer();
        await fs.writeFile(path.join(outDir, name, `${side}.map.png`), mapPng);
        const prompt = [
          'You are checking a colour segmentation of a basketball jersey photo.',
          'Image 1 is the reference photo of the jersey (one view, stretched to a fixed template shape). Image 2 is the same area split into numbered flat-colour blocks; the number sits inside its block.',
          'For EVERY numbered block decide what it really is on the garment:',
          '- "fabric": a genuinely coloured area of the garment (base colour, panel, yoke, band, large shape, star...).',
          '- "pattern": an area printed with a repeated small motif in that colour (checkerboard, honeycomb, dots, stripes, stars, zigzag, waves). Give "texture" = checker | honeycomb | dots | stripes | stars | zigzag | waves | other.',
          '- "shadow": only a fold, shading or lighting on cloth whose real colour is a neighbouring block (NOT a printed colour).',
          '- "residue": left-over of lettering, a number, a logo, a hanger, the background, or the neck opening; ignore it.',
          '- "artwork": an illustration / photo-like print that flat colours cannot express.',
          'For "shadow" and "residue" also give "mergeInto": the id of the neighbouring block it should become.',
          'Return JSON only: {"blocks":[{"id":1,"role":"fabric","texture":null,"mergeInto":null,"note":"short"}]}',
        ].join('\n');
        const parts = [
          { text: prompt },
          { inlineData: { data: (await sharp(big.plain, { raw: { width: W, height: H, channels: 3 } }).jpeg({ quality: 90 }).toBuffer()).toString('base64'), mimeType: 'image/jpeg' } },
          { inlineData: { data: mapPng.toString('base64'), mimeType: 'image/png' } },
        ];
        try {
          const { body, model } = await ai.generateGeminiWithFallback(process.env.GEMINI_VISION_MODEL || 'gemini-3.6-flash', parts, { responseMimeType: 'application/json' });
          const verdict = ai.parseJsonObject(ai.extractText(body));
          await fs.writeFile(path.join(outDir, name, `${side}.verdict.json`), JSON.stringify({ model, ...verdict }, null, 1));
          const list: any[] = Array.isArray(verdict.blocks) ? verdict.blocks : [];
          const drop = new Set<number>(); const into = new Map<number, number>();
          const labelOfId = new Map(blocks1.map((k) => [k.id, k.label]));
          for (const v of list) {
            if (v?.role !== 'shadow' && v?.role !== 'residue') continue;
            const l = labelOfId.get(Number(v.id)); if (l === undefined || l === blocks1[0].label && false) continue;
            drop.add(l);
            const t = labelOfId.get(Number(v.mergeInto)); if (t !== undefined) into.set(l, t);
          }
          record.verdict = list.map((v) => `${v.id}:${v.role}${v.texture ? '/' + v.texture : ''}${v.mergeInto ? '->' + v.mergeInto : ''}`).join(' ');
          record.model = model;
          if (drop.size) {
            labels = clean(absorbLabels(labels, W, H, drop, into), big.full, W, H, palette.length);
            const blocks2 = build(labels);
            const svg2 = svgOf(blocks2);
            await fs.writeFile(path.join(outDir, name, `${side}.reviewed.svg`), svg2);
            png2 = await sharp(Buffer.from(svg2)).removeAlpha().png().toBuffer();
            record.blocksAfter = blocks2.length; record.score2 = await score(svg2);
          }
        } catch (e) { record.classifyError = (e as Error).message.slice(0, 200); }
      }

      const panels = [refPng, png1, ...(png2 ? [png2] : [])];
      const sheet = await sharp({ create: { width: W * panels.length + 10 * (panels.length - 1), height: H, channels: 3, background: '#ffffff' } })
        .composite(panels.map((input, i) => ({ input, left: i * (W + 10), top: 0 }))).png().toBuffer();
      await fs.writeFile(path.join(outDir, name, `${side}.png`), sheet);
      entry.sides[side] = record;
    }
    summary.push(entry);
    console.log(JSON.stringify(entry));
  }
  await fs.writeFile(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 1));
  await app.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
