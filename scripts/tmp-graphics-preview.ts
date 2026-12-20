/**
 * Offline preview of parametric graphics on a template (no server, no model).
 *
 *   npx ts-node --transpile-only scripts/tmp-graphics-preview.ts <cases.json> <out-dir>
 *
 * cases.json: [{ "name": "...", "productType": "basketball", "base": "#112233",
 *               "regionId": "FRONT_BODY", "specs": [GraphicSpec without regionId ...] }]
 * Writes <out-dir>/<name>.svg (the region filled with base + overlays, clipped).
 */
import { promises as fs, readFileSync } from 'fs';
import * as path from 'path';
import { BoundaryService } from '../src/boundary/boundary.service';
import { SvgBoundaryParser } from '../src/boundary/svg-boundary.parser';
import { PlacementValidator } from '../src/boundary/placement-validator.service';
import { GarmentGraphicsService } from '../src/agent/graphics/garment-graphics.service';
import { GraphicSpecSchema } from '../src/agent/graphics/garment-graphics';

const boundary = new BoundaryService(new SvgBoundaryParser(), new PlacementValidator());
const graphics = new GarmentGraphicsService(boundary);
const m = (x: any) => `matrix(${x.a} ${x.b} ${x.c} ${x.d} ${x.e} ${x.f})`;

async function main() {
  const [casesFile, outDir] = process.argv.slice(2);
  const cases = JSON.parse(readFileSync(casesFile, 'utf8'));
  await fs.mkdir(outDir, { recursive: true });
  for (const c of cases) {
    const productType = c.productType || 'basketball';
    const ctx = await boundary.getBoundary(productType);
    const regionIds: string[] = c.regions || [c.regionId || 'FRONT_BODY'];
    const regions = ctx.garmentRegions.filter((r: any) => regionIds.includes(r.id));
    const overlays: any[] = [];
    const notes: string[] = [];
    for (const raw of c.specs) {
      for (const regionId of regionIds) {
        try {
          const spec = GraphicSpecSchema.parse({ ...raw, regionId, counterpart: 'none' });
          const r = await graphics.render(productType, spec);
          overlays.push(...r.overlays);
        } catch (e) {
          notes.push(`${raw.id}@${regionId}: ${(e as Error).message}`);
        }
      }
    }
    // Lay the regions side by side.
    let x = 0;
    const parts: string[] = [];
    let maxH = 0;
    for (const r of regions) {
      const b = r.geometryBounds!;
      const sorted = overlays.filter((o) => o.regionId === r.id).sort((a, b2) => (a.zIndex || 0) - (b2.zIndex || 0));
      const body: string[] = [`<path d="${r.geometry}" transform="${m(r.matrix)}" fill="${c.base || '#1d2a4d'}"/>`];
      for (const o of sorted) {
        const px = b.x + o.position.x * b.width;
        const py = b.y + o.position.y * b.height;
        if (o.type === 'shape') {
          const pts = o.points.map((p: any) => `${(px + p.x * b.width * o.position.width).toFixed(1)},${(py + p.y * b.height * o.position.height).toFixed(1)}`).join(' ');
          body.push(`<polygon points="${pts}" fill="${o.fill}" opacity="${o.opacity ?? 1}"/>`);
        } else if (o.type === 'svg') {
          body.push(`<image href="${o.asset.url}" x="${px}" y="${py}" width="${b.width * o.position.width}" height="${b.height * o.position.height}" preserveAspectRatio="none" opacity="${o.opacity ?? 1}"/>`);
        }
      }
      parts.push(`<g transform="translate(${x - b.x} ${-b.y})"><clipPath id="c-${r.id}"><path d="${r.geometry}" transform="${m(r.matrix)}"/></clipPath><g clip-path="url(#c-${r.id})">${body.join('')}</g></g>`);
      x += b.width + 30;
      maxH = Math.max(maxH, b.height);
    }
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${x} ${maxH}" width="${Math.round(x)}" height="${Math.round(maxH)}"><rect width="100%" height="100%" fill="#f3f4f6"/>${parts.join('')}</svg>`;
    await fs.writeFile(path.join(outDir, `${c.name}.svg`), svg);
    console.log(`${c.name}: ${overlays.length} overlays, ${Math.round(svg.length / 1024)}KB${notes.length ? ' NOTES ' + notes.join(' | ') : ''}`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
