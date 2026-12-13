import type { CompiledReference } from './reference-compiler';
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
  'Recreate the printed graphic of this jersey panel as ONE flat sublimation artwork for a single garment panel. ' +
  'One continuous composition, not tiled, not split, not repeated, no duplicated panels, no vertical seam. ' +
  'Keep the same composition, focal point position, shapes, angles, density and colors as the photo. ' +
  'Remove wrinkles, folds, shadows, lighting, mesh texture, collar, armholes, side seams, logos, numbers and text, ' +
  'and fill the areas behind removed letters with the surrounding pattern. ' +
  'Even flat lighting, front-facing, the artwork fills the whole canvas edge to edge.';

const BASE_NEGATIVE = 'person, body, skin, arms, wrinkles, folds, shadows, perspective, garment outline, seams, collar, text, letters, numbers, logo, watermark, blurry';
const PLACEMENT_NEGATIVE = `${BASE_NEGATIVE}, tiled, repeated pattern, split image, two panels, diptych, vertical seam, mirrored halves, shorts, waistband, drawstring, hem band`;

/** Appended when the photo only shows the top of the panel (e.g. shorts cover the hem). */
export function occludedExtensionPrompt(visibleFraction?: number): string {
  const share = typeof visibleFraction === 'number' && visibleFraction > 0 && visibleFraction < 1
    ? `about the top ${Math.round(visibleFraction * 100)}%`
    : 'only the upper part';
  return ' The photo shows ' + share + ' of this panel; the rest was hidden behind another object. ' +
    'Place the visible composition at the top of the canvas and continue the same pattern, rays and colors naturally down to the bottom edge. ' +
    'Do not draw shorts, a waistband, a drawstring, a hem band or any object that covered the garment.';
}

const FULL_PANEL: NormalizedBox = { x: 0, y: 0, width: 1, height: 1 };

/** Accepts [x0,y0,x1,y1] or {x,y,width,height}, 0..1; returns a sane box or undefined. */
export function toBox(value: unknown): NormalizedBox | undefined {
  let box: NormalizedBox | undefined;
  if (Array.isArray(value) && value.length === 4 && value.every((v) => typeof v === 'number')) {
    const [x0, y0, x1, y1] = value as number[];
    box = { x: Math.min(x0, x1), y: Math.min(y0, y1), width: Math.abs(x1 - x0), height: Math.abs(y1 - y0) };
  } else if (value && typeof value === 'object') {
    const v = value as Record<string, unknown>;
    if (['x', 'y', 'width', 'height'].every((k) => typeof v[k] === 'number')) {
      box = { x: v.x as number, y: v.y as number, width: v.width as number, height: v.height as number };
    }
  }
  if (!box) return undefined;
  // Some models answer in percent.
  if (box.x > 1 || box.y > 1 || box.width > 1 || box.height > 1) {
    box = { x: box.x / 100, y: box.y / 100, width: box.width / 100, height: box.height / 100 };
  }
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

    // The same repeat texture on the back reuses the front artwork.
    const twin = jobs.find((j) => j.printKind === 'repeat' && printKind === 'repeat' && j.side !== item.side && similar(j.description, item.description));
    if (twin) {
      if (!twin.regionIds.includes(regionId)) twin.regionIds.push(regionId);
      continue;
    }
    if (jobs.length >= maxJobs) break;

    const placement = printKind === 'placement';
    // A placement print is ONE composition over the whole panel (radial burst,
    // mascot...). Feeding the model a small element bbox loses the composition
    // (a corner of a radial burst looks like parallel stripes), so crop the
    // whole garment view instead. Repeat textures keep the small clean swatch.
    const view = (analysis?.[item.side] || {}) as Record<string, any>;
    const fullGarmentBox = garmentBoxes[item.side];
    // Shorts/logos laid over the hem: crop above them and ask for an extension.
    const occluderTop = typeof view.occluderTop === 'number' ? (view.occluderTop > 1 ? view.occluderTop / 100 : view.occluderTop) : undefined;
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
    const crop = placement ? garmentBox || elementBox : elementBox || garmentBox;
    const cropSource: ReferenceArtworkJob['cropSource'] = !crop ? 'none' : crop === garmentBox ? 'garment' : 'element';
    const occluded = cropSource === 'garment' && visibleFraction !== undefined;
    const colors = Array.isArray(hints.colors) ? hints.colors.filter((c: unknown) => typeof c === 'string').join(', ') : item.color || '';
    jobs.push({
      id: `ref-art-${item.side}-${jobs.length + 1}`,
      side: item.side,
      regionIds: !backVisible && item.side === 'front' ? ['FRONT_BODY', 'BACK_BODY'] : [regionId],
      printKind,
      crop,
      cropSource,
      occluded,
      // A whole-garment crop already maps onto the whole panel.
      panelBox: cropSource === 'garment' ? FULL_PANEL : toBox(hints.panelBox) || FULL_PANEL,
      prompt: (placement ? PLACEMENT_PRINT_PROMPT : REPEAT_PRINT_PROMPT) + (occluded ? occludedExtensionPrompt(visibleFraction) : ''),
      negativePrompt: placement ? PLACEMENT_NEGATIVE : BASE_NEGATIVE,
      fallbackPrompt: placement
        ? `Flat sublimation artwork for one jersey panel, one continuous composition, not tiled: ${item.description}${colors ? `. Colors: ${colors}` : ''}. Evenly lit, no text, no garment.`
        : `Seamless flat textile print swatch: ${item.description}${colors ? `. Colors: ${colors}` : ''}. Evenly lit, fills the whole canvas, no text, no garment.`,
      width: placement ? 768 : 1024,
      height: placement ? 1216 : 1024,
      description: item.description,
    });
  }
  return jobs;
}
