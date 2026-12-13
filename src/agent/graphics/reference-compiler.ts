import { GraphicSpecSchema, GRAPHIC_ANCHORS, mirrorGraphicSpec, type GraphicSpec } from './garment-graphics';
import { toBox } from './reference-artwork';

/**
 * Deterministic compiler: vision analysis of a reference image -> exact
 * region colors and add_graphic specs. Keeping this in code (instead of
 * letting the Agent reinterpret free text) is what makes "build it like this
 * picture" reproducible.
 */

export interface CompiledReference {
  colors: Record<string, string>;
  graphics: GraphicSpec[];
  /** Elements the library cannot express; passed to the Agent as free text. */
  unresolved: Array<{ side: 'front' | 'back'; type: string; color?: string; description: string; hints?: Record<string, unknown> }>;
  notes: string[];
}

type AnyRecord = Record<string, any>;

export function normalizeHexColor(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const m = value.trim().match(/^#?([0-9a-fA-F]{6}|[0-9a-fA-F]{3})$/);
  if (!m) return undefined;
  const hex = m[1].length === 3 ? m[1].split('').map((c) => c + c).join('') : m[1];
  return `#${hex.toUpperCase()}`;
}

const WIDTH = { narrow: 0.08, medium: 0.14, wide: 0.22 } as const;
const CHEVRON_Y = { 'upper-chest': 0.35, mid: 0.55, lower: 0.75 } as const;
const DENSITY_COLUMNS = { sparse: 8, medium: 11, dense: 15 } as const;
const COVERAGE_EXTENT: Record<string, number> = { full: 1, most: 0.8, half: 0.5, partial: 0.3 };
const EDGES = ['top', 'bottom', 'left', 'right'] as const;
const CHEST_BAND_Y: Record<string, number> = { 'upper-chest': 0.3, chest: 0.4, mid: 0.5 };
const SLASH_LENGTH: Record<string, number> = { short: 0.18, medium: 0.3, long: 0.45 };
const SYMBOL_SIZE: Record<string, number> = { small: 0.05, medium: 0.08, large: 0.14, huge: 0.24 };

const NAMED_COLORS: Record<string, string> = {
  gold: '#D4AF37', golden: '#D4AF37', silver: '#C0C0C0', white: '#FFFFFF', black: '#111111',
  red: '#C8102E', navy: '#1D2A4D', blue: '#1D4ED8', yellow: '#F2C94C', orange: '#F26B1D', green: '#1E7B3A', purple: '#5B2A86',
};

/** Color name mentioned after outline/border words, e.g. "outlined in gold". */
function namedColorIn(text: string): string | undefined {
  const m = /(outline[ds]?|border(?:ed)?|stroke[ds]?)\s+(?:in|with)?\s*([a-z]+)/.exec(text);
  return (m && NAMED_COLORS[m[2]]) || undefined;
}

function looksLikeSideSymbol(element: AnyRecord): boolean {
  const text = `${element.description || ''} ${JSON.stringify(element.hints || {})}`.toLowerCase();
  return /(star|bolt|lightning|星|闪电)/.test(text) && /(side|flank|seam|rib|panel|侧)/.test(text);
}

function looksLikeCurvedFlank(element: AnyRecord): boolean {
  const text = `${element.description || ''}`.toLowerCase();
  return /(curv|arc|swoosh|sweep|弧|曲)/.test(text) && /(flank|side|seam|armpit to|侧)/.test(text);
}

function looksLikeCurvedSash(element: AnyRecord): boolean {
  const text = `${element.description || ''}`.toLowerCase();
  if (/(horizontal|across the (upper )?chest|chest band|横)/.test(text)) return false;
  const crosses = /(left|right)[^.;]*\b(to|toward|towards|down to)\b[^.;]*(left|right|cent(er|re))/.exec(text);
  const crossesSides = crosses ? crosses[1] !== crosses[3] : false;
  return /(curv|swoosh|swoop|sweep|\barc\b|弧|曲)/.test(text)
    && /(band|stripe|ribbon|sash|swoosh|条|带)/.test(text)
    && (crossesSides || /(across the body|diagonal|穿过|斜)/.test(text));
}
const SLASH_WIDTH: Record<string, number> = { thin: 0.018, medium: 0.03, thick: 0.05 };
const BAND_HEIGHT: Record<string, number> = { thin: 0.03, narrow: 0.03, medium: 0.045, wide: 0.07 };
const MOSAIC_COLUMNS = { large: 5, medium: 7, small: 10 } as const;
const MOSAIC_ASPECT = { tall: 1.7, regular: 1, wide: 0.7 } as const;
const MOSAIC_OVERLAP = { none: 0, slight: 0.15, heavy: 0.45 } as const;
const MOSAIC_JITTER = { uniform: 0, varied: 0.25, random: 0.5 } as const;
const MOSAIC_OPACITY = { opaque: 1, translucent: 0.4, 'very-translucent': 0.2 } as const;
/** Side panels are much narrower than sashes (fraction of the body width). */
const SIDE_PANEL_WIDTH = { narrow: 0.05, medium: 0.08, wide: 0.13 } as const;
/** shoulder-yoke lower edge, fraction of region height. */
const YOKE_DEPTH = { shoulder: 0.12, 'upper-chest': 0.22, chest: 0.32, armpit: 0.4 } as const;
/** sash bow, fraction of region width at mid-curve. */
const SASH_CURVE = { none: 0, slight: 0.06, medium: 0.12, strong: 0.2 } as const;

function looksLikeChestBand(element: AnyRecord): boolean {
  const text = `${element.description || ''} ${JSON.stringify(element.hints || {})}`.toLowerCase();
  return /(band|stripe|panel|条|带)/.test(text) && /(chest|across|horizontal|arch|arc|胸|横)/.test(text);
}

const pick = <T extends Record<string, unknown>>(table: T, key: unknown, fallback: T[keyof T]): T[keyof T] =>
  (typeof key === 'string' && key.trim().toLowerCase() in table ? table[key.trim().toLowerCase() as keyof T] : fallback);
const anchor = (value: unknown, fallback: (typeof GRAPHIC_ANCHORS)[number]) =>
  (typeof value === 'string' && (GRAPHIC_ANCHORS as readonly string[]).includes(value) ? value : fallback) as (typeof GRAPHIC_ANCHORS)[number];
const edge = (value: unknown, fallback: (typeof EDGES)[number]) =>
  (typeof value === 'string' && (EDGES as readonly string[]).includes(value) ? value : fallback) as (typeof EDGES)[number];
const num = (value: unknown, min: number, max: number) => {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : undefined;
};

/** Repeated small motifs that the vision model sometimes labels custom-shape. */
function looksLikeRepeatedMotif(element: AnyRecord): string | null {
  const text = `${element.description || ''} ${JSON.stringify(element.hints || {})}`.toLowerCase();
  if (!/(pattern|repeat|repeating|grid|all-over|allover|scattered|图案|重复|满印|密集)/.test(text)) return null;
  if (/(diamond|rhomb|菱形)/.test(text)) return 'diamond';
  if (/(square|方块|方形)/.test(text)) return 'square';
  if (/(dot|circle|圆点|波点)/.test(text)) return 'circle';
  return null;
}

function elementToSpec(element: AnyRecord, id: string, regionId: string): GraphicSpec | null {
  const color = normalizeHexColor(element.color);
  if (!color) return null;
  const hints: AnyRecord = element.hints && typeof element.hints === 'object' ? element.hints : {};
  const secondaryColor = normalizeHexColor(element.secondaryColor);
  let type = String(element.type || '').toLowerCase();
  const motif = type === 'custom-shape' ? looksLikeRepeatedMotif(element) : null;
  if (motif) type = 'halftone';
  if (type === 'custom-shape' && looksLikeChestBand(element)) type = 'chest-band';
  const sideSymbol = looksLikeSideSymbol(element);
  if ((type === 'custom-shape' || type === 'complex-artwork') && sideSymbol) type = 'side-symbols';
  // A curved band crossing the body (shoulder/armpit to hem) is a curved sash;
  // curved stripes/swooshes running down the flanks are curved side panels.
  const curvedSash = ['custom-shape', 'chevron', 'chest-band'].includes(type) && looksLikeCurvedSash(element);
  if (curvedSash) type = 'sash';
  const curvedFlank = !curvedSash && ['chevron', 'custom-shape'].includes(type) && looksLikeCurvedFlank(element);
  if (curvedFlank) type = 'side-panel';
  const text = `${element.description || ''}`.toLowerCase();

  const base = { id, regionId, color, opacity: 1, counterpart: 'none' as const };
  let raw: AnyRecord | null = null;
  switch (type) {
    case 'sash': {
      raw = { ...base, primitive: 'sash', from: anchor(hints.from, 'left-shoulder'), to: anchor(hints.to, 'right-hem'), width: pick(WIDTH, hints.width, WIDTH.medium) };
      const bendHint = String(hints.curve || '').toLowerCase();
      const curved = bendHint in SASH_CURVE ? bendHint !== 'none' : /(curv|arc|swoosh|swoop|sweep|wave|crescent|弧|曲)/.test(text);
      if (curved) {
        const amount = pick(SASH_CURVE, bendHint, SASH_CURVE.medium);
        const up = String(hints.bulge || '').toLowerCase() === 'up' || /(bulg\w* (up|toward the shoulder)|arch(ed|es)? up|拱起)/.test(text);
        if (amount) raw.curve = up ? -amount : amount;
      }
      const accent = num(hints.accentLines, 0, 2);
      if (accent) raw.accentLines = Math.round(accent);
      break;
    }
    case 'pinstripes':
      raw = { ...base, primitive: 'pinstripes', count: num(hints.count, 1, 16) ?? 9, angle: num(hints.angle, -40, 40) ?? 0 };
      break;
    case 'side-panel': {
      const panelColors = (Array.isArray(hints.colors) ? hints.colors : []).map(normalizeHexColor).filter(Boolean) as string[];
      raw = { ...base, primitive: 'side-panel', width: pick(SIDE_PANEL_WIDTH, hints.width, curvedFlank ? SIDE_PANEL_WIDTH.narrow : SIDE_PANEL_WIDTH.medium), cut: hints.cut === 'angled' ? 'angled' : 'straight', sides: ['left', 'right'].includes(hints.sides) ? hints.sides : 'both' };
      if (panelColors.length >= 2) raw.colors = panelColors.slice(0, 5);
      const shapeHint = String(hints.shape || hints.panelShape || '').toLowerCase();
      const panelShape = ['straight', 'bow', 'flare', 'crescent', 'hourglass'].includes(shapeHint)
        ? shapeHint
        : /(hourglass|pinch|waist-in|收腰)/.test(text) ? 'hourglass'
          : /(curv|arc|swoosh|sweep|wrap|bend|crescent|弧|曲)/.test(text)
            ? (/(toward(s)? the armpit|from the armpit|wide at the top|narrow(s|ing)? toward|crescent|上宽)/.test(text) ? 'crescent'
              : /(lower|hem|bottom|widen|flare|下摆|变宽)/.test(text) ? 'flare' : 'bow')
            : undefined;
      if (panelShape && panelShape !== 'straight') raw.panelShape = panelShape;
      const piping = num(hints.pipingCount, 0, 2);
      if (piping !== undefined) raw.accentLines = Math.round(piping);
      else if (/(double|two|twin|pair of) (thin )?(piping|lines|stripes)|双线|两条/.test(text)) raw.accentLines = 2;
      const edgeColor = normalizeHexColor(hints.edgeColor) || normalizeHexColor(hints.trimColor)
        || (/(edge|border|piping|trim|outline|滚边|描边|细边)/.test(text) ? secondaryColor : undefined);
      if (edgeColor && edgeColor !== color) raw.secondaryColor = edgeColor;
      const ornamentHint = String(hints.ornament || '').toLowerCase();
      const ornament = ['circle', 'medallion', 'star', 'diamond', 'bar'].includes(ornamentHint)
        ? ornamentHint
        : /(medallion|emblem|seal|ring|纹章|圆形花纹|圆环)/.test(text) ? 'medallion'
          : /(dash|ladder|bar|短横|横条)/.test(text) && /(column|row|series|stack|一列|一排)/.test(text) ? 'bar'
          : /(dot|circle|圆点)/.test(text) && /(column|row|series|一列|一排)/.test(text) ? 'circle' : undefined;
      if (ornament) {
        raw.ornament = ornament;
        const ornamentColor = normalizeHexColor(hints.ornamentColor);
        if (ornamentColor) raw.ornamentColor = ornamentColor;
        const ornamentCount = num(hints.ornamentCount, 1, 16);
        if (ornamentCount !== undefined) raw.ornamentCount = Math.round(ornamentCount);
      }
      break;
    }
    case 'geometric-mosaic': {
      const stops = (Array.isArray(hints.colors) ? hints.colors : []).map(normalizeHexColor).filter(Boolean) as string[];
      const shapeHint = String(hints.shape || hints.tileShape || '').toLowerCase();
      const tileShape = ['diamond', 'triangle', 'hexagon', 'shard'].includes(shapeHint)
        ? shapeHint
        : /(triang|三角)/.test(text) ? 'triangle' : /(hex|honeycomb|蜂窝|六边)/.test(text) ? 'hexagon' : /(shard|fragment|shatter|碎)/.test(text) ? 'shard' : 'diamond';
      raw = {
        ...base,
        primitive: 'geometric-mosaic',
        tileShape,
        columns: pick(MOSAIC_COLUMNS, hints.size, MOSAIC_COLUMNS.medium),
        tileAspect: pick(MOSAIC_ASPECT, hints.proportion, tileShape === 'diamond' ? MOSAIC_ASPECT.tall : MOSAIC_ASPECT.regular),
        overlap: pick(MOSAIC_OVERLAP, hints.overlap, MOSAIC_OVERLAP.slight),
        sizeJitter: pick(MOSAIC_JITTER, hints.sizeVariation, MOSAIC_JITTER.varied),
        minOpacity: pick(MOSAIC_OPACITY, hints.transparency, MOSAIC_OPACITY.translucent),
      };
      if (stops.length >= 2) raw.colors = stops.slice(0, 5);
      const fadeFrom = String(hints.fadeFrom || '').toLowerCase();
      if ((EDGES as readonly string[]).includes(fadeFrom)) {
        raw.solidEdge = fadeFrom;
        raw.extent = pick(COVERAGE_EXTENT, hints.coverage, 1);
      }
      break;
    }
    case 'chest-band':
      raw = {
        ...base,
        primitive: 'chest-band',
        y: pick(CHEST_BAND_Y, hints.position, CHEST_BAND_Y['upper-chest']),
        // The description is often more specific than the hint ("broad arched band").
        height: /(broad|wide|thick|宽|粗)/.test(text)
          ? Math.max(BAND_HEIGHT.wide, pick(BAND_HEIGHT, hints.thickness ?? hints.width, BAND_HEIGHT.wide))
          : pick(BAND_HEIGHT, hints.thickness ?? hints.width, BAND_HEIGHT.medium),
        curve: /(straight|flat|直)/.test(String(hints.shape || '')) ? 0 : /(arch|arc|curve|弧)/.test(`${hints.shape || ''} ${text}`) ? 0.08 : 0.03,
      };
      // "band overlapping the sash" -> draw it above the sash.
      if (/(overlap|over the|on top|覆盖|压)/.test(text)) raw.zIndex = 5;
      if (secondaryColor && secondaryColor !== color && /(line|stripe|edge|trim|细线|描边)/.test(text)) raw.secondaryColor = secondaryColor;
      break;
    case 'hem-band':
      raw = { ...base, primitive: 'hem-band', count: num(hints.count, 1, 3) ?? 1 };
      break;
    case 'chevron':
      raw = { ...base, primitive: 'chevron', y: pick(CHEVRON_Y, hints.position, CHEVRON_Y.mid), direction: hints.direction === 'up' ? 'up' : 'down', count: num(hints.count, 1, 3) ?? 1 };
      break;
    case 'shoulder-yoke': {
      raw = { ...base, primitive: 'shoulder-yoke', edgeShape: ['flat', 'arc', 'v'].includes(hints.edgeShape) ? hints.edgeShape : 'arc' };
      // Default to a shallow yoke: a full block down to the armpit is rare and
      // covers most of the print when it is wrong.
      raw.depth = pick(YOKE_DEPTH, hints.depth, YOKE_DEPTH['upper-chest']);
      break;
    }
    case 'gradient-fade': {
      const stops = (Array.isArray(hints.colors) ? hints.colors : []).map(normalizeHexColor).filter(Boolean) as string[];
      raw = {
        ...base,
        primitive: 'gradient-fade',
        solidEdge: edge(hints.solidEdge ?? hints.largestAt, 'bottom'),
        extent: pick(COVERAGE_EXTENT, hints.coverage, 0.45),
      };
      if (stops.length >= 2) raw.colors = stops.slice(0, 5);
      // "solid block that softens into the body" -> hold the color before fading.
      const hold = num(hints.solidPortion, 0, 0.9);
      if (hold !== undefined) raw.hold = hold;
      else if (/(block|solid|色块|实色)/.test(text) && !raw.colors) raw.hold = 0.5;
      break;
    }
    case 'side-symbols': {
      const desc = `${text} ${JSON.stringify(hints)}`.toLowerCase();
      const symbol = hints.symbol === 'bolt' || /(bolt|lightning|闪电)/.test(desc) ? 'bolt' : 'star';
      const pos = String(hints.position || '').toLowerCase();
      let count = num(hints.count, 1, 12) ?? (/(column|row|series|stack|一列|一排)/.test(desc) ? 5 : 1);
      if (/(single|one |large|huge|partial|big|大)/.test(desc) && hints.count === undefined) count = 1;
      const bigDefault = count === 1 && symbol === 'star' ? 'huge' : 'medium';
      raw = {
        ...base,
        primitive: 'side-symbols',
        symbol,
        count,
        width: pick(SYMBOL_SIZE, hints.size, SYMBOL_SIZE[bigDefault]),
        sides: ['left', 'right', 'both'].includes(hints.sides) ? hints.sides : /(left|right)\b/.test(pos) && !/both/.test(desc) ? (/right/.test(pos) ? 'right' : 'left') : 'both',
        y: /(upper|top|chest|rib|armpit|上)/.test(`${pos} ${text}`) ? 0.42 : /(lower|bottom|hem|下)/.test(pos) ? 0.78 : 0.62,
        length: symbol === 'bolt' && count === 1 ? (/(full|shoulder|hem|整)/.test(`${pos} ${desc}`) ? 0.8 : 0.5) : /(full|整)/.test(pos) ? 0.7 : 0.5,
      };
      // A big star straddling the seam reads as "partial": centre it on the seam.
      raw.x = count === 1 && symbol === 'star' ? 0.03 : 0.07;
      const outlineColor = normalizeHexColor(hints.outlineColor)
        || (/(outline|border|stroke|描边)/.test(desc) ? secondaryColor || namedColorIn(desc) : undefined);
      if (outlineColor && outlineColor !== color) raw.secondaryColor = outlineColor;
      break;
    }
    case 'slash-strokes': {
      const pos = String(hints.position || '').toLowerCase();
      const posX = /right/.test(pos) ? 0.78 : /center|middle|中/.test(pos) ? 0.5 : 0.22;
      const posY = /(upper|top|chest|shoulder|上)/.test(pos) ? 0.35 : /(mid|waist|中)/.test(pos) ? 0.55 : 0.72;
      raw = {
        ...base,
        primitive: 'slash-strokes',
        count: num(hints.count, 1, 5) ?? 3,
        angle: num(hints.angle, -80, 80) ?? 55,
        x: posX,
        y: posY,
        length: pick(SLASH_LENGTH, hints.length, SLASH_LENGTH.medium),
        width: pick(SLASH_WIDTH, hints.thickness ?? hints.width, SLASH_WIDTH.medium),
        sides: ['left', 'right', 'both'].includes(hints.sides) ? hints.sides : /(both|each|pair|两侧|对称)/.test(`${pos} ${text}`) ? 'both' : 'left',
      };
      break;
    }
    case 'halftone': {
      const uniform = String(hints.sizeChange || '').toLowerCase() === 'uniform';
      raw = {
        ...base,
        primitive: 'halftone',
        dotShape: ['circle', 'diamond', 'square'].includes(hints.motif) ? hints.motif : motif || 'circle',
        solidEdge: edge(hints.largestAt ?? hints.solidEdge, 'top'),
        extent: typeof hints.coverage === 'number' ? num(hints.coverage, 0.1, 1) : pick(COVERAGE_EXTENT, hints.coverage, motif ? 1 : 0.45),
        columns: pick(DENSITY_COLUMNS, hints.density, motif ? DENSITY_COLUMNS.medium : DENSITY_COLUMNS.sparse),
        minDotScale: uniform ? 1 : 0.25,
      };
      break;
    }
    default:
      return null;
  }
  if (secondaryColor && ['sash', 'chevron', 'shoulder-yoke'].includes(raw.primitive) && hints.accentLines) raw.secondaryColor = secondaryColor;
  const parsed = GraphicSpecSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** Two elements describe the same motif on front and back. */
function sameMotif(a: GraphicSpec, b: GraphicSpec) {
  // A two-sided panel on one view and a one-sided panel on the other are different graphics.
  if (a.sides !== undefined && b.sides !== undefined && (a.sides === 'both') !== (b.sides === 'both')) return false;
  return a.primitive === b.primitive && a.color === b.color;
}

/** Side-seam graphics whose left/right copies the model may list separately. */
const PAIRED_TYPES = new Set(['side-panel', 'side-symbols', 'slash-strokes']);

/** Logos, crests, wordmarks and numbers are added by the user, never rebuilt as artwork. */
const LOGO_LIKE = /(logo|crest|emblem|badge|wordmark|lettering|typography|team name|sponsor|number|徽标|队徽|标志|文字|号码)/i;
/** A "yoke" that is really just a thin line along the collar/armhole. */
const TRIM_LIKE = /(piping|binding|stripe along|line along|outline along|滚边|包边|细线)/i;

/** Logo / crest / lettering element (added by the user as decals, never rebuilt). */
export function isLogoElement(e: AnyRecord): boolean {
  const type = String(e?.type || '').toLowerCase();
  const text = `${e?.description || ''}`;
  return (type === 'complex-artwork' || type === 'custom-shape') && LOGO_LIKE.test(text) && !/(pattern|texture|all-over|allover|repeat)/i.test(text);
}

/**
 * Generic clean-up of one side's elements before compiling:
 * - logo/crest/text elements are dropped (they are user-added decals);
 * - a "shoulder-yoke" that only describes collar/armhole trim is dropped
 *   (trim colors come from collarColor/trimColor);
 * - a missing element color falls back to its first hint color, then the
 *   view's base color (otherwise the element would silently disappear);
 * - left and right copies of a side-seam graphic (judged by the element bbox
 *   inside the garment box) become one element with sides "both", or keep
 *   their own side when only one exists.
 */
export function normalizeSideElements(elements: AnyRecord[], view: AnyRecord): AnyRecord[] {
  const garment = toBox(view?.garmentBox);
  const kept = elements.filter((e) => {
    const type = String(e?.type || '').toLowerCase();
    const text = `${e?.description || ''}`;
    if (isLogoElement(e)) return false;
    if (type === 'shoulder-yoke' && TRIM_LIKE.test(text)) return false;
    return true;
  });
  const withColor = kept.map((e) => {
    if (normalizeHexColor(e?.color)) return e;
    const hints = e?.hints || {};
    const fallback = (Array.isArray(hints.colors) ? hints.colors.map(normalizeHexColor).find(Boolean) : undefined)
      || normalizeHexColor(hints.color) || normalizeHexColor(view?.baseColor);
    return fallback ? { ...e, color: fallback, colorInferred: true } : e;
  });
  const sideOf = (e: AnyRecord): 'left' | 'right' | undefined => {
    const box = toBox(e?.bbox ?? e?.hints?.bbox);
    if (!garment || !box) return undefined;
    const rel = (box.x + box.width / 2 - garment.x) / Math.max(1e-6, garment.width);
    return rel < 0.4 ? 'left' : rel > 0.6 ? 'right' : undefined;
  };
  const out: AnyRecord[] = [];
  const used = new Set<number>();
  withColor.forEach((e, i) => {
    if (used.has(i)) return;
    const type = String(e?.type || '').toLowerCase();
    if (!PAIRED_TYPES.has(type) || e?.hints?.sides) {
      out.push(e);
      return;
    }
    const side = sideOf(e);
    if (!side) { out.push(e); return; }
    const twin = withColor.findIndex((o, j) => j > i && !used.has(j)
      && String(o?.type || '').toLowerCase() === type
      && normalizeHexColor(o?.color) === normalizeHexColor(e?.color)
      && sideOf(o) && sideOf(o) !== side);
    if (twin >= 0) used.add(twin);
    // Jerseys are symmetric by default: a single listed copy means both sides,
    // unless the model said otherwise with hints.sides.
    out.push({ ...e, hints: { ...(e.hints || {}), sides: 'both' } });
  });
  return out;
}

export function compileReferenceAnalysis(analysis: AnyRecord): CompiledReference {
  const front: AnyRecord = analysis?.front || {};
  const backVisible = analysis?.backVisible !== false && Array.isArray(analysis?.back?.elements);
  const back: AnyRecord = backVisible ? analysis.back || {} : front;
  const notes: string[] = [];
  if (!backVisible) notes.push('Only the front is visible in the reference; the back reuses the front design.');

  const colors: Record<string, string> = {};
  const set = (region: string, value: unknown) => {
    const hex = normalizeHexColor(value);
    if (hex) colors[region] = hex;
  };
  set('FRONT_BODY', front.baseColor);
  set('BACK_BODY', back.baseColor ?? front.baseColor);
  set('COLLAR', front.collarColor ?? front.baseColor);
  set('LEFT_SLEEVE', front.trimColor ?? front.collarColor ?? front.baseColor);
  set('RIGHT_SLEEVE', front.trimColor ?? front.collarColor ?? front.baseColor);

  const unresolved: CompiledReference['unresolved'] = [];
  const build = (side: 'front' | 'back', regionId: string) => {
    const specs: GraphicSpec[] = [];
    const view: AnyRecord = side === 'front' ? front : back;
    const elements: AnyRecord[] = normalizeSideElements(Array.isArray(view.elements) ? view.elements : [], view);
    elements.forEach((element, index) => {
      const spec = elementToSpec(element, `ref-${side}-${index + 1}`, regionId);
      if (spec) specs.push(spec);
      else unresolved.push({
        side,
        type: String(element?.type || 'unknown'),
        color: normalizeHexColor(element?.color),
        description: String(element?.description || ''),
        hints: element?.hints && typeof element.hints === 'object' ? element.hints : undefined,
      });
    });
    return specs;
  };
  const frontSpecs = build('front', 'FRONT_BODY');
  const backSpecs = backVisible ? build('back', 'BACK_BODY') : [];

  // Merge motifs that appear on both sides into one graphic with a counterpart.
  const graphics: GraphicSpec[] = [];
  const usedBack = new Set<number>();
  for (const spec of frontSpecs) {
    const matchIndex = backVisible ? backSpecs.findIndex((b, i) => !usedBack.has(i) && sameMotif(spec, b)) : -1;
    if (!backVisible || matchIndex >= 0) {
      if (matchIndex >= 0) usedBack.add(matchIndex);
      const backSpec = matchIndex >= 0 ? backSpecs[matchIndex] : undefined;
      let counterpart: 'same' | 'mirror';
      if (backSpec && spec.primitive === 'sash') {
        // Trust what the back view shows: same anchors -> same, flipped anchors -> mirror.
        const flipped = mirrorGraphicSpec(spec);
        const sameDir = backSpec.from === spec.from && backSpec.to === spec.to;
        const mirrorDir = backSpec.from === flipped.from && backSpec.to === flipped.to;
        counterpart = sameDir ? 'same' : mirrorDir ? 'mirror' : 'mirror';
      } else if (backSpec && spec.primitive === 'side-panel' && spec.sides !== 'both') {
        counterpart = backSpec.sides === spec.sides ? 'same' : 'mirror';
      } else {
        const asymmetric = spec.primitive === 'sash' || (spec.primitive === 'side-panel' && spec.sides !== 'both');
        counterpart = asymmetric ? 'mirror' : 'same';
      }
      graphics.push({ ...spec, id: spec.id.replace('ref-front', 'ref'), counterpart });
    } else {
      graphics.push(spec);
    }
  }
  backSpecs.forEach((spec, i) => { if (!usedBack.has(i)) graphics.push(spec); });
  return { colors, graphics, unresolved, notes };
}
