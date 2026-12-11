import type { JerseyDesignDocumentV2 } from '../schemas/jersey-design-document-v2.schema';

/**
 * Deterministic design rules for the V2 jersey document.
 *
 * Aesthetic judgement stays with the LLM, but things that can be measured
 * (contrast, palette discipline, text safe zones, front/back balance, clutter)
 * are checked in code. The validator is pure: no DI, no I/O, easy to unit test.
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

export interface DesignRuleFix {
  code: string;
  layerId: string;
  description: string;
}

export interface DesignRuleReport {
  score: number;
  passed: boolean;
  issues: DesignRuleIssue[];
  fixes: DesignRuleFix[];
}

export interface DesignRuleRegion {
  id: string;
  side?: string;
  fill?: string | null;
  bounds: { x: number; y: number; width: number; height: number } | null;
}

export interface DesignRuleBoundary {
  garmentRegions: DesignRuleRegion[];
  /** Decal slots in root SVG coordinates (from get_jersey_boundary). */
  imageSlots?: Array<{ id: string; bounds: { x: number; y: number; width: number; height: number } }>;
}

export interface DesignRuleOptions {
  requiredTexts?: string[];
}

type Rgb = { r: number; g: number; b: number };
type Rect = { x: number; y: number; width: number; height: number };
type Overlay = JerseyDesignDocumentV2['layers']['overlays'][number];
type TextLayer = JerseyDesignDocumentV2['layers']['texts'][number];

/** Minimum contrast for large athletic numerals/names (WCAG large text). */
export const MIN_TEXT_CONTRAST = 3;
/** Comfortable contrast; below this is reported as a warning. */
export const GOOD_TEXT_CONTRAST = 4.5;
const MAX_CHROMATIC_HUES = 3;
const MAX_OVERLAYS_PER_REGION = 4;
const MAX_TOTAL_SURFACE_LAYERS = 14;
const HUE_CLUSTER_DEGREES = 28;
const DEFAULT_BASE = '#FFFFFF';
const NEUTRAL_DARK = '#111111';
const NEUTRAL_LIGHT = '#FFFFFF';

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
// Geometry helpers (region-normalized coordinates, 0..1)
// ---------------------------------------------------------------------------

function pointInPolygon(x: number, y: number, polygon: Array<{ x: number; y: number }>): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i].x;
    const yi = polygon[i].y;
    const xj = polygon[j].x;
    const yj = polygon[j].y;
    const intersect = (yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi || 1e-9) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function pointInRect(x: number, y: number, rect: Rect): boolean {
  return x >= rect.x && x <= rect.x + rect.width && y >= rect.y && y <= rect.y + rect.height;
}

/** Shape points are local to overlay.position; convert them to region space. */
function overlayPolygon(overlay: Overlay): Array<{ x: number; y: number }> | null {
  if (overlay.type !== 'shape' || !overlay.points?.length) return null;
  return overlay.points.map((p) => ({
    x: overlay.position.x + p.x * overlay.position.width,
    y: overlay.position.y + p.y * overlay.position.height,
  }));
}

/** Does the overlay cover this region-normalized point? `null` = unknown pixel content. */
function overlayCovers(overlay: Overlay, x: number, y: number): 'solid' | 'artwork' | false {
  if (!pointInRect(x, y, overlay.position)) return false;
  if (overlay.type === 'shape') {
    const polygon = overlayPolygon(overlay);
    if (polygon) return pointInPolygon(x, y, polygon) ? 'solid' : false;
    return 'solid';
  }
  if (overlay.type === 'template-shape') return false; // Reused template path; actual coverage unknown.
  return 'artwork';
}

function textRegionId(text: TextLayer): 'FRONT_BODY' | 'BACK_BODY' {
  if (text.targetRegion) return text.targetRegion;
  return ['PLAYER_NAME', 'NUMBER_BACK'].includes(text.targetPathId) ? 'BACK_BODY' : 'FRONT_BODY';
}

/** Rough text box: athletic block fonts are ~0.6em wide per glyph. */
function estimateTextBox(text: TextLayer, region?: DesignRuleRegion): Rect | null {
  if (!region?.bounds || typeof text.x !== 'number' || typeof text.y !== 'number') return null;
  const glyphs = Math.max(1, [...text.text].length);
  const spacing = (text.charSpacing || 0) / 1000;
  const widthUnits = glyphs * text.fontSize * (0.6 + spacing);
  const heightUnits = text.fontSize * 0.9;
  const width = widthUnits / region.bounds.width;
  const height = heightUnits / region.bounds.height;
  return { x: text.x - width / 2, y: text.y - height / 2, width, height };
}

function sampleRect(rect: Rect, cols = 5, rows = 3): Array<{ x: number; y: number }> {
  const points: Array<{ x: number; y: number }> = [];
  for (let c = 0; c < cols; c += 1) {
    for (let r = 0; r < rows; r += 1) {
      points.push({
        x: rect.x + (rect.width * (c + 0.5)) / cols,
        y: rect.y + (rect.height * (r + 0.5)) / rows,
      });
    }
  }
  return points;
}

// ---------------------------------------------------------------------------
// Background resolution
// ---------------------------------------------------------------------------

function regionBaseColor(doc: JerseyDesignDocumentV2, regionId: string, boundary: DesignRuleBoundary): string {
  return normalizeHex(doc.layers.colorControls[regionId])
    || normalizeHex(boundary.garmentRegions.find((r) => r.id === regionId)?.fill)
    || DEFAULT_BASE;
}

/**
 * Composite the solid layers under a point. Image/SVG artwork has unknown
 * pixels, so it is reported instead of guessed.
 */
function backgroundAt(
  doc: JerseyDesignDocumentV2,
  boundary: DesignRuleBoundary,
  regionId: string,
  x: number,
  y: number,
): { color: string; overArtworkLayerId?: string } {
  let color = regionBaseColor(doc, regionId, boundary);
  let overArtworkLayerId: string | undefined;
  const stack = doc.layers.overlays
    .filter((o) => o.regionId === regionId)
    .sort((a, b) => (a.zIndex ?? 0) - (b.zIndex ?? 0));
  for (const overlay of stack) {
    const covers = overlayCovers(overlay, x, y);
    if (covers === 'solid' && 'fill' in overlay) {
      color = blend(color, overlay.fill, overlay.opacity ?? 1);
    } else if (covers === 'artwork' && (overlay.opacity ?? 1) > 0.35) {
      overArtworkLayerId = overlay.id;
    }
  }
  return { color, overArtworkLayerId };
}

function effectiveTextContrast(text: TextLayer, background: string): number {
  const fill = normalizeHex(text.fill) || NEUTRAL_DARK;
  const fillContrast = contrastRatio(fill, background);
  const stroke = normalizeHex(text.stroke);
  if (stroke && (text.strokeWidth || 0) >= Math.max(2, text.fontSize * 0.03)) {
    return Math.max(fillContrast, contrastRatio(stroke, background));
  }
  return fillContrast;
}

// ---------------------------------------------------------------------------
// Validator
// ---------------------------------------------------------------------------

function collectUsedColors(doc: JerseyDesignDocumentV2): string[] {
  const colors: Array<string | null> = [];
  Object.values(doc.layers.colorControls).forEach((c) => colors.push(normalizeHex(c)));
  for (const overlay of doc.layers.overlays) {
    if ('fill' in overlay) colors.push(normalizeHex(overlay.fill));
    if ('stroke' in overlay && overlay.strokeWidth) colors.push(normalizeHex(overlay.stroke));
  }
  for (const text of doc.layers.texts) {
    colors.push(normalizeHex(text.fill));
    if (text.strokeWidth) colors.push(normalizeHex(text.stroke));
  }
  doc.layers.patterns.forEach((p) => colors.push(normalizeHex(p.patternColor)));
  return Array.from(new Set(colors.filter((c): c is string => Boolean(c))));
}

export function validateDesignDocumentV2(
  doc: JerseyDesignDocumentV2,
  boundary: DesignRuleBoundary,
  options: DesignRuleOptions = {},
): DesignRuleReport {
  const issues: DesignRuleIssue[] = [];
  const regionsById = new Map(boundary.garmentRegions.map((r) => [r.id, r]));
  // Parametric graphics generate several overlays; treat each graphic as one element.
  const graphics = doc.layers.graphics || [];
  const textureGroups = new Set(graphics.filter((g) => g.primitive === 'pinstripes').map((g) => g.id));
  const elementKey = (o: Overlay) => o.groupId || o.id;

  // 1. Body base colors must be set explicitly.
  for (const regionId of ['FRONT_BODY', 'BACK_BODY']) {
    if (regionsById.has(regionId) && !doc.layers.colorControls[regionId]) {
      issues.push({
        code: 'BASE_COLOR_MISSING',
        severity: 'warning',
        regionId,
        message: `${regionId} has no explicit base color; it will render with the template default.`,
        suggestion: `Call set_region_color for ${regionId} with a palette color.`,
      });
    }
  }

  // 2. Required texts.
  for (const required of options.requiredTexts || []) {
    const wanted = required.trim();
    if (!wanted) continue;
    const found = doc.layers.texts.some((t) => t.text.trim() === wanted || t.text.includes(wanted));
    if (!found) {
      issues.push({
        code: 'REQUIRED_TEXT_MISSING',
        severity: 'error',
        message: `Required customer text "${wanted}" is not on the jersey.`,
        suggestion: 'Add it with add_text (usually TEAM_NAME on FRONT_BODY), preserving the exact characters.',
      });
    }
  }

  // 3. Text legibility, safe zones and bounds.
  for (const text of doc.layers.texts) {
    const regionId = textRegionId(text);
    const region = regionsById.get(regionId);
    const layerId = text.id;
    if (typeof text.x !== 'number' || typeof text.y !== 'number') {
      issues.push({
        code: 'TEXT_POSITION_MISSING',
        severity: 'warning',
        layerId,
        regionId,
        message: `Text "${text.text}" has no x/y; placement falls back to the template path.`,
      });
      continue;
    }

    const box = estimateTextBox(text, region);
    const samples = box ? sampleRect(box) : [{ x: text.x, y: text.y }];

    // Contrast: judge the worst sampled point.
    let worst = Infinity;
    let worstBackground = DEFAULT_BASE;
    let artworkLayerId: string | undefined;
    for (const point of samples) {
      const bg = backgroundAt(doc, boundary, regionId, point.x, point.y);
      if (bg.overArtworkLayerId) artworkLayerId = bg.overArtworkLayerId;
      const ratio = effectiveTextContrast(text, bg.color);
      if (ratio < worst) {
        worst = ratio;
        worstBackground = bg.color;
      }
    }
    if (worst < MIN_TEXT_CONTRAST) {
      issues.push({
        code: 'TEXT_LOW_CONTRAST',
        severity: 'error',
        layerId,
        regionId,
        message: `Text "${text.text}" (${text.fill}) on ${worstBackground} has contrast ${worst.toFixed(2)}:1, below ${MIN_TEXT_CONTRAST}:1.`,
        suggestion: 'Change the text fill to a high-contrast palette color or add a contrasting stroke.',
      });
    } else if (worst < GOOD_TEXT_CONTRAST && ['PLAYER_NAME', 'TEAM_NAME'].includes(text.targetPathId)) {
      issues.push({
        code: 'TEXT_WEAK_CONTRAST',
        severity: 'warning',
        layerId,
        regionId,
        message: `Text "${text.text}" contrast is ${worst.toFixed(2)}:1; ${GOOD_TEXT_CONTRAST}:1 reads better at distance.`,
      });
    }
    if (artworkLayerId) {
      issues.push({
        code: 'TEXT_OVER_ARTWORK',
        severity: 'warning',
        layerId,
        regionId,
        message: `Text "${text.text}" sits on image artwork "${artworkLayerId}"; legibility cannot be guaranteed.`,
        suggestion: 'Move the artwork away from the text zone, lower its opacity, or give the text a stroke.',
      });
    }

    // Safe zone: a solid graphic partially covering the text box means a
    // sash/stripe edge cuts through the letters.
    if (box) {
      for (const overlay of doc.layers.overlays) {
        if (overlay.regionId !== regionId || overlay.type !== 'shape' || (overlay.opacity ?? 1) < 0.35) continue;
        // Thin pinstripes under a number are a deliberate texture, judged by contrast instead.
        if (overlay.groupId && textureGroups.has(overlay.groupId)) continue;
        const covered = samples.filter((p) => overlayCovers(overlay, p.x, p.y) === 'solid').length;
        const ratio = covered / samples.length;
        if (ratio > 0.1 && ratio < 0.9) {
          issues.push({
            code: 'TEXT_CROSSED_BY_GRAPHIC',
            severity: 'warning',
            layerId,
            regionId,
            message: `The edge of overlay "${overlay.id}" cuts through text "${text.text}" (${Math.round(ratio * 100)}% covered).`,
            suggestion: 'Keep graphic edges out of the name/number zone: move the overlay or the text.',
          });
        }
      }
      if (box.x < -0.02 || box.y < -0.02 || box.x + box.width > 1.02 || box.y + box.height > 1.02) {
        issues.push({
          code: 'TEXT_OUT_OF_REGION',
          severity: 'warning',
          layerId,
          regionId,
          message: `Text "${text.text}" (fontSize ${text.fontSize}) likely overflows ${regionId}.`,
          suggestion: 'Reduce fontSize or move the center point inward.',
        });
      }
    }
  }

  // 3b. Crests/decals must not sit on top of names or numbers.
  for (const decal of doc.layers.decals) {
    const slot = boundary.imageSlots?.find((s) => s.id === decal.targetSlotId);
    if (!slot) continue;
    const scale = Math.max(0.1, Math.min(1, decal.scale ?? 1));
    const cx = slot.bounds.x + slot.bounds.width / 2;
    const cy = slot.bounds.y + slot.bounds.height / 2;
    const decalRect = {
      x: cx - (slot.bounds.width * scale) / 2,
      y: cy - (slot.bounds.height * scale) / 2,
      width: slot.bounds.width * scale,
      height: slot.bounds.height * scale,
    };
    for (const text of doc.layers.texts) {
      const region = regionsById.get(textRegionId(text));
      const box = estimateTextBox(text, region);
      if (!box || !region?.bounds) continue;
      const rootBox = {
        x: region.bounds.x + box.x * region.bounds.width,
        y: region.bounds.y + box.y * region.bounds.height,
        width: box.width * region.bounds.width,
        height: box.height * region.bounds.height,
      };
      const ix = Math.max(0, Math.min(rootBox.x + rootBox.width, decalRect.x + decalRect.width) - Math.max(rootBox.x, decalRect.x));
      const iy = Math.max(0, Math.min(rootBox.y + rootBox.height, decalRect.y + decalRect.height) - Math.max(rootBox.y, decalRect.y));
      const overlap = (ix * iy) / Math.max(1, rootBox.width * rootBox.height);
      if (overlap > 0.15) {
        issues.push({
          code: 'DECAL_OVER_TEXT',
          severity: 'warning',
          layerId: decal.id,
          message: `Decal "${decal.id || decal.role}" in slot ${decal.targetSlotId} overlaps text "${text.text}" (${Math.round(overlap * 100)}% of the text).`,
          suggestion: 'Move the text (y) away from the slot, choose another slot such as LOGO_TOP_LEFT/LOGO_TOP_RIGHT, or remove the decal.',
        });
      }
    }
  }

  // 4. Front/back number color consistency.
  const numberFills = doc.layers.texts
    .filter((t) => t.targetPathId === 'NUMBER_FRONT' || t.targetPathId === 'NUMBER_BACK')
    .map((t) => normalizeHex(t.fill))
    .filter((c): c is string => Boolean(c));
  if (new Set(numberFills).size > 1) {
    issues.push({
      code: 'NUMBER_COLOR_INCONSISTENT',
      severity: 'warning',
      message: `Front and back numbers use different colors (${Array.from(new Set(numberFills)).join(', ')}).`,
      suggestion: 'Use one numeral color (optionally with a stroke) on both sides.',
    });
  }

  // 5. Palette discipline.
  const used = collectUsedColors(doc);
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

  // 6. Front/back balance.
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

  // 7. Clutter.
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

  // 8. Overlays that are practically invisible on their base.
  for (const overlay of doc.layers.overlays) {
    if (overlay.type !== 'shape' && overlay.type !== 'template-shape') continue;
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
    fixes: [],
  };
}

// ---------------------------------------------------------------------------
// Deterministic auto-fix (only safe, local changes; never moves geometry)
// ---------------------------------------------------------------------------

export function autoFixDesignDocumentV2(
  doc: JerseyDesignDocumentV2,
  boundary: DesignRuleBoundary,
): { document: JerseyDesignDocumentV2; fixes: DesignRuleFix[] } {
  const next: JerseyDesignDocumentV2 = JSON.parse(JSON.stringify(doc));
  const fixes: DesignRuleFix[] = [];
  const regionsById = new Map(boundary.garmentRegions.map((r) => [r.id, r]));
  const palette = (next.visualDesignSystem?.palette || [])
    .map((p) => normalizeHex(p.color))
    .filter((c): c is string => Boolean(c));
  const candidates = Array.from(new Set([...palette, NEUTRAL_LIGHT, NEUTRAL_DARK]));

  next.layers.texts = next.layers.texts.map((text) => {
    if (typeof text.x !== 'number' || typeof text.y !== 'number') return text;
    const regionId = textRegionId(text);
    const box = estimateTextBox(text, regionsById.get(regionId));
    const samples = box ? sampleRect(box) : [{ x: text.x, y: text.y }];
    const backgrounds = samples.map((p) => backgroundAt(next, boundary, regionId, p.x, p.y));
    const overArtwork = backgrounds.some((b) => b.overArtworkLayerId);
    const worstAgainst = (color: string) => Math.min(...backgrounds.map((b) => contrastRatio(color, b.color)));
    const current = Math.min(...backgrounds.map((b) => effectiveTextContrast(text, b.color)));

    if (current >= MIN_TEXT_CONTRAST && !overArtwork) return text;
    const id = text.id || text.targetPathId;

    // Prefer recoloring to a palette color that already passes.
    if (current < MIN_TEXT_CONTRAST) {
      const ranked = candidates
        .map((color) => ({ color, ratio: worstAgainst(color) }))
        .sort((a, b) => b.ratio - a.ratio);
      const paletteHit = ranked.find((c) => palette.includes(c.color) && c.ratio >= GOOD_TEXT_CONTRAST);
      const best = paletteHit || ranked[0];
      if (best && best.ratio >= MIN_TEXT_CONTRAST) {
        fixes.push({
          code: 'TEXT_LOW_CONTRAST',
          layerId: id,
          description: `Text fill ${text.fill} → ${best.color} (contrast ${best.ratio.toFixed(2)}:1).`,
        });
        return { ...text, fill: best.color };
      }
    }

    // Otherwise (or over artwork) add a contrasting outline.
    const fill = normalizeHex(text.fill) || NEUTRAL_DARK;
    const stroke = contrastRatio(fill, NEUTRAL_DARK) >= contrastRatio(fill, NEUTRAL_LIGHT) ? NEUTRAL_DARK : NEUTRAL_LIGHT;
    const strokeWidth = Math.min(30, Math.max(text.strokeWidth || 0, Math.round(text.fontSize * 0.06), 2));
    if (normalizeHex(text.stroke) === stroke && (text.strokeWidth || 0) >= strokeWidth) return text;
    fixes.push({
      code: overArtwork ? 'TEXT_OVER_ARTWORK' : 'TEXT_LOW_CONTRAST',
      layerId: id,
      description: `Added ${stroke} outline (${strokeWidth}) to text "${text.text}".`,
    });
    return { ...text, stroke, strokeWidth };
  });

  return { document: next, fixes };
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

/** Issues worth spending one extra model repair pass on. */
export const REPAIRABLE_ISSUE_CODES = new Set([
  'REQUIRED_TEXT_MISSING',
  'TEXT_LOW_CONTRAST',
  'TEXT_CROSSED_BY_GRAPHIC',
  'TEXT_OUT_OF_REGION',
  'PALETTE_TOO_MANY_HUES',
  'PALETTE_DRIFT',
  'FRONT_BACK_DISCONNECTED',
  'BASE_COLOR_MISSING',
  'REGION_CLUTTERED',
  'DECAL_OVER_TEXT',
]);
