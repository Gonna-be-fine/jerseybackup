/**
 * Suit reference-realization evaluation.
 *
 * Sends sample photos to the running backend (POST /api/ai/realize-image,
 * productType=suit), saves every raw result and renders the jersey and pant
 * documents to SVG for side-by-side review with the reference photo.
 *
 *   npx ts-node --transpile-only scripts/eval-suit-reference.ts [sample ...]
 *
 * Samples are paths relative to samples/ (default: the curated list below).
 * Output: debug-ai-images/suit-eval/<run>/<index>-<name>/{reference.*,result.json,jersey.svg,pant.svg}
 * and summary.json. Uses user 1 and the local .env files; real model calls, real points.
 */
import { promises as fs, readFileSync, existsSync } from 'fs';
import * as path from 'path';
import * as jwt from 'jsonwebtoken';
import { BoundaryService } from '../src/boundary/boundary.service';
import { SvgBoundaryParser } from '../src/boundary/svg-boundary.parser';
import { PlacementValidator } from '../src/boundary/placement-validator.service';

const DEFAULT_SAMPLES = [
  '1212/4b9bc6cc72145af2c1b2037928b185c9.jpg', // SAVVY 黑+多色笔刷侧条
  '1212/050765357de4f57b6c9683c05568b293.jpg', // Detroit 湖蓝+闪电短裤
  '1212/22c97e3b9474550c13a6712bc4f9fb9d.jpg', // Skillset 红黑侧片
  '1212/34fdcc386bb719d7327422f96407184a.jpg', // 粉蓝渐变
  '1212/58e2cb6adfc1b6e3491631729955218d.jpg', // 粉色简洁侧条
  '1212/6166908bdeb965ed7beb88a9ffae6f7c.jpg', // 白底藏青滚边
  '1212/caaa27d44447938d93509b3c69f0e3c5.jpg', // 藏青+星星侧边
  '1212/d0b99e99cca32a71a64109a375cdae02.jpg', // 青黑渐变纹理
  '1212/da09a654402487dcddca185e524d76a8.jpg', // Athena 白绿
  '1212/5ad1a249e15b1855e51970b56be394ae.jpg', // Cavaliers 黑黄网点
  '1213/ddff6944c1f88dc29037576fc1bde8cd.jpg', // 黑红条纹
  '1213/10fbeb1d89cf6804762fc82cd3211cdb.jpg', // 黑金星星
];

const ROOT = path.resolve(__dirname, '..');
const API = process.env.EVAL_API || 'http://localhost:4000/api';

function loadEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const file of ['.env.development', '.env']) {
    const p = path.join(ROOT, file);
    if (!existsSync(p)) continue;
    for (const line of readFileSync(p, 'utf8').split(/\r?\n/)) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
      if (!m || env[m[1]] !== undefined) continue;
      env[m[1]] = m[2].replace(/\s+#.*$/, '').trim().replace(/^["']|["']$/g, '');
    }
  }
  return env;
}

const env = loadEnv();
const boundary = new BoundaryService(new SvgBoundaryParser(), new PlacementValidator());

async function assetToDataUrl(url: string): Promise<string | null> {
  if (url.startsWith('data:')) return url;
  const m = /\/resources\/(.+)$/.exec(url);
  if (m) {
    const file = path.join(env.RESOURCE_BASE_DIR || 'E:\\兼职\\svgs-download\\py', ...m[1].split('/'));
    if (existsSync(file)) {
      const ext = path.extname(file).slice(1).toLowerCase();
      const mime = ext === 'svg' ? 'image/svg+xml' : ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : `image/${ext}`;
      return `data:${mime};base64,${(await fs.readFile(file)).toString('base64')}`;
    }
  }
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const mime = res.headers.get('content-type') || 'image/png';
    return `data:${mime};base64,${Buffer.from(await res.arrayBuffer()).toString('base64')}`;
  } catch {
    return null;
  }
}

const matrixAttr = (m: { a: number; b: number; c: number; d: number; e: number; f: number }) =>
  `matrix(${m.a} ${m.b} ${m.c} ${m.d} ${m.e} ${m.f})`;
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

/** Render a V2 piece document (base colors + overlays, clipped to their regions). */
export async function renderDocument(doc: any): Promise<string> {
  const ctx = await boundary.getBoundary(doc.template.productType);
  const regions = new Map(ctx.garmentRegions.map((r) => [r.id, r]));
  const vb = ctx.viewBox;
  const defs: string[] = [];
  const body: string[] = [];
  for (const r of ctx.garmentRegions) {
    defs.push(`<clipPath id="clip-${r.id}"><path d="${r.geometry}" transform="${matrixAttr(r.matrix)}"/></clipPath>`);
    const fill = doc.layers.colorControls?.[r.id] || r.fill || '#cccccc';
    body.push(`<path d="${r.geometry}" transform="${matrixAttr(r.matrix)}" fill="${fill}"/>`);
  }
  const overlays = [...(doc.layers.overlays || [])].sort((a, b) => (a.zIndex || 0) - (b.zIndex || 0));
  for (const o of overlays) {
    const r = regions.get(o.regionId);
    const b = r?.geometryBounds;
    if (!b) continue;
    const pos = o.position || { x: 0, y: 0, width: 1, height: 1 };
    const px = b.x + pos.x * b.width;
    const py = b.y + pos.y * b.height;
    const pw = pos.width * b.width;
    const ph = pos.height * b.height;
    const clip = `clip-path="url(#clip-${o.regionId})"`;
    const opacity = o.opacity ?? 1;
    if (o.type === 'shape' && Array.isArray(o.points)) {
      const pts = o.points.map((p: any) => `${(px + p.x * pw).toFixed(1)},${(py + p.y * ph).toFixed(1)}`).join(' ');
      body.push(`<polygon ${clip} points="${pts}" fill="${o.fill}" opacity="${opacity}"/>`);
    } else if ((o.type === 'svg' || o.type === 'image') && o.asset?.url) {
      const href = await assetToDataUrl(o.asset.url);
      if (!href) continue;
      const par = o.type === 'svg' ? 'none' : o.fit === 'contain' ? 'xMidYMid meet' : o.fit === 'stretch' ? 'none' : 'xMidYMid slice';
      const cx = px + pw / 2;
      const cy = py + ph / 2;
      const rot = o.rotation ? ` transform="rotate(${o.rotation} ${cx} ${cy})"` : '';
      body.push(`<g ${clip}><image href="${esc(href)}" x="${px}" y="${py}" width="${pw}" height="${ph}" preserveAspectRatio="${par}" opacity="${opacity}"${rot}/></g>`);
    } else if (o.type === 'template-shape') {
      body.push(`<path d="${r.geometry}" transform="${matrixAttr(r.matrix)}" fill="${o.fill}" opacity="${opacity}"/>`);
    }
  }
  // Text and decals are positioned by the frontend; mark their centres only.
  const textPaths = new Map((ctx.textPaths || []).map((p: any) => [p.pathId, p]));
  for (const t of doc.layers.texts || []) {
    const pathBounds = t.targetPathId ? textPaths.get(t.targetPathId)?.bounds : null;
    if (pathBounds) {
      const x = pathBounds.x + pathBounds.width / 2;
      const y = pathBounds.y + pathBounds.height * 0.8;
      body.push(`<text x="${x}" y="${y}" font-size="${Math.round(pathBounds.height * 0.9)}" text-anchor="middle" font-family="Arial" font-weight="bold" fill="${t.fill || t.color || '#fff'}">${esc(String(t.text ?? t.content ?? ''))}</text>`);
      continue;
    }
    const b = t.targetRegion ? regions.get(t.targetRegion)?.geometryBounds : null;
    if (!b) continue;
    const x = b.x + (t.x ?? 0.5) * b.width;
    const y = b.y + (t.y ?? 0.5) * b.height;
    body.push(`<text x="${x}" y="${y}" font-size="${Math.round(b.width * 0.12)}" text-anchor="middle" font-family="Arial" font-weight="bold" fill="${t.fill || '#fff'}">${esc(String(t.text))}</text>`);
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb.x} ${vb.y} ${vb.width} ${vb.height}" width="1200" height="${Math.round((1200 * vb.height) / vb.width)}"><rect x="${vb.x}" y="${vb.y}" width="${vb.width}" height="${vb.height}" fill="#f3f4f6"/><defs>${defs.join('')}</defs>${body.join('')}</svg>`;
}

async function main() {
  const samples = process.argv.slice(2).length ? process.argv.slice(2) : DEFAULT_SAMPLES;
  const token = jwt.sign({ sub: 1, email: 'eval@local' }, env.JWT_SECRET, { expiresIn: '2h' });
  const run = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const outRoot = path.join(ROOT, 'debug-ai-images', 'suit-eval', run);
  await fs.mkdir(outRoot, { recursive: true });
  const summary: any[] = [];
  console.log(`run ${run}: ${samples.length} samples -> ${outRoot}`);

  for (const [index, sample] of samples.entries()) {
    const file = path.join(ROOT, 'samples', ...sample.split('/'));
    const name = `${String(index).padStart(2, '0')}-${path.basename(sample, path.extname(sample)).slice(0, 8)}`;
    const dir = path.join(outRoot, name);
    await fs.mkdir(dir, { recursive: true });
    const buf = await fs.readFile(file);
    const ext = path.extname(file).slice(1).toLowerCase();
    await fs.writeFile(path.join(dir, `reference.${ext}`), buf);
    const mime = ext === 'png' ? 'image/png' : 'image/jpeg';
    const startedAt = Date.now();
    const entry: any = { index, sample, dir: name };
    process.stdout.write(`[${index + 1}/${samples.length}] ${sample} ... `);
    try {
      const send = () => fetch(`${API}/ai/realize-image`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ imageDataUrl: `data:${mime};base64,${buf.toString('base64')}`, productType: 'suit' }),
        signal: AbortSignal.timeout(15 * 60_000),
      });
      // Retry transient failures: dev server restarting (fetch failed) or
      // proxy resets to the model API (HTTP 500, nothing charged).
      let res: Response | undefined;
      let raw: any = {};
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
          res = await send();
          raw = await res.json().catch(() => ({}));
          if (res.status < 500) break;
        } catch (error) {
          if (attempt === 3) throw error;
        }
        if (attempt < 3) {
          process.stdout.write(`retry${attempt} `);
          await new Promise((resolve) => setTimeout(resolve, 20_000));
        }
      }
      if (!res) throw new Error('no response');
      const data = raw?.data ?? raw;
      await fs.writeFile(path.join(dir, 'result.json'), JSON.stringify(raw, null, 1));
      entry.httpStatus = res.status;
      entry.seconds = Math.round((Date.now() - startedAt) / 1000);
      if (!res.ok) throw new Error(raw?.message || raw?.error || `HTTP ${res.status}`);
      const result = data?.result || {};
      const design = result.design || {};
      entry.costPoints = data?.costPoints;
      entry.designedPieces = design.designedPieces;
      entry.pieceErrors = design.pieceErrors;
      entry.pieceInfo = design.garmentSet?.pieceInfo;
      entry.shortsCompiled = { present: result.shortsCompiled?.present, summary: result.shortsCompiled?.summary, shapes: result.shortsCompiled?.shapes?.length, artwork: result.shortsCompiled?.artwork, notes: result.shortsCompiled?.notes };
      entry.routing = result.visualAnalysis?.routing;
      entry.visionModel = result.visualAnalysis?.visionModel;
      entry.timings = result.timings;
      for (const [pieceId, piece] of Object.entries<any>(design.pieces || {})) {
        if (!piece?.designDocumentV2) continue;
        await fs.writeFile(path.join(dir, `${pieceId}.svg`), await renderDocument(piece.designDocumentV2));
        entry[`${pieceId}Graphics`] = (piece.designDocumentV2.layers.graphics || []).map((g: any) => g.primitive);
        entry[`${pieceId}Artwork`] = (piece.designDocumentV2.layers.overlays || []).filter((o: any) => !o.groupId && (o.type === 'image' || o.type === 'svg')).length;
        entry[`${pieceId}Patterns`] = (piece.designDocumentV2.layers.patterns || []).length;
      }
      console.log(`ok ${entry.seconds}s pieces=${JSON.stringify(entry.designedPieces)}`);
    } catch (error) {
      entry.error = error instanceof Error ? error.message.slice(0, 500) : String(error);
      entry.seconds = Math.round((Date.now() - startedAt) / 1000);
      console.log(`FAILED ${entry.seconds}s: ${entry.error}`);
    }
    summary.push(entry);
    await fs.writeFile(path.join(outRoot, 'summary.json'), JSON.stringify(summary, null, 1));
  }
  console.log(`done: ${summary.filter((s) => !s.error).length}/${summary.length} ok -> ${path.join(outRoot, 'summary.json')}`);
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
