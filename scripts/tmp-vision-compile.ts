/**
 * Vision + compiler + graphics library only (no design Agent, no image model):
 * how much of each reference the vector library rebuilds.
 *
 *   npx ts-node --transpile-only scripts/tmp-vision-compile.ts <out-dir> <sample ...>
 *
 * Samples are paths relative to samples/. Writes per sample: analysis.json,
 * compiled.json and jersey.svg (FRONT_BODY + BACK_BODY, base colors + graphics;
 * image-mode sides are marked with a red "IMAGE" label because their artwork
 * is not generated here). Reuses <out-dir>/<name>/analysis.json when present
 * (pass FRESH=1 to call the vision model again).
 */
import { NestFactory } from '@nestjs/core';
import { existsSync, promises as fs } from 'fs';
import * as path from 'path';
import { AppModule } from '../src/app.module';
import { AiService } from '../src/ai/ai.service';
import { BoundaryService } from '../src/boundary/boundary.service';
import { GarmentGraphicsService } from '../src/agent/graphics/garment-graphics.service';
import { compileReferenceAnalysis } from '../src/agent/graphics/reference-compiler';

const m = (x: any) => `matrix(${x.a} ${x.b} ${x.c} ${x.d} ${x.e} ${x.f})`;

async function main() {
  const [outDir, ...samples] = process.argv.slice(2);
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  const ai = app.get(AiService);
  const boundary = app.get(BoundaryService);
  const graphics = new GarmentGraphicsService(boundary);
  const ctx = await boundary.getBoundary('basketball');
  const summary: any[] = [];
  for (const sample of samples) {
    const name = path.basename(sample, path.extname(sample)).slice(0, 8);
    const dir = path.join(outDir, name);
    await fs.mkdir(dir, { recursive: true });
    const started = Date.now();
    try {
      let analysis: any;
      const cached = path.join(dir, 'analysis.json');
      if (existsSync(cached) && !process.env.FRESH) analysis = JSON.parse(await fs.readFile(cached, 'utf8'));
      else {
        const buf = await fs.readFile(path.join('samples', ...sample.split('/')));
        const mimeType = /\.png$/i.test(sample) ? 'image/png' : 'image/jpeg';
        analysis = await ai.analyzeConceptImagePart({ data: buf.toString('base64'), mimeType });
        await fs.writeFile(cached, JSON.stringify(analysis, null, 1));
      }
      const compiled = compileReferenceAnalysis(analysis);
      await fs.writeFile(path.join(dir, 'compiled.json'), JSON.stringify(compiled, null, 1));
      const overlays: any[] = [];
      const errors: string[] = [];
      for (const spec of compiled.graphics) {
        try { overlays.push(...(await graphics.render('basketball', spec)).overlays); } catch (e) { errors.push(`${spec.id} ${spec.primitive}: ${(e as Error).message}`); }
      }
      const parts: string[] = [];
      let x = 0;
      let maxH = 0;
      for (const regionId of ['FRONT_BODY', 'BACK_BODY']) {
        const r = ctx.garmentRegions.find((g: any) => g.id === regionId)!;
        const b = r.geometryBounds!;
        const body = [`<path d="${r.geometry}" transform="${m(r.matrix)}" fill="${compiled.colors[regionId] || '#cccccc'}"/>`];
        for (const o of overlays.filter((o) => o.regionId === regionId).sort((a, c) => (a.zIndex || 0) - (c.zIndex || 0))) {
          const px = b.x + o.position.x * b.width;
          const py = b.y + o.position.y * b.height;
          if (o.type === 'shape') body.push(`<polygon points="${o.points.map((p: any) => `${(px + p.x * b.width).toFixed(1)},${(py + p.y * b.height).toFixed(1)}`).join(' ')}" fill="${o.fill}" opacity="${o.opacity ?? 1}"/>`);
          else if (o.type === 'svg') body.push(`<image href="${o.asset.url}" x="${px}" y="${py}" width="${b.width}" height="${b.height}" preserveAspectRatio="none" opacity="${o.opacity ?? 1}"/>`);
        }
        const side = regionId === 'FRONT_BODY' ? 'front' : 'back';
        const mode = analysis?.routing?.[side]?.mode;
        if (mode === 'image') body.push(`<text x="${b.x + 30}" y="${b.y + b.height - 40}" font-size="90" font-family="Arial" font-weight="bold" fill="#ff2020">IMAGE</text>`);
        parts.push(`<g transform="translate(${x - b.x} ${-b.y})"><clipPath id="c-${regionId}"><path d="${r.geometry}" transform="${m(r.matrix)}"/></clipPath><g clip-path="url(#c-${regionId})">${body.join('')}</g></g>`);
        x += b.width + 30;
        maxH = Math.max(maxH, b.height);
      }
      await fs.writeFile(path.join(dir, 'jersey.svg'), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${x} ${maxH}" width="${Math.round(x / 2)}" height="${Math.round(maxH / 2)}"><rect width="100%" height="100%" fill="#f3f4f6"/>${parts.join('')}</svg>`);
      const entry = {
        sample, name, seconds: Math.round((Date.now() - started) / 1000),
        routing: Object.fromEntries(Object.entries(analysis?.routing || {}).filter(([, v]: any) => v && typeof v === 'object' && v.mode).map(([k, v]: any) => [k, v.mode])),
        artwork: ['front', 'back'].map((s) => analysis?.routing?.[s]?.artwork).filter(Boolean),
        elements: ['front', 'back'].map((s) => (analysis?.[s]?.elements || []).map((e: any) => e.type).join(',')),
        graphics: compiled.graphics.map((g) => `${g.primitive}${g.dotShape ? ':' + g.dotShape : ''}${g.motif ? ':' + g.motif : ''}${g.lineStyle ? ':' + g.lineStyle : ''}`),
        unresolved: compiled.unresolved.map((u) => `${u.side}:${u.type}: ${u.description.slice(0, 80)}`),
        errors,
      };
      summary.push(entry);
      console.log(JSON.stringify(entry));
    } catch (e) {
      summary.push({ sample, name, error: (e as Error).message.slice(0, 300) });
      console.log(`FAILED ${sample}: ${(e as Error).message.slice(0, 300)}`);
    }
    await fs.writeFile(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 1));
  }
  await app.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
