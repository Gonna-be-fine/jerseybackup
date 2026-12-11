/* eslint-disable @typescript-eslint/no-require-imports */
// Diagnostic: dump body-region outline profiles (region-normalized) for a template.
//   npx ts-node --transpile-only test/inspect-regions.ts basketball
require('reflect-metadata');
const { svgPathProperties } = require('svg-path-properties');
const { SvgBoundaryParser } = require('../src/boundary/svg-boundary.parser');
const { PlacementValidator } = require('../src/boundary/placement-validator.service');
const { BoundaryService } = require('../src/boundary/boundary.service');

async function main() {
  const productType = process.argv[2] || 'basketball';
  const service = new BoundaryService(new SvgBoundaryParser(), new PlacementValidator());
  const boundary = await service.getBoundary(productType);
  console.log('viewBox', JSON.stringify(boundary.viewBox));
  for (const r of boundary.garmentRegions) {
    const b = r.geometryBounds;
    const m = r.matrix;
    const props = new svgPathProperties(r.geometry);
    const total = props.getTotalLength();
    const pts: Array<[number, number]> = [];
    for (let i = 0; i <= 400; i += 1) {
      const p = props.getPointAtLength((total * i) / 400);
      const x = m.a * p.x + m.c * p.y + m.e;
      const y = m.b * p.x + m.d * p.y + m.f;
      pts.push([(x - b.x) / b.width, (y - b.y) / b.height]);
    }
    console.log(`\n== ${r.id} bounds=${JSON.stringify(b)} subpaths=${(r.geometry.match(/[Mm]/g) || []).length}`);
    for (let y = 0; y <= 1.0001; y += 0.05) {
      const xs: number[] = [];
      for (let i = 0; i < pts.length - 1; i += 1) {
        const [x1, y1] = pts[i];
        const [x2, y2] = pts[i + 1];
        if ((y1 <= y && y2 > y) || (y2 <= y && y1 > y)) xs.push(x1 + ((y - y1) / (y2 - y1)) * (x2 - x1));
      }
      xs.sort((a, c) => a - c);
      console.log(`y=${y.toFixed(2)} spans=${xs.map((v) => v.toFixed(3)).join(' ')}`);
    }
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
