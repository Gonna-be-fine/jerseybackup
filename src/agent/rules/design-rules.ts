import type { JerseyDesignDocumentV2 } from '../schemas/jersey-design-document-v2.schema';
import { GRAPHIC_PRIMITIVES, TEXTURE_PRIMITIVES } from '../graphics/garment-graphics';

/**
 * Deterministic design rules for the V2 jersey document.
 *
 * Aesthetic judgement stays with the LLM, but measurable surface-design
 * properties (palette discipline, front/back continuity, clutter, invisible
 * layers) are checked in code. Typography is intentionally NOT checked here:
 * text sizing and placement are resolved by the Fabric frontend.
 * The validator is pure: no DI, no I/O, easy to unit test.
 */

export type DesignRuleSeverity = 'error' | 'warning';

export interface DesignRuleIssue {
  code: string;
  severity: DesignRuleSeverity;
  message: string;
  layerId?: string;
  regionId?: string;
  suggestion?: string;
}

export interface DesignRuleReport {
  score: number;
  passed: boolean;
  issues: DesignRuleIssue[];
}

export interface DesignRuleRegion {
  id: string;
  side?: string;
  fill?: string | null;
  bounds: { x: number; y: number; width: number; height: number } | null;
}

export interface DesignRuleBoundary {
  garmentRegions: DesignRuleRegion[];
}

type Rgb = { r: number; g: number; b: number };
type Overlay = JerseyDesignDocumentV2['layers']['overlays'][number];

const MAX_CHROMATIC_HUES = 3;
const MAX_OVERLAYS_PER_REGION = 4;
const MAX_TOTAL_SURFACE_LAYERS = 14;
const HUE_CLUSTER_DEGREES = 28;
const DEFAULT_BASE = '#FFFFFF';

// ---------------------------------------------------------------------------
// Color math
// ---------------------------------------------------------------------------

export function normalizeHex(value?: string | null): string | null {
  if (!value || typeof value !== 'string') return null;
  const match = value.trim().match(/^#?([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/);
  if (!match) return null;
  const raw = match[1].length === 3
    ? match[1].split('').map((c) => c + c).join('')
    : match[1];
  return `#${raw.toUpperCase()}`;
}

export function hexToRgb(hex: string): Rgb {
  const normalized = normalizeHex(hex) || DEFAULT_BASE;
  return {
    r: parseInt(normalized.slice(1, 3), 16),
    g: parseInt(normalized.slice(3, 5), 16),
    b: parseInt(normalized.slice(5, 7), 16),
  };
}

export function rgbToHex({ r, g, b }: Rgb): string {
  const part = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return `#${part(r)}${part(g)}${part(b)}`.toUpperCase();
}

export function relativeLuminance(hex: string): number {
  const { r, g, b } = hexToRgb(hex);
  const channel = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

export function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const [hi, lo] = la > lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

export function hexToHsl(hex: string): { h: number; s: number; l: number } {
  const { r, g, b } = hexToRgb(hex);
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h: number;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return { h: h * 60, s, l };
}

/** Blacks, whites, greys and very desaturated tones do not count as hues. */
export function isNeutral(hex: string): boolean {
  const { s, l } = hexToHsl(hex);
  return s < 0.15 || l < 0.1 || l > 0.94;
}

function hueDistance(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

function colorDistance(a: string, b: string): number {
  const x = hexToRgb(a);
  const y = hexToRgb(b);
  // "Redmean" approximation of perceptual distance.
  const rMean = (x.r + y.r) / 2;
  const dr = x.r - y.r;
  const dg = x.g - y.g;
  const db = x.b - y.b;
  return Math.sqrt((2 + rMean / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rMean) / 256) * db * db);
}

function blend(base: string, top: string, opacity: number): string {
  const a = hexToRgb(base);
  const b = hexToRgb(top);
  const o = Math.max(0, Math.min(1, opacity));
  return rgbToHex({ r: a.r * (1 - o) + b.r * o, g: a.g * (1 - o) + b.g * o, b: a.b * (1 - o) + b.b * o });
}

/** Group chromatic colors into hue families. */
export function clusterHues(colors: string[]): string[][] {
  const clusters: Array<{ hue: number; members: string[] }> = [];
  for (const color of colors) {
    if (isNeutral(color)) continue;
    const { h } = hexToHsl(color);
    const existing = clusters.find((c) => hueDistance(c.hue, h) <= HUE_CLUSTER_DEGREES);
    if (existing) {
      if (!existing.members.includes(color)) existing.members.push(color);
    } else {
      clusters.push({ hue: h, members: [color] });
    }
  }
  return clusters.map((c) => c.members);
}

// ---------------------------------------------------------------------------
// Validator
// ---------------------------------------------------------------------------

function regionBaseColor(doc: JerseyDesignDocumentV2, regionId: string, boundary: DesignRuleBoundary): string {
  return normalizeHex(doc.layers.colorControls[regionId])
    || normalizeHex(boundary.garmentRegions.find((r) => r.id === regionId)?.fill)
    || DEFAULT_BASE;
}

/** Garment surface colors only (base colors, overlays, patterns). Text is excluded. */
function collectSurfaceColors(doc: JerseyDesignDocumentV2): string[] {
  const colors: Array<string | null> = [];
  Object.values(doc.layers.colorControls).forEach((c) => colors.push(normalizeHex(c)));
  for (const overlay of doc.layers.overlays) {
    if ('fill' in overlay) colors.push(normalizeHex(overlay.fill));
    if ('stroke' in overlay && overlay.strokeWidth) colors.push(normalizeHex(overlay.stroke));
  }
  doc.layers.patterns.forEach((p) => colors.push(normalizeHex(p.patternColor)));
  return Array.from(new Set(colors.filter((c): c is string => Boolean(c))));
}

export function validateDesignDocumentV2(
  doc: JerseyDesignDocumentV2,
  boundary: DesignRuleBoundary,
): DesignRuleReport {
  const issues: DesignRuleIssue[] = [];
  const regionIds = new Set(boundary.garmentRegions.map((r) => r.id));
  // Parametric graphics generate several overlays; treat each graphic as one element.
  const graphics = doc.layers.graphics || [];
  const textureGroups = new Set(graphics.filter((g) => TEXTURE_PRIMITIVES.includes(g.primitive)).map((g) => g.id));
  const elementKey = (o: Overlay) => o.groupId || o.id;

  // 1. Body base colors must be set explicitly.
  for (const regionId of ['FRONT_BODY', 'BACK_BODY']) {
    if (regionIds.has(regionId) && !doc.layers.colorControls[regionId]) {
      issues.push({
        code: 'BASE_COLOR_MISSING',
        severity: 'warning',
        regionId,
        message: `${regionId} has no explicit base color; it will render with the template default.`,
        suggestion: `Call set_region_color for ${regionId} with a palette color.`,
      });
    }
  }

  // 2. Palette discipline.
  const used = collectSurfaceColors(doc);
  const hueFamilies = clusterHues(used);
  if (hueFamilies.length > MAX_CHROMATIC_HUES) {
    issues.push({
      code: 'PALETTE_TOO_MANY_HUES',
      severity: 'warning',
      message: `${hueFamilies.length} distinct hue families are used (${hueFamilies.map((f) => f[0]).join(', ')}); limit to ${MAX_CHROMATIC_HUES} plus neutrals.`,
      suggestion: 'Merge minor accents into the main palette colors.',
    });
  }
  const palette = (doc.visualDesignSystem?.palette || [])
    .map((p) => normalizeHex(p.color))
    .filter((c): c is string => Boolean(c));
  if (palette.length) {
    const offPalette = used.filter((c) => !isNeutral(c) && !palette.some((p) => colorDistance(p, c) < 90));
    if (offPalette.length) {
      issues.push({
        code: 'PALETTE_DRIFT',
        severity: 'warning',
        message: `Colors outside the visual design system palette: ${offPalette.join(', ')}.`,
        suggestion: 'Replace them with palette colors, or add them to the palette deliberately.',
      });
    }
  }

  // 3. Front/back continuity.
  const surfaceCount = (side: 'FRONT_BODY' | 'BACK_BODY') =>
    new Set(doc.layers.overlays.filter((o) => o.regionId === side).map(elementKey)).size +
    doc.layers.patterns.filter((p) => p.targetMode === 'all' || p.targetPartIds.includes(side)).length;
  const front = surfaceCount('FRONT_BODY');
  const back = surfaceCount('BACK_BODY');
  if ((front > 0 && back === 0) || (back > 0 && front === 0)) {
    issues.push({
      code: 'FRONT_BACK_DISCONNECTED',
      severity: 'warning',
      regionId: front > 0 ? 'BACK_BODY' : 'FRONT_BODY',
      message: `Only ${front > 0 ? 'FRONT_BODY' : 'BACK_BODY'} carries surface graphics; the other side shares no motif.`,
      suggestion: 'Echo the main motif on the other side (smaller, partial or mirrored) so both read as one garment.',
    });
  }

  // 4. Clutter.
  const perRegion = new Map<string, Set<string>>();
  doc.layers.overlays.forEach((o) => {
    if (!perRegion.has(o.regionId)) perRegion.set(o.regionId, new Set());
    perRegion.get(o.regionId)!.add(elementKey(o));
  });
  for (const [regionId, elements] of perRegion) {
    const count = elements.size;
    if (count > MAX_OVERLAYS_PER_REGION) {
      issues.push({
        code: 'REGION_CLUTTERED',
        severity: 'warning',
        regionId,
        message: `${regionId} has ${count} graphic elements; more than ${MAX_OVERLAYS_PER_REGION} usually looks busy.`,
        suggestion: 'Remove or merge secondary overlays.',
      });
    }
  }
  const totalLayers = new Set(doc.layers.overlays.map(elementKey)).size + doc.layers.patterns.length + doc.layers.decals.length;
  if (totalLayers > MAX_TOTAL_SURFACE_LAYERS) {
    issues.push({
      code: 'DESIGN_CLUTTERED',
      severity: 'warning',
      message: `${totalLayers} surface layers in total; strong jerseys usually need far fewer.`,
    });
  }

  // 5. Overlays that are practically invisible on their base.
  for (const overlay of doc.layers.overlays) {
    if (overlay.type !== 'shape' && overlay.type !== 'template-shape') continue;
    // Faint gradient steps / small dots are meant to be subtle.
    if (overlay.groupId && textureGroups.has(overlay.groupId)) continue;
    const base = regionBaseColor(doc, overlay.regionId, boundary);
    const visible = blend(base, overlay.fill, overlay.opacity ?? 1);
    if (contrastRatio(base, visible) < 1.05 && colorDistance(base, visible) < 18) {
      issues.push({
        code: 'OVERLAY_INVISIBLE',
        severity: 'warning',
        layerId: overlay.id,
        regionId: overlay.regionId,
        message: `Overlay "${overlay.id}" (${overlay.fill}) is nearly identical to its base ${base}.`,
        suggestion: 'Increase the tonal difference or remove the layer.',
      });
    }
  }

  const errors = issues.filter((i) => i.severity === 'error').length;
  const warnings = issues.length - errors;
  return {
    score: Math.max(0, 100 - errors * 15 - warnings * 5),
    passed: errors === 0,
    issues,
  };
}

/** Compact, model-friendly rendering of a report for repair prompts / tool output. */
export function formatDesignRuleIssues(report: DesignRuleReport): string {
  if (!report.issues.length) return 'All deterministic design rules passed.';
  return report.issues
    .map((i, index) => {
      const target = [i.layerId && `layer=${i.layerId}`, i.regionId && `region=${i.regionId}`].filter(Boolean).join(' ');
      return `${index + 1}. [${i.severity.toUpperCase()}] ${i.code}${target ? ` (${target})` : ''}: ${i.message}${i.suggestion ? ` Fix: ${i.suggestion}` : ''}`;
    })
    .join('\n');
}

const GRAPHIC_PRIMITIVE_SET = new Set<string>(GRAPHIC_PRIMITIVES as readonly string[]);

/**
 * Catches the exact gap found in production: the Agent's own closing
 * explanation names a graphic primitive — tagged "(primitive-name)" per the
 * prompt's instruction, e.g. "黑色斜带 (sash)" — that was never actually
 * created with add_graphic. Counting layers would falsely flag a genuinely
 * plain design; this only fires when the Agent's own words make a claim the
 * document doesn't back up. A design that names nothing extra is untouched.
 */
export function checkExplanationGraphicClaims(
  explanationText: string,
  document: JerseyDesignDocumentV2,
): DesignRuleIssue[] {
  if (!explanationText) return [];
  const claimed = new Set<string>();
  const pattern = /\(([a-z][a-z-]*)\)/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(explanationText))) {
    const candidate = match[1].toLowerCase();
    if (GRAPHIC_PRIMITIVE_SET.has(candidate)) claimed.add(candidate);
  }
  if (!claimed.size) return [];
  const actual = new Set<string>((document.layers.graphics || []).map((g) => g.primitive as string));
  return Array.from(claimed)
    .filter((primitive) => !actual.has(primitive))
    .map((primitive) => ({
      code: 'EXPLANATION_GRAPHIC_MISSING',
      severity: 'warning' as const,
      message: `The closing explanation names a "${primitive}" graphic in parentheses, but no add_graphic call with that primitive exists in the document.`,
      suggestion: `Call add_graphic with primitive "${primitive}" now to match what you described, or remove that sentence from the explanation if you changed your mind.`,
    }));
}

/** Issues worth spending one extra model repair pass on. */
export const REPAIRABLE_ISSUE_CODES = new Set([
  'PALETTE_TOO_MANY_HUES',
  'PALETTE_DRIFT',
  'FRONT_BACK_DISCONNECTED',
  'BASE_COLOR_MISSING',
  'REGION_CLUTTERED',
  'EXPLANATION_GRAPHIC_MISSING',
]);
