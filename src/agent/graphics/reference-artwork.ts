import type { CompiledReference } from './reference-compiler';
import { attachFlankWedges, isLogoElement, normalizeSideElements } from './reference-compiler';
import type { NormalizedBox } from '../../image-generation/image-edit.types';

/**
 * Image fallback for reference elements the graphics library cannot express
 * (marble, damask, low-poly, radial bursts...). The backend crops the element
 * from the reference photo, has the image model flatten it into print artwork,
 * and places it as an image layer on the garment panel. This runs in code, not
 * at the Agent's discretion.
 */

export type PrintKind = 'repeat' | 'placement';

export interface ReferenceArtworkJob {
  id: string;
  side: 'front' | 'back';
  /** Panels that receive the same artwork (front-only photos also dress the back). */
  regionIds: Array<'FRONT_BODY' | 'BACK_BODY'>;
  printKind: PrintKind;
  /** Region of the reference image to use; undefined = describe in text only. */
  crop?: NormalizedBox;
  /** Where the crop came from: the whole garment view, or the element's own bbox. */
  cropSource: 'garment' | 'element' | 'none';
  /** The crop shows only the top of the panel; the prompt asks to extend it to the hem. */
  occluded: boolean;
  /** Share of the garment height the crop shows (1 when nothing covers the hem). */
  visibleFraction: number;
  /** Prompt used when the garment crop is inpainted (mask = everything that is not print). */
  inpaintPrompt: string;
  /** Where the artwork sits on the panel (region-normalized). */
  panelBox: NormalizedBox;
  prompt: string;
  negativePrompt: string;
  fallbackPrompt: string;
  width: number;
  height: number;
  description: string;
}

export const REPEAT_PRINT_PROMPT =
  'Turn the fabric in this photo into a flat, seamless textile print swatch for sublimation printing. ' +
  'Keep exactly the same pattern, motif shapes, motif scale, line style and colors. ' +
  'Remove wrinkles, folds, shadows, lighting, mesh texture, seams, stripes, piping, logos, numbers and text. ' +
  'Even flat lighting, front-facing, the print fills the whole square canvas edge to edge.';

export const PLACEMENT_PRINT_PROMPT =
  'This photo is a close-up of printed fabric. Output ONLY the flat print artwork as a full-bleed texture for sublimation printing: ' +
  'the print covers 100% of the canvas edge to edge, every pixel is part of the pattern. ' +
  'Do NOT draw a jersey, shirt, garment shape, silhouette, collar, neckline, armholes or trim, and no white or empty background anywhere. ' +
  'One continuous composition, not tiled, not split, no vertical seam. ' +
  'Keep the same shapes, angles, line widths, density and colors as the photo. ' +
  'Remove wrinkles, folds, shadows, mesh texture, logos, numbers and text, and fill those areas with the surrounding pattern. Even flat lighting.';

/** Inpainting a garment crop: only the masked areas are repainted. */
export const INPAINT_PRINT_PROMPT =
  'Flat sublimation print fabric, front-facing, even lighting. Fill the masked areas with a seamless continuation of the surrounding printed pattern, ' +
  'matching its shapes, scale, angles, line widths, density and colors, so the whole canvas becomes one continuous full-bleed print. ' +
  'The filled areas must contain only the pattern: no jersey outline, collar, neckline, armholes, trim, piping, side panels, stripes from the garment edge, ' +
  'text, letters, numbers, logos, crests, background or empty space.';

const BASE_NEGATIVE = 'person, body, skin, arms, wrinkles, folds, shadows, perspective, garment outline, seams, collar, text, letters, numbers, logo, watermark, blurry';

/**
 * Generic prompt for ANY print taken from a whole-garment crop (all-over
 * texture, placement graphic, gradient art...). The photo still shows the
 * jersey outline, collar, armholes, background and maybe objects lying on it;
 * the model must unwrap only the print into a full-bleed rectangle.
 * Keep this free of pattern-specific rules: it has to work for every image.
 */
export const GARMENT_PRINT_PROMPT =
  'This photo shows one jersey panel (front or back view) with its collar, armholes and some background around it. ' +
  'Extract ONLY the printed pattern on the fabric and output it as ONE flat, full-bleed rectangular print texture, as if the panel were cut open and laid flat: ' +
  'the pattern fills 100% of the canvas edge to edge, every pixel is part of the print. ' +
  'Wherever the photo shows background, the collar or neck trim, armholes, sleeve trim, side seams or any object lying on the jersey, continue the surrounding pattern there instead. ' +
  'Do NOT draw the jersey outline, a silhouette, a neckline, armholes, trim, or any white, grey or empty background. ' +
  'Side panels, stripes, bands, piping, collar and armhole trims are added separately as vectors: paint over them with the surrounding print as if they were not there. ' +
  'Keep every part of the print at the same position relative to the panel as in the photo, with the same shapes, angles, scale, line widths, density and colors. ' +
  'Remove wrinkles, folds, shadows, mesh texture, logos, numbers and text, and fill those areas with the surrounding pattern. Even flat lighting.';
const GARMENT_NEGATIVE = `${BASE_NEGATIVE}, jersey, tank top, shirt, garment, clothing, mockup, product photo, silhouette, neckline, armhole, sleeve, trim, piping, side panel, ribbed collar, white background, grey background, empty background, isolated object, border, frame, split image, two panels, diptych, shorts, waistband, drawstring, hem band`;
const PLACEMENT_NEGATIVE = `${BASE_NEGATIVE}, tiled, repeated pattern, split image, two panels, diptych, vertical seam, mirrored halves`;

/**
 * Prompt for "extract the flat print": the model redraws the whole canvas
 * from the (pre-smoothed) garment crop. The base color is named explicitly
 * (a plain palette list made models pick an accent as the background), and
 * the result must be a flat print file, not a photo.
 */
export function buildExtractPrompt(input: { description?: string; baseColor?: string; motifColors?: string[]; occluded?: boolean }): string {
  const motif = (input.motifColors || []).filter((c) => c && c !== input.baseColor).slice(0, 4);
  return [
    GARMENT_PRINT_PROMPT,
    descriptionPrompt(input.description || '').trim(),
    'Blurry smudged areas are places where the collar, trims, side panels or background were removed: continue the pattern through them, never leave them as flat empty areas.',
    input.occluded ? 'The bottom of the panel was hidden in the photo: continue the print down to the bottom edge.' : '',
    input.baseColor ? `Background and dominant color: ${input.baseColor}, covering most of the canvas.` : '',
    motif.length ? `The motifs use only ${motif.join(', ')}. Do not use any other color, and never make ${motif[0]} the background.` : '',
    "Keep the photo's colors, brightness and contrast: a dark tone-on-tone print stays dark and tone-on-tone, and highlight colors cover no more of the canvas than in the photo.",
    'The result must look like a clean vector-style print file: flat solid colors with crisp edges, no photographic shading, no fabric folds, no highlights, no gradients that come from lighting.',
    'Remove every letter, word, number and logo (team name, player name, numbers, brand marks) and continue the pattern where they were.',
  ].filter(Boolean).join(' ');
}

export const EXTRACT_NEGATIVE = 'wrinkles, folds, shadows, lighting, perspective, fabric texture, mesh, text, letters, numbers, logo, jersey outline, collar, neckline, armhole, side panel, background';

/**
 * Order of the extraction jobs: sides with little to smooth away first;
 * a side with too much hidden (`ratio` > maxRatio, e.g. a huge team name)
 * is redrawn from an already extracted OTHER side instead of from its own
 * mostly-blank crop. `siblings` lists the candidates, best first; empty =
 * no usable other side (generate from the description).
 */
export function orderExtractJobs(
  items: Array<{ id: string; side: 'front' | 'back'; ratio: number }>,
  maxRatio: number,
): Array<{ id: string; heavy: boolean; siblings: string[] }> {
  const light = items.filter((i) => i.ratio <= maxRatio).sort((a, b) => a.ratio - b.ratio);
  const heavy = items.filter((i) => i.ratio > maxRatio).sort((a, b) => a.ratio - b.ratio);
  return [
    ...light.map((i) => ({ id: i.id, heavy: false, siblings: [] as string[] })),
    ...heavy.map((i) => ({ id: i.id, heavy: true, siblings: light.filter((l) => l.side !== i.side).map((l) => l.id) })),
  ];
}

/** Redraw one panel's print from the flat print already extracted for the other panel. */
export function buildSiblingPrompt(input: { side: 'front' | 'back'; otherSide: 'front' | 'back'; description?: string; baseColor?: string; motifColors?: string[] }): string {
  const motif = (input.motifColors || []).filter((c) => c && c !== input.baseColor).slice(0, 4);
  const layout = descriptionPrompt(input.description || '').trim().replace(/^The print in the photo:/, `The ${input.side} print:`);
  return [
    `This image is the flat sublimation print of the ${input.otherSide} panel of a jersey.`,
    `Create the matching flat print for the ${input.side} panel of the same jersey: the same motifs, style, line widths, scale, density and colors, as one continuous full-bleed print filling the whole canvas edge to edge.`,
    layout,
    layout ? `Follow that ${input.side} layout; do not simply copy the ${input.otherSide} panel.` : '',
    input.baseColor ? `Background and dominant color: ${input.baseColor}.` : '',
    motif.length ? `The motifs use only ${motif.join(', ')}.` : '',
    'Clean vector-style print file: flat solid colors with crisp edges, no shading, no fabric folds. No text, letters, numbers, logos, jersey outline, collar or background.',
  ].filter(Boolean).join(' ');
}

/** The vision model's own description of this print, passed through as-is. */
function descriptionPrompt(description: string): string {
  const text = (description || '').replace(/\s+/g, ' ').trim().replace(/\.$/, '');
  return text ? ` The print in the photo: ${text}.` : '';
}

/**
 * Shrink a whole-garment box to the area that is only printed fabric: below
 * the collar and armholes and inside the side seams. The model then sees no
 * garment outline or background, so it outputs a full-bleed print instead of
 * redrawing the jersey. Ratios are of the garment box (tank-top body).
 */
export function fabricBoxOf(garment: NormalizedBox, keepBottom = false): NormalizedBox {
  const top = Number(process.env.REFERENCE_FABRIC_TOP) || 0.25;
  const side = Number(process.env.REFERENCE_FABRIC_SIDE) || 0.1;
  const bottom = keepBottom ? 0 : 0.03;
  return {
    x: garment.x + garment.width * side,
    y: garment.y + garment.height * top,
    width: garment.width * (1 - side * 2),
    height: garment.height * (1 - top - bottom),
  };
}

/** Appended when the photo only shows the top of the panel (e.g. shorts cover the hem). */
export function occludedExtensionPrompt(visibleFraction?: number): string {
  const share = typeof visibleFraction === 'number' && visibleFraction > 0 && visibleFraction < 1
    ? `about the top ${Math.round(visibleFraction * 100)}%`
    : 'only the upper part';
  return ' The photo shows ' + share + ' of this panel; the rest was hidden behind another object. ' +
    'Place the visible part at the top of the canvas and continue the same pattern and colors naturally down to the bottom edge. ' +
    'Do not draw shorts, a waistband, a drawstring, a hem band or any object that covered the garment.';
}

const FULL_PANEL: NormalizedBox = { x: 0, y: 0, width: 1, height: 1 };

/** 0-1, percent or Gemini's native 0-1000 scale, judged by the largest coordinate. */
function scaleOf(max: number): number {
  if (max <= 1.001) return 1;
  if (max <= 100.5) return 100;
  return 1000;
}

/** A single normalized coordinate (e.g. occluderTop) in any of those scales. */
export function toUnit(value: unknown): number | undefined {
  const n = typeof value === 'string' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return undefined;
  return n / scaleOf(n);
}

/**
 * Accepts every box format vision models return: [x0,y0,x1,y1], {x,y,width,height},
 * numeric strings, a nested list (first box is the jersey, later ones are often
 * the shorts), and 0-1 / 0-100 / 0-1000 scales. Returns a sane 0-1 box or undefined.
 */
export function toBox(value: unknown): NormalizedBox | undefined {
  let input: unknown = value;
  if (typeof input === 'string') {
    const text = input;
    try { input = JSON.parse(text); } catch { input = text.split(/[\s,]+/).filter(Boolean); }
  }
  if (Array.isArray(input) && input.length && Array.isArray(input[0])) input = input[0];
  let box: NormalizedBox | undefined;
  const nums = (list: unknown[]) => list.map((v) => (typeof v === 'string' ? Number(v) : v));
  if (Array.isArray(input) && input.length === 4) {
    const [x0, y0, x1, y1] = nums(input) as number[];
    if ([x0, y0, x1, y1].every((v) => typeof v === 'number' && Number.isFinite(v))) {
      box = { x: Math.min(x0, x1), y: Math.min(y0, y1), width: Math.abs(x1 - x0), height: Math.abs(y1 - y0) };
    }
  } else if (input && typeof input === 'object') {
    const v = input as Record<string, unknown>;
    const [x, y, width, height] = nums([v.x, v.y, v.width, v.height]) as number[];
    if ([x, y, width, height].every((n) => typeof n === 'number' && Number.isFinite(n))) box = { x, y, width, height };
  }
  if (!box) return undefined;
  const scale = scaleOf(Math.max(box.x + box.width, box.y + box.height));
  box = { x: box.x / scale, y: box.y / scale, width: box.width / scale, height: box.height / scale };
  const x = Math.max(0, Math.min(1, box.x));
  const y = Math.max(0, Math.min(1, box.y));
  const width = Math.min(1 - x, box.width);
  const height = Math.min(1 - y, box.height);
  return width >= 0.03 && height >= 0.03 ? { x, y, width, height } : undefined;
}

function words(text: string): Set<string> {
  return new Set(text.toLowerCase().split(/[^a-z\u4e00-\u9fff]+/).filter((w) => w.length > 3));
}

function similar(a: string, b: string): boolean {
  const wa = words(a);
  const wb = words(b);
  if (!wa.size || !wb.size) return false;
  let common = 0;
  wa.forEach((w) => { if (wb.has(w)) common += 1; });
  return common / Math.min(wa.size, wb.size) >= 0.5;
}

function inferPrintKind(hints: Record<string, any>, description: string): PrintKind {
  if (hints.printKind === 'repeat' || hints.printKind === 'placement') return hints.printKind;
  return /(radial|burst|sunburst|single|centered|centred|large|mascot|head|illustration|scene|放射|单幅|大图)/i.test(description)
    ? 'placement'
    : 'repeat';
}

function overlapRatio(a: NormalizedBox, b: NormalizedBox): number {
  const w = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const h = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  return (w * h) / Math.max(1e-6, Math.min(a.width * a.height, b.width * b.height));
}

/**
 * Vision models sometimes return a garment box that is clearly wrong (a wide
 * strip over the shorts, the same area for both views). Keep a box only if it
 * looks like a jersey body: taller than wide in pixels, and not sitting on
 * top of the other view's box.
 */
export function validGarmentBoxes(
  analysis: Record<string, any>,
  imageAspect = 1,
): { front?: NormalizedBox; back?: NormalizedBox; rejected: Array<{ side: string; reason: string }> } {
  const rejected: Array<{ side: string; reason: string }> = [];
  const result: { front?: NormalizedBox; back?: NormalizedBox; rejected: typeof rejected } = { rejected };
  for (const side of ['front', 'back'] as const) {
    const box = toBox(analysis?.[side]?.garmentBox);
    if (!box) continue;
    const pixelRatio = box.height / box.width / Math.max(0.1, imageAspect);
    if (pixelRatio < 0.8 || pixelRatio > 2.4) {
      rejected.push({ side, reason: `implausible jersey shape (height/width ${pixelRatio.toFixed(2)})` });
      continue;
    }
    result[side] = box;
  }
  if (result.front && result.back && overlapRatio(result.front, result.back) > 0.3) {
    rejected.push({ side: 'front+back', reason: 'front and back boxes overlap' });
    delete result.front;
    delete result.back;
  }
  return result;
}


/** Placed garment structure, always rebuilt as vectors (never sent to the image model). */
// color-split is a surface block (like a gradient): in image mode the photo already carries it.
const STRUCTURAL_TYPES = new Set(['sash', 'pinstripes', 'side-panel', 'side-shards', 'flank-sweep', 'hem-band', 'chevron', 'shoulder-yoke', 'chest-band', 'paint-band', 'slash-strokes', 'side-symbols', 'side-stripes', 'symbol-row', 'custom-shape']);

/**
 * Boxes to repaint when a side is inpainted: lettering/logos, objects lying
 * over the jersey (shorts, the other view, hands, tags: `occluders`), plus
 * every structural graphic that is redrawn as a vector on top (side panels,
 * stripes, slash marks...), so the image never contains a second copy of them.
 */
export function inpaintMaskBoxes(view: Record<string, any> | undefined, options: { includeText?: boolean } = {}): NormalizedBox[] {
  if (!view) return [];
  const garment = toBox(view.garmentBox);
  // Extraction leaves lettering to the image model: a big smoothed box
  // around a name + number came back as a flat block.
  const text = options.includeText === false
    ? []
    : (Array.isArray(view.textBoxes) ? view.textBoxes : []).map((b: unknown) => toBox(b)).filter(Boolean) as NormalizedBox[];
  const occluders = (Array.isArray(view.occluders) ? view.occluders : []).map((b: unknown) => toBox(b)).filter(Boolean) as NormalizedBox[];
  // Side panels are masked by their measured width; a box drawn around a
  // left+right pair (or the whole body) would mask everything, so skip it.
  const structural = (Array.isArray(view.elements) ? view.elements : [])
    .filter((e: Record<string, any>) => {
      const type = String(e?.type || '').toLowerCase();
      return STRUCTURAL_TYPES.has(type) && type !== 'side-panel' && type !== 'side-shards' && type !== 'flank-sweep';
    })
    .map((e: Record<string, any>) => toBox(e?.bbox ?? e?.hints?.bbox))
    .filter((b): b is NormalizedBox => Boolean(b) && (!garment || (b!.width * b!.height) / (garment.width * garment.height) < 0.3));
  return [...text, ...occluders, ...structural];
}

/**
 * Generic routing, the same for every reference image. The vision model
 * decides per side whether there is artwork the vector library cannot draw
 * (illustration, camouflage, ornament...). Without artwork the whole side is
 * rebuilt as vectors, even when a geometric match is imperfect. With artwork
 * and a usable garment box, the whole panel is inpainted from the photo and
 * only the structural graphics (side panels, bands, sashes...) are redrawn as
 * vectors on top. Without a garment box, only the artwork area is generated.
 */
export function routeReferenceAnalysis(
  analysis: Record<string, any>,
  imageAspect = 1,
): Record<string, any> & { routing: Record<string, any> } {
  const out: Record<string, any> = JSON.parse(JSON.stringify(analysis || {}));
  const boxes = validGarmentBoxes(out, imageAspect);
  const routing: Record<string, any> = {};
  for (const side of ['front', 'back'] as const) {
    const view = out[side];
    if (!view || typeof view !== 'object') continue;
    const rawElements: Array<Record<string, any>> = Array.isArray(view.elements) ? view.elements : [];
    // Logos/crests the model listed as elements: mask their boxes too.
    const logoBoxes = rawElements.filter(isLogoElement).map((e) => e?.bbox ?? e?.hints?.bbox).filter(Boolean);
    if (logoBoxes.length) view.textBoxes = [...(Array.isArray(view.textBoxes) ? view.textBoxes : []), ...logoBoxes];
    // Drop logos/text, fix colors, merge left/right copies (same rules as the compiler).
    const normalized = normalizeSideElements(attachFlankWedges(rawElements), view);
    const isArtElement = (e: Record<string, any>) => String(e?.type || '').toLowerCase() === 'complex-artwork';
    const artElements = normalized.filter(isArtElement);
    const vectorElements = normalized.filter((e) => !isArtElement(e));

    // The vision model decides per side whether there is artwork the vector
    // library cannot draw. Imperfect geometric matches stay vector. Older
    // analyses without that verdict fall back to "a complex-artwork element exists".
    let verdict = view.artwork && typeof view.artwork === 'object' && typeof view.artwork.present === 'boolean' ? view.artwork : null;
    let present = verdict ? verdict.present === true : artElements.length > 0;
    // Textures the vision model listed as geometric that the vector library
    // can only caricature (ethnic ornament, multi-color shard camo, brush /
    // claw textures, dots visible only inside other shapes): image mode.
    const promoted = !present && boxes[side] ? complexPrintOf(vectorElements, view.baseColor) : null;
    if (promoted) {
      verdict = promoted;
      view.artwork = promoted;
      present = true;
    }
    if (!present) {
      view.elements = vectorElements;
      routing[side] = { mode: 'vector', ...(artElements.length ? { ignoredArtElements: artElements.map((e) => e?.description || e?.type) } : {}) };
      continue;
    }
    const description = String(verdict?.description || '').trim()
      || artElements.map((e) => e?.description || '').filter(Boolean).join('; ')
      || 'printed artwork';
    const colors = Array.from(new Set([
      ...(Array.isArray(verdict?.colors) ? verdict.colors : []),
      ...artElements.flatMap((e) => [e?.color, ...(Array.isArray(e?.hints?.colors) ? e.hints.colors : [])]),
    ].filter((c) => typeof c === 'string' && c.startsWith('#'))));
    const printKind = verdict?.printKind === 'repeat' || (!verdict && artElements.every((e) => e?.hints?.printKind === 'repeat')) ? 'repeat' : 'placement';
    const bbox = verdict?.bbox ?? artElements[0]?.bbox ?? artElements[0]?.hints?.bbox;
    const art = { type: 'complex-artwork', color: colors[0] || view.baseColor, description, bbox, hints: { printKind, colors, bbox, wholePrint: Boolean(boxes[side]) } };
    if (boxes[side]) {
      // The whole panel is inpainted from the photo, so the surface print
      // (gradients, dots, stripes...) is already in the image; only the
      // structural graphics are redrawn as vectors on top.
      // A promoted print already contains its claw marks / shapes.
      const structural = vectorElements.filter((e) => {
        const type = String(e?.type || '').toLowerCase();
        return STRUCTURAL_TYPES.has(type) && !(promoted && (type === 'slash-strokes' || type === 'custom-shape'));
      });
      view.elements = [art, ...structural];
      routing[side] = { mode: 'image', artwork: description, vectorElements: structural.map((e) => e?.type), ...(promoted ? { promotedFrom: promoted.from } : {}) };
    } else {
      view.elements = [art, ...vectorElements];
      routing[side] = { mode: 'mixed', artwork: description, reason: 'no usable garmentBox' };
    }
  }
  if (boxes.rejected.length) routing.rejectedGarmentBoxes = boxes.rejected;
  out.routing = routing;
  return out as Record<string, any> & { routing: Record<string, any> };
}

/** Surface textures a promoted print replaces. */
const TEXTURE_ELEMENT_TYPES = new Set(['geometric-mosaic', 'halftone', 'pinstripes', 'gradient-fade', 'slash-strokes', 'custom-shape']);
const COMPLEX_PRINT_WORDS = /(ethnic|tribal|folk|aztec|batik|songket|ikat|damask|filigree|paisley|baroque|arabesque|ornament|camo|camouflage|brush|grunge|paint(ed)? stroke|splatter|spray|distressed|marble|tie[- ]?dye|watercolou?r|claw|scratch|民族|迷彩|笔刷|花纹)/i;
const CLIPPED_TEXTURE = /\b(inside|within|filling|filled into|clipped to|layered (over|with))\b/i;
const SHARD_WORDS = /(shard|shatter|fragment|splinter|碎)/i;

function hexDistance(a: string, b: string): number {
  const v = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const [x, y] = [v(a), v(b)];
  return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
}

/**
 * A synthetic artwork verdict when the side's surface elements describe a
 * print the vector library cannot draw convincingly; null otherwise.
 */
export function complexPrintOf(elements: Array<Record<string, any>>, baseColor?: string): (Record<string, any> & { from: string[] }) | null {
  const textures = elements.filter((e) => TEXTURE_ELEMENT_TYPES.has(String(e?.type || '').toLowerCase()));
  const hits = textures.filter((e) => {
    const type = String(e?.type || '').toLowerCase();
    // Claw marks / single shapes are drawn as vectors; only surface textures decide.
    if (type === 'slash-strokes' || type === 'custom-shape') return false;
    const text = `${e?.description || ''}`;
    if (COMPLEX_PRINT_WORDS.test(text)) return true;
    if ((type === 'halftone' || type === 'geometric-mosaic') && CLIPPED_TEXTURE.test(text)) return true;
    if (type === 'geometric-mosaic' && SHARD_WORDS.test(text)) {
      // Shards in two or more colors that differ from the base: camouflage, not a tone-on-tone mosaic.
      const colors = [e?.color, ...(Array.isArray(e?.hints?.colors) ? e.hints.colors : [])]
        .filter((c): c is string => typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c));
      const distinct = colors.filter((c, i) => colors.findIndex((d) => hexDistance(c, d) < 40) === i)
        .filter((c) => !baseColor || !/^#[0-9a-f]{6}$/i.test(baseColor) || hexDistance(c, baseColor) >= 40);
      return distinct.length >= 2;
    }
    return false;
  });
  if (!hits.length) return null;
  const description = textures.map((e) => e?.description).filter(Boolean).join('; ').slice(0, 400);
  const colors = Array.from(new Set(textures.flatMap((e) => [e?.color, ...(Array.isArray(e?.hints?.colors) ? e.hints.colors : [])])
    .filter((c): c is string => typeof c === 'string' && c.startsWith('#'))));
  return {
    present: true,
    description,
    printKind: /(all[- ]?over|allover|repeat|entire|whole|across the (body|back|panel))/i.test(description) ? 'repeat' : 'placement',
    colors,
    from: hits.map((e) => String(e.type)),
  };
}

/** Relative luminance-ish lightness 0..1 of a hex color. */
function lightness(hex: string): number {
  const h = hex.replace('#', '');
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16) / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * Color instructions for a text-only artwork prompt. A bare color list lets
 * the model pick its own background (the burgundy damask came back black,
 * the red cloud print came back white), so name the base color of that side
 * and its share, then the motif colors with the palette's own role names.
 */
export function artworkColorPrompt(view: Record<string, any>, analysis: Record<string, any>, colors: unknown, description: string): string {
  const norm = (c: unknown) => (typeof c === 'string' && /^#?[0-9a-f]{3}([0-9a-f]{3})?$/i.test(c.trim()) ? `#${c.trim().replace('#', '').toUpperCase()}` : undefined);
  const palette: Array<{ hex?: string; name?: string; usage?: string }> = Array.isArray(analysis?.colorPalette) ? analysis.colorPalette : [];
  const label = (hex: string) => {
    const p = palette.find((e) => norm(e?.hex) === hex);
    const name = [p?.name, p?.usage].filter(Boolean).join(', ');
    return name ? `${hex} (${name.slice(0, 60)})` : hex;
  };
  const base = norm(view?.baseColor);
  const motif = Array.from(new Set((Array.isArray(colors) ? colors : []).map(norm).filter((c): c is string => Boolean(c) && c !== base)));
  if (!base) return motif.length ? `Colors: ${motif.map(label).join(', ')}.` : '';
  const toneOnTone = /tone[- ]on[- ]tone|同色|暗纹|subtle|faint/i.test(description)
    || (motif.length > 0 && motif.every((c) => Math.abs(lightness(c) - lightness(base)) < 0.12));
  const share = toneOnTone ? 85 : 60;
  const parts = [`The background and dominant color is ${label(base)}, filling about ${share}% of the canvas.`];
  if (motif.length) parts.push(`The motifs use ${motif.map(label).join(', ')}${toneOnTone ? ', only slightly darker or lighter than the background (subtle tone-on-tone, low contrast)' : ''}.`);
  parts.push(`Do not change the background to another color.`);
  return parts.join(' ');
}

/**
 * Hidden-hem line from the occluder boxes when the model left occluderTop
 * empty: a box that reaches the bottom of the garment and spans at least half
 * its width (shorts laid over the hem) hides everything below its top edge.
 */
export function hemOccluderTop(view: Record<string, any>, garment: NormalizedBox | undefined): number | undefined {
  if (!garment || !Array.isArray(view?.occluders)) return undefined;
  const bottom = garment.y + garment.height;
  let top: number | undefined;
  for (const raw of view.occluders) {
    const b = toBox(raw);
    if (!b) continue;
    const overlap = Math.min(b.x + b.width, garment.x + garment.width) - Math.max(b.x, garment.x);
    if (b.y + b.height >= bottom - 0.03 && overlap >= garment.width * 0.5 && b.y > garment.y) {
      top = top === undefined ? b.y : Math.min(top, b.y);
    }
  }
  return top;
}

/** Share of the garment width an occluder must span to hide the whole hem. */
const HEM_CUT_MIN_WIDTH = 0.6;

/**
 * Where to cut the crop because the hem is hidden. The vision model's
 * occluderTop is one height for the whole width; when its occluder boxes
 * only cover a corner (shorts lying over one side), cutting there would also
 * drop the visible print next to them. Then nothing is cut: the occluder
 * boxes are masked like lettering instead.
 */
export function hemCutTop(view: Record<string, any>, garment: NormalizedBox | undefined): number | undefined {
  const explicit = toUnit(view?.occluderTop);
  if (!garment) return explicit;
  const boxes = (Array.isArray(view?.occluders) ? view.occluders : [])
    .map((raw: unknown) => toBox(raw))
    .filter((b: NormalizedBox | undefined): b is NormalizedBox => Boolean(b))
    .filter((b: NormalizedBox) => b.y + b.height > garment.y + garment.height * 0.5);
  if (!boxes.length) return explicit ?? hemOccluderTop(view, garment);
  const widest = Math.max(...boxes.map((b: NormalizedBox) =>
    Math.min(b.x + b.width, garment.x + garment.width) - Math.max(b.x, garment.x)));
  if (widest < garment.width * HEM_CUT_MIN_WIDTH) return undefined;
  return explicit ?? hemOccluderTop(view, garment);
}

export function planReferenceArtwork(
  compiled: CompiledReference,
  analysis: Record<string, any>,
  maxJobs = Number(process.env.REFERENCE_ARTWORK_MAX) || 3,
  /** Reference image width / height, to judge garment boxes in pixels. */
  imageAspect = 1,
): ReferenceArtworkJob[] {
  const backVisible = analysis?.backVisible !== false;
  const items = compiled.unresolved.filter((u) => u.type === 'complex-artwork');
  const jobs: ReferenceArtworkJob[] = [];
  const garmentBoxes = validGarmentBoxes(analysis, imageAspect);

  for (const item of items) {
    const hints = (item.hints || {}) as Record<string, any>;
    const printKind = inferPrintKind(hints, item.description);
    const regionId = item.side === 'back' ? 'BACK_BODY' : 'FRONT_BODY';
    const view = (analysis?.[item.side] || {}) as Record<string, any>;
    const fullGarmentBox = garmentBoxes[item.side];

    // Front and back are generated separately by default: even "the same"
    // texture usually differs in scale/placement. REFERENCE_ARTWORK_SHARE=1 opts in.
    if (process.env.REFERENCE_ARTWORK_SHARE === '1') {
      const twin = jobs.find((j) => j.printKind === 'repeat' && printKind === 'repeat' && j.side !== item.side && similar(j.description, item.description));
      if (twin) {
        if (!twin.regionIds.includes(regionId)) twin.regionIds.push(regionId);
        continue;
      }
    }
    if (jobs.length >= maxJobs) break;

    // Same path for every kind of print: crop the whole garment view (keeps
    // the layout and scale of the print) and let the prompt unwrap it. Only
    // when no usable garment box exists, fall back to the element bbox.
    // Shorts/logos laid over the hem: crop above them and ask for an extension.
    const occluderTop = hemCutTop(view, fullGarmentBox);
    let garmentBox = fullGarmentBox;
    let visibleFraction: number | undefined;
    if (fullGarmentBox && occluderTop !== undefined) {
      const top = fullGarmentBox.y;
      const bottom = fullGarmentBox.y + fullGarmentBox.height;
      // Ignore an occluder that would leave less than 35% of the jersey (likely a bad reading).
      if (occluderTop > top + fullGarmentBox.height * 0.35 && occluderTop < bottom - 0.01) {
        garmentBox = { ...fullGarmentBox, height: occluderTop - 0.01 - top };
        visibleFraction = garmentBox.height / fullGarmentBox.height;
      }
    }
    const elementBox = toBox(hints.bbox);
    const chosen = garmentBox || elementBox;
    const cropSource: ReferenceArtworkJob['cropSource'] = !chosen ? 'none' : chosen === garmentBox ? 'garment' : 'element';
    const garmentMode = cropSource === 'garment';
    const placement = printKind === 'placement';
    const occluded = cropSource === 'garment' && visibleFraction !== undefined;
    // REFERENCE_FABRIC_TRIM=1 crops fabric only (no collar/armholes) instead.
    const trim = process.env.REFERENCE_FABRIC_TRIM === '1';
    const crop = garmentMode && chosen && trim ? fabricBoxOf(chosen, occluded) : chosen;
    const basePrompt = garmentMode
      ? (trim ? PLACEMENT_PRINT_PROMPT : GARMENT_PRINT_PROMPT)
      : placement ? PLACEMENT_PRINT_PROMPT : REPEAT_PRINT_PROMPT;
    const portrait = garmentMode || placement;
    jobs.push({
      id: `ref-art-${item.side}-${jobs.length + 1}`,
      side: item.side,
      regionIds: !backVisible && item.side === 'front' ? ['FRONT_BODY', 'BACK_BODY'] : [regionId],
      printKind,
      crop,
      cropSource,
      occluded,
      visibleFraction: visibleFraction ?? 1,
      inpaintPrompt: INPAINT_PRINT_PROMPT + descriptionPrompt(item.description) + (occluded ? ' The bottom part of the canvas was hidden in the photo: continue the same print down to the bottom edge.' : ''),
      // A whole-garment crop already maps onto the whole panel.
      panelBox: garmentMode ? FULL_PANEL : toBox(hints.panelBox) || FULL_PANEL,
      prompt: basePrompt + (garmentMode ? descriptionPrompt(item.description) : '') + (occluded ? occludedExtensionPrompt(visibleFraction) : ''),
      negativePrompt: garmentMode ? GARMENT_NEGATIVE : placement ? PLACEMENT_NEGATIVE : BASE_NEGATIVE,
      fallbackPrompt: `Full-bleed flat sublimation print texture covering the whole canvas edge to edge: ${item.description}. ${artworkColorPrompt(view, analysis, hints.colors ?? (item.color ? [item.color] : []), item.description)} Evenly lit, no text, no garment, no silhouette, no background.`,
      width: portrait ? 768 : 1024,
      height: portrait ? 1216 : 1024,
      description: item.description,
    });
  }
  return jobs;
}

