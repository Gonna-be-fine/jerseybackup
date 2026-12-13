/* eslint-disable @typescript-eslint/no-require-imports */
// Deterministic showcase of the parametric graphics (no model calls).
//   npx ts-node --transpile-only test/preview-graphics.ts
import { promises as fs } from 'fs';
import * as path from 'path';
require('reflect-metadata');
const { BoundaryService } = require('../src/boundary/boundary.service');
const { SvgBoundaryParser } = require('../src/boundary/svg-boundary.parser');
const { PlacementValidator } = require('../src/boundary/placement-validator.service');
const { JerseyBoundaryTools } = require('../src/ai/tools/jersey-boundary.tools');
const { JerseyDesignStateService } = require('../src/agent/jersey-design-state.service');
const { GarmentGraphicsService } = require('../src/agent/graphics/garment-graphics.service');
const { GraphicSpecSchema } = require('../src/agent/graphics/garment-graphics');
const { renderPreview } = require('./verify-ai-design');

const SAMPLES: Record<string, { colors: Record<string, string>; graphics: any[] }> = {
  sash: {
    colors: { FRONT_BODY: '#0A0A0A', BACK_BODY: '#0A0A0A', LEFT_SLEEVE: '#E8B430', RIGHT_SLEEVE: '#E8B430', COLLAR: '#E8B430' },
    graphics: [{ id: 'blade', primitive: 'sash', regionId: 'FRONT_BODY', color: '#E8B430', secondaryColor: '#F5E3A0', width: 0.15, taper: 0.5, accentLines: 2, counterpart: 'mirror' }],
  },
  pinstripes: {
    colors: { FRONT_BODY: '#F8F8F8', BACK_BODY: '#F8F8F8', LEFT_SLEEVE: '#1D3B8B', RIGHT_SLEEVE: '#1D3B8B', COLLAR: '#1D3B8B' },
    graphics: [{ id: 'pins', primitive: 'pinstripes', regionId: 'FRONT_BODY', color: '#1D3B8B', count: 11, width: 0.008, opacity: 0.85, counterpart: 'same' }],
  },
  'side-panel': {
    colors: { FRONT_BODY: '#B91C1C', BACK_BODY: '#B91C1C', LEFT_SLEEVE: '#111111', RIGHT_SLEEVE: '#111111', COLLAR: '#111111' },
    graphics: [{ id: 'sides', primitive: 'side-panel', regionId: 'FRONT_BODY', color: '#111111', width: 0.13, taper: 0.4, cut: 'angled', counterpart: 'mirror' }],
  },
  'hem-band': {
    colors: { FRONT_BODY: '#0B3D2E', BACK_BODY: '#0B3D2E', LEFT_SLEEVE: '#F2C94C', RIGHT_SLEEVE: '#F2C94C', COLLAR: '#F2C94C' },
    graphics: [
      { id: 'hem', primitive: 'hem-band', regionId: 'FRONT_BODY', color: '#F2C94C', count: 2, height: 0.035, gap: 0.02, offset: 0.04, angle: 6, counterpart: 'mirror' },
      { id: 'speed', primitive: 'sash', regionId: 'FRONT_BODY', color: '#145A43', from: 'left-armpit', to: 'right-waist', width: 0.22, counterpart: 'mirror' },
    ],
  },
  chevron: {
    colors: { FRONT_BODY: '#FFFFFF', BACK_BODY: '#FFFFFF', LEFT_SLEEVE: '#1E40AF', RIGHT_SLEEVE: '#1E40AF', COLLAR: '#1E40AF' },
    graphics: [{ id: 'vee', primitive: 'chevron', regionId: 'FRONT_BODY', color: '#1E40AF', count: 2, y: 0.33, width: 0.045, gap: 0.018, angle: 24, counterpart: 'same' }],
  },
  'shoulder-yoke': {
    colors: { FRONT_BODY: '#6D28D9', BACK_BODY: '#6D28D9', LEFT_SLEEVE: '#111111', RIGHT_SLEEVE: '#111111', COLLAR: '#111111' },
    graphics: [{ id: 'yoke', primitive: 'shoulder-yoke', regionId: 'FRONT_BODY', color: '#111111', secondaryColor: '#F59E0B', depth: 0.34, edgeShape: 'arc', curve: 0.07, accentLines: 1, counterpart: 'same' }],
  },
  'gradient-fade': {
    colors: { FRONT_BODY: '#0EA5E9', BACK_BODY: '#0EA5E9', LEFT_SLEEVE: '#0C4A6E', RIGHT_SLEEVE: '#0C4A6E', COLLAR: '#0C4A6E' },
    graphics: [{ id: 'fade', primitive: 'gradient-fade', regionId: 'FRONT_BODY', color: '#0C4A6E', solidEdge: 'bottom', extent: 0.55, steps: 8, counterpart: 'same' }],
  },
  halftone: {
    colors: { FRONT_BODY: '#111827', BACK_BODY: '#111827', LEFT_SLEEVE: '#DC2626', RIGHT_SLEEVE: '#DC2626', COLLAR: '#DC2626' },
    graphics: [{ id: 'dots', primitive: 'halftone', regionId: 'FRONT_BODY', color: '#DC2626', solidEdge: 'bottom', extent: 0.42, columns: 10, rows: 6, opacity: 0.85, counterpart: 'same' }],
  },
  // Overlapping translucent argyle + gradient + side panels with medallions.
  'geometric-mosaic': {
    colors: { FRONT_BODY: '#0B0F14', BACK_BODY: '#0B0F14', LEFT_SLEEVE: '#7FE0D8', RIGHT_SLEEVE: '#7FE0D8', COLLAR: '#7FE0D8' },
    graphics: [
      { id: 'fade', primitive: 'gradient-fade', regionId: 'FRONT_BODY', color: '#5B8DB8', colors: ['#5B8DB8', '#0B0F14'], solidEdge: 'bottom', extent: 0.85, counterpart: 'same' },
      { id: 'mosaic', primitive: 'geometric-mosaic', regionId: 'FRONT_BODY', color: '#3E6E99', tileShape: 'diamond', columns: 5, tileAspect: 1.7, overlap: 0.45, minOpacity: 0.4, colors: ['#1B3A5C', '#3E6E99', '#6FA3CC'], solidEdge: 'bottom', extent: 0.8, counterpart: 'same' },
      { id: 'sides', primitive: 'side-panel', regionId: 'FRONT_BODY', color: '#0B0F14', width: 0.1, secondaryColor: '#7FE0D8', ornament: 'medallion', ornamentColor: '#7FE0D8', counterpart: 'same' },
    ],
  },
  'mosaic-triangle': {
    colors: { FRONT_BODY: '#3B0A0A', BACK_BODY: '#3B0A0A', LEFT_SLEEVE: '#F2C94C', RIGHT_SLEEVE: '#F2C94C', COLLAR: '#F2C94C' },
    graphics: [{ id: 'tri', primitive: 'geometric-mosaic', regionId: 'FRONT_BODY', color: '#8B1A1A', tileShape: 'triangle', columns: 6, overlap: 0, sizeJitter: 0, minOpacity: 0.6, colors: ['#5A0F0F', '#8B1A1A', '#C0392B'], solidEdge: 'top', extent: 0.7, counterpart: 'same' }],
  },
  'mosaic-hexagon': {
    colors: { FRONT_BODY: '#0F2A1D', BACK_BODY: '#0F2A1D', LEFT_SLEEVE: '#FFFFFF', RIGHT_SLEEVE: '#FFFFFF', COLLAR: '#FFFFFF' },
    graphics: [{ id: 'hex', primitive: 'geometric-mosaic', regionId: 'FRONT_BODY', color: '#1E7B3A', tileShape: 'hexagon', columns: 9, overlap: 0, sizeJitter: 0, minOpacity: 0.5, colors: ['#145A2B', '#1E7B3A'], counterpart: 'same' }],
  },
  // Curved side panels: Rockets-style swoosh stripes and a flared panel with double piping.
  // Curved sashes: a sagging white swoosh with navy accent line and a bulging blade.
  'sash-curved': {
    colors: { FRONT_BODY: '#C8102E', BACK_BODY: '#C8102E', LEFT_SLEEVE: '#1A237E', RIGHT_SLEEVE: '#1A237E', COLLAR: '#1A237E' },
    graphics: [
      { id: 'swoosh', primitive: 'sash', regionId: 'FRONT_BODY', color: '#FFFFFF', from: 'left-shoulder', to: 'right-hem', width: 0.09, curve: 0.18, secondaryColor: '#1A237E', accentLines: 1, counterpart: 'mirror' },
      { id: 'blade', primitive: 'sash', regionId: 'FRONT_BODY', color: '#1A237E', from: 'right-armpit', to: 'left-hem', width: 0.05, taper: 0.6, curve: -0.1, counterpart: 'mirror' },
    ],
  },
  'side-panel-curved': {
    colors: { FRONT_BODY: '#C8102E', BACK_BODY: '#C8102E', LEFT_SLEEVE: '#1A237E', RIGHT_SLEEVE: '#1A237E', COLLAR: '#1A237E' },
    graphics: [
      { id: 'flare', primitive: 'side-panel', regionId: 'FRONT_BODY', color: '#1A237E', width: 0.05, panelShape: 'flare', secondaryColor: '#FFFFFF', accentLines: 2, counterpart: 'same' },
      { id: 'swoosh', primitive: 'side-panel', regionId: 'FRONT_BODY', color: '#FFFFFF', width: 0.035, panelShape: 'bow', curve: 0.1, startAt: 'chest', opacity: 0.9, counterpart: 'same' },
    ],
  },
  'mosaic-shard': {
    colors: { FRONT_BODY: '#1A1A2E', BACK_BODY: '#1A1A2E', LEFT_SLEEVE: '#E94560', RIGHT_SLEEVE: '#E94560', COLLAR: '#E94560' },
    graphics: [{ id: 'shard', primitive: 'geometric-mosaic', regionId: 'FRONT_BODY', color: '#E94560', tileShape: 'shard', columns: 6, overlap: 0.3, sizeJitter: 0.5, minOpacity: 0.25, colors: ['#E94560', '#533483', '#0F3460'], solidEdge: 'left', extent: 1, counterpart: 'mirror' }],
  },
  // ---- samples/1213 additions -------------------------------------------
  // White top / navy lower body with streaks shooting up + stars (PHIL designs).
  'split-spikes': {
    colors: { FRONT_BODY: '#FFFFFF', BACK_BODY: '#FFFFFF', LEFT_SLEEVE: '#1D2A5C', RIGHT_SLEEVE: '#1D2A5C', COLLAR: '#1D2A5C' },
    graphics: [
      { id: 'split', primitive: 'color-split', regionId: 'FRONT_BODY', color: '#1D2A5C', solidEdge: 'bottom', y: 0.68, angle: 10, edgeShape: 'spikes', count: 22, length: 0.26, counterpart: 'mirror' },
      { id: 'stars', primitive: 'side-symbols', regionId: 'FRONT_BODY', color: '#1D2A5C', symbol: 'star', count: 4, width: 0.05, sides: 'both', x: 0.12, y: 0.55, length: 0.3, counterpart: 'same' },
    ],
  },
  // Black top, rainbow stripes riding a wave, white lower body (MarPhy).
  'split-wave-stripes': {
    colors: { FRONT_BODY: '#FFFFFF', BACK_BODY: '#FFFFFF', LEFT_SLEEVE: '#111111', RIGHT_SLEEVE: '#111111', COLLAR: '#111111' },
    graphics: [{ id: 'wave', primitive: 'color-split', regionId: 'FRONT_BODY', color: '#111111', solidEdge: 'top', y: 0.42, edgeShape: 'wave', amplitude: 0.03, count: 1, colors: ['#F2C94C', '#3FA7D6', '#2E7D32', '#FFFFFF', '#3FA7D6'], edgeWidth: 0.016, counterpart: 'same' }],
  },
  // White top with a row of stars, red/white stripes, blue lower body (Sew & Go).
  'split-stars-band': {
    colors: { FRONT_BODY: '#1F3BA8', BACK_BODY: '#1F3BA8', LEFT_SLEEVE: '#C8102E', RIGHT_SLEEVE: '#C8102E', COLLAR: '#C8102E' },
    graphics: [
      { id: 'top', primitive: 'color-split', regionId: 'FRONT_BODY', color: '#FFFFFF', solidEdge: 'top', y: 0.46, colors: ['#C8102E', '#FFFFFF', '#C8102E'], edgeWidth: 0.025, counterpart: 'same' },
      { id: 'row', primitive: 'symbol-row', regionId: 'FRONT_BODY', color: '#C8102E', symbol: 'star', count: 6, width: 0.045, y: 0.4, xStart: 0.08, xEnd: 0.92, counterpart: 'same' },
    ],
  },
  // Red / white / black racing stripes down both seams (AND sportswear).
  'side-stripes': {
    colors: { FRONT_BODY: '#1E7B3A', BACK_BODY: '#1E7B3A', LEFT_SLEEVE: '#111111', RIGHT_SLEEVE: '#111111', COLLAR: '#111111' },
    graphics: [{ id: 'racing', primitive: 'side-stripes', regionId: 'FRONT_BODY', color: '#C8102E', colors: ['#C8102E', '#FFFFFF', '#111111'], count: 3, width: 0.016, gap: 0, x: 0.015, counterpart: 'same' }],
  },
  // Multi-color sawtooth shards on the seams over vertical pinstripes (Kreemo / Papichino).
  'seam-teeth': {
    colors: { FRONT_BODY: '#111111', BACK_BODY: '#111111', LEFT_SLEEVE: '#F2C94C', RIGHT_SLEEVE: '#F2C94C', COLLAR: '#F2C94C' },
    graphics: [
      { id: 'teeth', primitive: 'side-symbols', regionId: 'FRONT_BODY', color: '#F2C94C', symbol: 'triangle', count: 9, width: 0.09, sides: 'both', y: 0.66, length: 0.62, angle: 12, colors: ['#F2C94C', '#FFFFFF', '#8A8A8A'], counterpart: 'same' },
      { id: 'pins', primitive: 'pinstripes', regionId: 'FRONT_BODY', color: '#2A2A2A', count: 13, width: 0.01, counterpart: 'same' },
    ],
  },
  // Honeycomb dots strongest at both seams (Cianara).
  'hex-halftone-sides': {
    colors: { FRONT_BODY: '#FFFFFF', BACK_BODY: '#FFFFFF', LEFT_SLEEVE: '#111111', RIGHT_SLEEVE: '#111111', COLLAR: '#111111' },
    graphics: [{ id: 'hex', primitive: 'halftone', regionId: 'FRONT_BODY', color: '#111111', dotShape: 'hexagon', solidEdge: 'left', sides: 'both', extent: 0.32, columns: 22, minDotScale: 0.2, counterpart: 'same' }],
  },
  // Torn brush band across the chest + zigzag yoke + chevron ornaments in side panels.
  'torn-band-zigzag-yoke': {
    colors: { FRONT_BODY: '#1D2A4D', BACK_BODY: '#1D2A4D', LEFT_SLEEVE: '#F2C94C', RIGHT_SLEEVE: '#F2C94C', COLLAR: '#F2C94C' },
    graphics: [
      { id: 'yoke', primitive: 'shoulder-yoke', regionId: 'FRONT_BODY', color: '#2E3F6E', depth: 0.2, edgeShape: 'zigzag', amplitude: 0.025, count: 9, counterpart: 'same' },
      { id: 'brush', primitive: 'chest-band', regionId: 'FRONT_BODY', color: '#F2C94C', y: 0.36, height: 0.08, curve: 0, edgeShape: 'torn', amplitude: 0.014, counterpart: 'same' },
      { id: 'sides', primitive: 'side-panel', regionId: 'FRONT_BODY', color: '#2E3F6E', width: 0.07, ornament: 'chevron', ornamentColor: '#FFFFFF', counterpart: 'same' },
    ],
  },
  // Stacked thin chest stripes (GPB) and diagonal hatching on the seams (Lenon Jake).
  'chest-stripes-hatch': {
    colors: { FRONT_BODY: '#0F2A1D', BACK_BODY: '#0F2A1D', LEFT_SLEEVE: '#F2C94C', RIGHT_SLEEVE: '#F2C94C', COLLAR: '#F2C94C' },
    graphics: [
      { id: 'stripes', primitive: 'chest-band', regionId: 'FRONT_BODY', color: '#2E9E4A', colors: ['#2E9E4A', '#F2C94C', '#2E9E4A', '#F2C94C'], count: 4, y: 0.33, height: 0.018, gap: 0.008, curve: 0, counterpart: 'same' },
      { id: 'hatch', primitive: 'side-symbols', regionId: 'FRONT_BODY', color: '#F26B1D', symbol: 'slash', count: 9, width: 0.09, sides: 'both', x: 0.06, y: 0.68, length: 0.5, counterpart: 'same' },
    ],
  },
};

async function main() {
  const boundaryService = new BoundaryService(new SvgBoundaryParser(), new PlacementValidator());
  const state = new JerseyDesignStateService(new JerseyBoundaryTools(boundaryService));
  const graphics = new GarmentGraphicsService(boundaryService);
  const boundary = await boundaryService.getBoundary('basketball');
  const outDir = path.join('debug-ai-images', 'graphics-preview');
  await fs.mkdir(outDir, { recursive: true });
  for (const [name, sample] of Object.entries(SAMPLES)) {
    let doc = await state.createEmptyDocumentV2('basketball');
    doc.layers.colorControls = sample.colors;
    for (const raw of sample.graphics) {
      const spec = GraphicSpecSchema.parse(raw);
      const rendered = await graphics.render('basketball', spec);
      doc = state.upsertGraphicV2(doc, spec, rendered.overlays);
      console.log(`${name}/${spec.id}: overlays=${rendered.overlays.length} notes=${JSON.stringify(rendered.notes)}`);
    }
    await fs.writeFile(path.join(outDir, `${name}.svg`), renderPreview(doc, boundary, new Map()), 'utf8');
  }
  console.log('anchors FRONT_BODY', JSON.stringify(await graphics.describeAnchors('basketball', 'FRONT_BODY')));
  console.log('OUT', path.resolve(outDir));
}
main().catch((e) => { console.error(e); process.exit(1); });
