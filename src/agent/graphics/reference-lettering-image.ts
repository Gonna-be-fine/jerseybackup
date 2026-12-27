import type { NormalizedBox } from '../../image-generation/image-edit.types';
import { validGarmentBoxes } from './reference-artwork';
import { normalizeHexColor } from './reference-compiler';
import type {
  JerseyLetteringImagePlan,
  JerseyTextCall,
  LetteringStyle,
} from './reference-lettering';

/**
 * Helpers for reproducing stylized / tilted reference lettering as a
 * transparent image layer: pick a keyable flat background, crop the reference
 * lettering, describe the edit and map the lettering bbox onto the panel.
 */

type Rgb = [number, number, number];

function toRgb(hex: string): Rgb {
  const h = hex.replace('#', '');
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16)) as Rgb;
}

function colorDistance(a: Rgb, b: Rgb): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

/**
 * Flat background candidates. White and black give clean anti-aliased edges
 * for dark or light lettering; the saturated keys are only chosen when the
 * lettering itself uses both white and black (fill + outline).
 */
const BACKGROUND_CANDIDATES = ['#FFFFFF', '#000000', '#00FF00', '#FF00FF', '#00FFFF', '#FFFF00'] as const;

/** Pick a flat background color far from both the letter fill and its outline. */
export function pickLetteringBackgroundColor(fill: string, stroke?: string): string {
  const colors = [fill, stroke]
    .filter((value): value is string => Boolean(value))
    .map((value) => toRgb(normalizeHexColor(value) || '#000000'))
    .filter((value) => value.every((n) => Number.isFinite(n)));
  if (!colors.length) return '#FFFFFF';
  let best: string = BACKGROUND_CANDIDATES[0];
  let bestScore = -1;
  for (const candidate of BACKGROUND_CANDIDATES) {
    const rgb = toRgb(candidate);
    const score = Math.min(...colors.map((color) => colorDistance(rgb, color)));
    if (score > bestScore + 0.5) {
      bestScore = score;
      best = candidate;
    }
  }
  return best;
}

function backgroundName(hex: string): string {
  switch (hex.toUpperCase()) {
    case '#FFFFFF':
      return 'pure white (#FFFFFF)';
    case '#000000':
      return 'pure black (#000000)';
    case '#00FF00':
      return 'pure bright green (#00FF00)';
    case '#FF00FF':
      return 'pure magenta (#FF00FF)';
    case '#00FFFF':
      return 'pure cyan (#00FFFF)';
    case '#FFFF00':
      return 'pure yellow (#FFFF00)';
    default:
      return hex;
  }
}

const STYLE_WORDS: Record<LetteringStyle, string> = {
  block: 'bold athletic block',
  script: 'brush script',
  serif: 'classic varsity serif',
};

/** Padded crop of the whole-image lettering box, clamped to the image. */
export function letteringCropBox(
  box: [number, number, number, number],
  padding = 0.18,
  minPadding = 0.015,
): NormalizedBox {
  const [x0, y0, x1, y1] = box;
  const width = x1 - x0;
  const height = y1 - y0;
  const padX = Math.max(minPadding, width * padding);
  const padY = Math.max(minPadding, height * padding);
  const x = Math.max(0, x0 - padX);
  const y = Math.max(0, y0 - padY);
  const right = Math.min(1, x1 + padX);
  const bottom = Math.min(1, y1 + padY);
  return { x, y, width: Math.max(0.01, right - x), height: Math.max(0.01, bottom - y) };
}

/** Output canvas size that matches the crop aspect ratio (longest side 1024). */
export function letteringOutputSize(
  crop: NormalizedBox,
  imageSize?: { width: number; height: number },
  longest = 1024,
): { width: number; height: number } {
  const aspect = imageSize && imageSize.width > 0 && imageSize.height > 0
    ? (crop.width * imageSize.width) / Math.max(1, crop.height * imageSize.height)
    : crop.width / Math.max(1e-6, crop.height);
  const safe = Number.isFinite(aspect) && aspect > 0 ? aspect : 1;
  let width: number;
  let height: number;
  if (safe >= 1) {
    width = longest;
    height = longest / safe;
  } else {
    height = longest;
    width = longest * safe;
  }
  const snap = (value: number) => Math.max(64, Math.min(longest, Math.round(value / 64) * 64));
  return { width: snap(width), height: snap(height) };
}

/** Prompt for reference-image editing: isolate only the lettering on a flat key color. */
export function buildLetteringEditPrompt(plan: JerseyLetteringImagePlan, background: string): string {
  const style = plan.style ? STYLE_WORDS[plan.style] : 'custom display';
  const outline = plan.stroke ? ` and outline/stroke color ${plan.stroke}` : '';
  const slant = Math.abs(plan.angle) >= 2
    ? ` Keep the lettering tilted ${Math.abs(plan.angle)} degrees, ${plan.angle > 0 ? 'rising toward the right' : 'falling toward the right'}, exactly as in the reference; do not straighten, level or rotate it.`
    : '';
  const curved = plan.curved ? ' Keep the letters curved / arched along the same arc as in the reference.' : '';
  const stacked = plan.stacked ? ' Keep the stacked multi-line layout exactly as in the reference.' : '';
  return [
    `This reference photo contains printed jersey lettering. Extract ONLY the lettering with the exact text "${plan.text}" and redraw it as one isolated graphic.`,
    `Reproduce the exact letter shapes, ${style} typography, letter case, spelling, proportions, fill color ${plan.fill}${outline}, plus every outline, drop shadow or decorative detail of the original lettering.`,
    `Do NOT retype it in a generic plain font and do NOT redesign the lettering.${slant}${curved}${stacked}`,
    `Place the lettering alone, centered and large with a small even margin, on a completely flat solid ${backgroundName(background)} background filling the whole canvas edge to edge.`,
    'Remove the jersey, fabric, folds, wrinkles, seams, surrounding graphics, logos, other text and the photo background. No garment, no silhouette, no mockup, no extra words or symbols.',
    'Clean flat vector-style lettering artwork with crisp edges, even lighting, no fabric texture, no perspective and no cast shadow on the background.',
  ].join(' ');
}

/** Description-only prompt for providers that cannot use the reference pixels. */
export function buildLetteringFallbackPrompt(plan: JerseyLetteringImagePlan, background: string): string {
  const style = plan.style ? STYLE_WORDS[plan.style] : 'custom display';
  const outline = plan.stroke ? ` with a ${plan.stroke} outline` : '';
  const slant = Math.abs(plan.angle) >= 2
    ? `, tilted ${Math.abs(plan.angle)} degrees ${plan.angle > 0 ? 'rising toward the right' : 'falling toward the right'}`
    : '';
  const curved = plan.curved ? ', letters following a curved arc' : '';
  const stacked = plan.stacked ? ', stacked multi-line layout' : '';
  return [
    `Isolated sportswear lettering graphic with the exact text "${plan.text}" in ${style} lettering, fill color ${plan.fill}${outline}${slant}${curved}${stacked}.`,
    `Only the lettering, centered and large with a small margin, on a flat solid ${backgroundName(background)} background filling the whole canvas edge to edge.`,
    'No garment, no fabric, no jersey, no silhouette, no mockup, no extra words, no logos, no border, flat vector-style artwork with crisp edges.',
  ].join(' ');
}

export const LETTERING_NEGATIVE =
  'jersey, shirt, clothing, fabric, folds, wrinkles, seams, hanger, person, body, mannequin, mockup, product photo, shadow, gradient background, frame, border, extra letters, extra words, misspelled text, watermark, blurry, low resolution';

const DEFAULT_POSITIONS: Record<JerseyTextCall['targetPathId'], NormalizedBox> = {
  TEAM_NAME: { x: 0.20, y: 0.20, width: 0.60, height: 0.14 },
  NUMBER_FRONT: { x: 0.32, y: 0.46, width: 0.36, height: 0.30 },
  PLAYER_NAME: { x: 0.24, y: 0.10, width: 0.52, height: 0.11 },
  NUMBER_BACK: { x: 0.30, y: 0.30, width: 0.40, height: 0.32 },
};

/** Fallback panel placement when no valid garmentBox exists. */
export function defaultLetteringPosition(targetPathId?: JerseyTextCall['targetPathId']): NormalizedBox {
  return { ...(DEFAULT_POSITIONS[targetPathId || 'TEAM_NAME'] || DEFAULT_POSITIONS.TEAM_NAME) };
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const round = (value: number) => Math.round(value * 10000) / 10000;

/**
 * Map the whole-image lettering bbox into region-normalized panel coordinates
 * using the view's garment box. Falls back to template-like defaults when the
 * garment box is missing or invalid, or the bbox lies outside it.
 */
export function letteringOverlayPosition(
  plan: JerseyLetteringImagePlan,
  analysis: Record<string, any>,
  imageAspect = 1,
): NormalizedBox {
  const fallback = defaultLetteringPosition(plan.targetPathIds[0]);
  const garment = validGarmentBoxes(analysis, imageAspect)[plan.side];
  if (!garment) return fallback;
  const [x0, y0, x1, y1] = plan.box;
  const letter = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
  const left = Math.max(letter.x, garment.x);
  const top = Math.max(letter.y, garment.y);
  const right = Math.min(letter.x + letter.width, garment.x + garment.width);
  const bottom = Math.min(letter.y + letter.height, garment.y + garment.height);
  if (right - left <= 0.005 || bottom - top <= 0.005) return fallback;
  const x = clamp((left - garment.x) / garment.width, 0, 0.99);
  const y = clamp((top - garment.y) / garment.height, 0, 0.99);
  const width = clamp((right - left) / garment.width, 0.02, Math.max(0.02, 1 - x));
  const height = clamp((bottom - top) / garment.height, 0.02, Math.max(0.02, 1 - y));
  return {
    x: round(x),
    y: round(y),
    width: round(width),
    height: round(height),
  };
}

const FONT_BY_STYLE: Record<LetteringStyle, string> = {
  block: 'American Captain',
  script: 'Marguerite',
  serif: 'Athletic',
};

const FALLBACK_TEXT_LAYOUT: Record<JerseyTextCall['targetPathId'], { y: number; fontSize: number }> = {
  TEAM_NAME: { y: 0.30, fontSize: 42 },
  NUMBER_FRONT: { y: 0.58, fontSize: 96 },
  PLAYER_NAME: { y: 0.18, fontSize: 34 },
  NUMBER_BACK: { y: 0.44, fontSize: 104 },
};

/**
 * Editable fixed-font fallback layer for reference lettering that could not
 * be generated as an image (image generation disabled, failed or filtered).
 */
export function buildFallbackJerseyText(call: JerseyTextCall): Record<string, any> {
  const layout = FALLBACK_TEXT_LAYOUT[call.targetPathId];
  return {
    id: `ref-text-${call.targetPathId.toLowerCase().replace(/_/g, '-')}`,
    text: call.text,
    targetPathId: call.targetPathId,
    targetRegion: call.targetRegion,
    x: 0.5,
    y: layout.y,
    fill: call.fill,
    fontFamily: call.style ? FONT_BY_STYLE[call.style] : FONT_BY_STYLE.block,
    fontSize: layout.fontSize,
    ...(call.stroke ? { stroke: call.stroke, strokeWidth: call.strokeWidth ?? 3 } : {}),
    isCurved: false,
    curveValue: 0,
  };
}
