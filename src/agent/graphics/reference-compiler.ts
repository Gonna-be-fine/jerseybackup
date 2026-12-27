import {
  GraphicSpecSchema,
  GRAPHIC_ANCHORS,
  GRAPHIC_SYMBOLS,
  mirrorGraphicSpec,
  ORNAMENT_MOTIFS,
  type EdgeShape,
  type GraphicSpec,
  type GraphicSymbol,
} from './garment-graphics';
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

/**
 * A layered side-seam graphic of nested jagged lightning / crystal shards in
 * several colors (side-shards), as opposed to one solid side panel with a
 * zigzag edge or one big bolt (side-symbols).
 */
function looksLikeSideShards(element: AnyRecord): boolean {
  const text = `${element.description || ''} ${JSON.stringify(element.hints || {})}`.toLowerCase();
  if (!/(side|flank|seam|侧)/.test(text)) return false;
  if (!/(shard|crystal|splinter|shatter|fragment|blade|jagged|zig-?zag|sawtooth|lightning|bolt|spike|碎|晶|闪电|锯齿|尖刺)/.test(text)) return false;
  const layered = /(layer|nested|multi[- ]?layer|multi[- ]?colou?r|multi[- ]?tone|two[- ]?tone|three[- ]?colou?r|colou?r[- ]?blocked|colou?red layers|stacked colou?rs|多层|嵌套|叠层|叠色|多色)/.test(text);
  if (layered) return true;
  const colors = hexList(element?.hints?.colors, 6);
  return colors.length >= 3
    && /(shard|crystal|splinter|shatter|fragment|碎|晶)/.test(text)
    && !/(single|one |outlined|outline|border|单|描边|包边)/.test(text);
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

/** A diagonal band sweeping from the side seam inward down to the hem (flank-sweep). */
function looksLikeFlankSweep(element: AnyRecord): boolean {
  const text = `${element.description || ''} ${JSON.stringify(element.hints || {})}`.toLowerCase();
  if (/(flank[- ]sweep|side[- ]sweep|diagonal[- ]flank|diagonal[- ]side|slash[- ]?panel|斜跨)/.test(text)) return true;
  if (!/(diagonal|slant(ed|ing)?|sweep(ing)?|oblique|angled band|斜)/.test(text)) return false;
  if (!/(band|stripe|ribbon|panel|sash|strip|带|片)/.test(text)) return false;
  const side = /(flank|side|seam|armpit|chest|waist|侧|腋|胸|腰)/.test(text);
  const down = /(hem|lower|bottom|down to|toward the hem|下摆|斜下|往下)/.test(text);
  return side && down;
}

/** A side panel that runs diagonally/sweeps from the armpit/chest down to the hem. */
function panelLooksLikeFlankSweepBase(element: AnyRecord): boolean {
  const text = `${element?.description || ''}`.toLowerCase();
  const shape = String(element?.hints?.shape || element?.hints?.panelShape || '').toLowerCase();
  const anchored = /(armpit|chest|waist|腋|胸|腰)/.test(text) && /(hem|lower|bottom|下摆)/.test(text);
  const shapeCue = /(curv|arc|sweep|diagonal|slant|angled|crescent|斜|弧|曲)/.test(text)
    || ['crescent', 'bow', 'flare'].includes(shape);
  return /(side|flank|seam|侧)/.test(text) && anchored && shapeCue;
}

/** White radial rays filling the outer lower-side corner next to such a panel. */
function sunburstLooksLikeFlankWedge(element: AnyRecord): boolean {
  const text = `${element?.description || ''} ${JSON.stringify(element?.hints || {})}`.toLowerCase();
  return /(ray|fan|sunburst|radial|burst|射线|放射|扇形)/.test(text)
    && /(lower|bottom|hem)[^.;]*(corner|side|flank|hem)|((corner|side|flank)[^.;]*(lower|bottom|hem))|下角|下摆两侧|侧下角/.test(text);
}

function flankSweepWidth(value: unknown): number | undefined {
  const key = String(value ?? '').toLowerCase();
  return key === 'narrow' ? 0.065 : key === 'medium' ? 0.095 : key === 'wide' ? 0.13 : undefined;
}
const SLASH_WIDTH: Record<string, number> = { thin: 0.018, medium: 0.03, thick: 0.05 };
const BAND_HEIGHT: Record<string, number> = { thin: 0.03, narrow: 0.03, medium: 0.045, wide: 0.07 };
const PAINT_BAND_HEIGHT: Record<string, number> = { thin: 0.045, narrow: 0.045, medium: 0.07, wide: 0.11 };
const MOSAIC_COLUMNS = { large: 5, medium: 7, small: 10 } as const;
const MOSAIC_ASPECT = { tall: 1.7, regular: 1, wide: 0.7 } as const;
const MOSAIC_OVERLAP = { none: 0, slight: 0.15, heavy: 0.45 } as const;
const MOSAIC_JITTER = { uniform: 0, varied: 0.25, random: 0.5 } as const;
const MOSAIC_OPACITY = { opaque: 1, translucent: 0.4, 'very-translucent': 0.2 } as const;
/** Side panels are much narrower than sashes (fraction of the body width). */
const SIDE_PANEL_WIDTH = { narrow: 0.05, medium: 0.08, wide: 0.13 } as const;
/** Layered shard graphics reach further into the body than plain side panels. */
const SIDE_SHARD_WIDTH = { narrow: 0.09, medium: 0.14, wide: 0.22 } as const;
const SIDE_SHARD_AMPLITUDE = { small: 0.04, medium: 0.075, large: 0.115 } as const;
/** shoulder-yoke lower edge, fraction of region height. */
const YOKE_DEPTH = { shoulder: 0.12, 'upper-chest': 0.22, chest: 0.32, armpit: 0.4 } as const;
/** sash bow, fraction of region width at mid-curve. */
const SASH_CURVE = { none: 0, slight: 0.06, medium: 0.12, strong: 0.2 } as const;
/** color-split / yoke / chest-band edge wiggle (fraction of region height). */
const EDGE_AMPLITUDE: Record<string, number> = { small: 0.018, medium: 0.035, large: 0.06 };
/** color-split arc / v bulge (fraction of region height). */
const SPLIT_CURVE = { small: 0.05, medium: 0.09, large: 0.15 } as const;
const SPIKE_LENGTH = { short: 0.1, medium: 0.18, long: 0.3 } as const;
const SIDE_STRIPE_WIDTH = { thin: 0.008, medium: 0.014, thick: 0.022 } as const;
const ROW_Y: Record<string, number> = { 'upper-chest': 0.3, chest: 0.4, mid: 0.55, lower: 0.78 };
const ROW_SPREAD: Record<string, [number, number]> = { narrow: [0.3, 0.7], medium: [0.2, 0.8], wide: [0.08, 0.92] };
/** stripe-fade thickest line / wave-lines stroke, fraction of region width. */
const FADE_STRIPE_WIDTH: Record<string, number> = { thin: 0.008, medium: 0.016, thick: 0.03 };
const WAVE_STROKE: Record<string, number> = { thin: 0.004, medium: 0.007, thick: 0.012 };
const WAVE_AMPLITUDE: Record<string, number> = { small: 0.015, medium: 0.03, large: 0.05 };
const SCALE_COLUMNS: Record<string, number> = { large: 6, medium: 8, small: 11 };
const RAY_WIDTH: Record<string, number> = { thin: 0.3, medium: 0.5, wide: 0.7 };
const RAY_LENGTH: Record<string, number> = { short: 0.3, medium: 0.5, long: 0.75 };
const ORNAMENT_BAND_WIDTH: Record<string, number> = { narrow: 0.06, medium: 0.09, wide: 0.13 };
const ORNAMENT_ROW_HEIGHT: Record<string, number> = { small: 0.035, medium: 0.05, large: 0.075 };
const DISSOLVE: Record<string, number> = { none: 0, some: 0.3, strong: 0.55 };
const ORNAMENT_MOTIF_WORDS: Array<[RegExp, (typeof ORNAMENT_MOTIFS)[number]]> = [
  [/(flame|fire|blaze|\bclaw|火焰|火苗|爪)/, 'flames'],
  [/(clover|four[- ]?leaf|shamrock|quatrefoil|四叶草|三叶草)/, 'clover'],
  [/(houndstooth|hound'?s[- ]?tooth|pied[- ]?de[- ]?poule|千鸟格)/, 'houndstooth'],
  [/(slash|hatch|diagonal (bars|stripes|lines|dashes)|斜杠|斜纹|斜线)/, 'slashes'],
  [/(step|pyramid|阶梯|金字塔)/, 'stepped'],
  [/(greek|meander|key pattern|回纹)/, 'greek-key'],
  [/(zig-?zag|chevron line|锯齿|折线)/, 'zigzag'],
  [/(arrow|chevron|箭头)/, 'arrows'],
  [/(triang|sawtooth|三角)/, 'triangles'],
];
/** Words for a painted brush-stroke band (paint-band) instead of a plain torn band. */
const PAINT_BAND_WORDS = /(brush|paint(ed|ing)?|dry[- ]?brush|splatter|splash|smear|swipe|grunge|笔刷|手绘|颜料|泼墨|墨迹|飞溅|喷溅)/;
/** Words the vision model uses for an edge profile -> library edge shape. */
const EDGE_ALIASES: Record<string, EdgeShape> = {
  straight: 'flat', flat: 'flat', angled: 'flat', diagonal: 'flat',
  arc: 'arc', arched: 'arc', curved: 'arc', curve: 'arc', v: 'v',
  wave: 'wave', wavy: 'wave', zigzag: 'zigzag', sawtooth: 'zigzag',
  torn: 'torn', brush: 'torn', brushed: 'torn', ragged: 'torn', rough: 'torn', grunge: 'torn',
  spikes: 'spikes', spiky: 'spikes', streaks: 'spikes', flames: 'spikes',
};

/** Edge profile from an explicit hint, else from the description. */
function edgeShapeFrom(hint: unknown, text: string, fallback: EdgeShape): EdgeShape {
  const key = String(hint || '').trim().toLowerCase();
  if (key in EDGE_ALIASES) return EDGE_ALIASES[key];
  if (/(spike|streak|flame|shooting|grass|尖刺|火焰|放射|拉丝)/.test(text)) return 'spikes';
  if (/(zigzag|zig-zag|sawtooth|锯齿)/.test(text)) return 'zigzag';
  if (/(wave|wavy|波浪)/.test(text)) return 'wave';
  if (/(torn|brush|ragged|grunge|distress|撕裂|笔刷|毛边|做旧)/.test(text)) return 'torn';
  if (/(v-shaped|v shape|\bv\b|v形)/.test(text)) return 'v';
  if (/(\barc|arched|curv|弧)/.test(text)) return 'arc';
  return fallback;
}

/** Motif named by a hint or the description (side-symbols / symbol-row). */
/** Side-panel / seam-panel edge profile from a hint (wave | zigzag | flame | brush) or the description. */
const PANEL_EDGE_DEPTH: Record<string, number> = { small: 0.02, medium: 0.035, large: 0.055 };
export function panelEdgeFrom(hint: unknown, text: string): 'wave' | 'zigzag' | 'spikes' | 'torn' | undefined {
  const h = String(hint || '').toLowerCase();
  if (h === 'zigzag' || h === 'sawtooth' || h === 'jagged') return 'zigzag';
  if (h === 'flame' || h === 'flames' || h === 'spikes' || h === 'fire') return 'spikes';
  if (h === 'brush' || h === 'torn' || h === 'ragged') return 'torn';
  if (h === 'wave' || h === 'wavy') return 'wave';
  if (h === 'straight' || h === 'none' || h === 'smooth') return undefined;
  const t = text.toLowerCase();
  if (/(flame|fire|blaze|火焰|火苗)/.test(t)) return 'spikes';
  if (/(zig-?zag|sawtooth|saw-tooth|jagged|serrated|teeth|锯齿)/.test(t)) return 'zigzag';
  if (/(brush|torn|ragged|grunge|paint stroke|distressed|drip|笔刷|撕裂|毛边)/.test(t)) return 'torn';
  if (/(wavy|wave|波浪)/.test(t)) return 'wave';
  return undefined;
}

function symbolFrom(hint: unknown, text: string): GraphicSymbol {
  const key = String(hint || '').trim().toLowerCase();
  if ((GRAPHIC_SYMBOLS as readonly string[]).includes(key)) return key as GraphicSymbol;
  if (/(bolt|lightning|闪电)/.test(text)) return 'bolt';
  if (/(star|星)/.test(text)) return 'star';
  if (/(tooth|teeth|sawtooth|triang|锯齿|三角)/.test(text)) return 'triangle';
  if (/(chevron|arrow|箭头|v形)/.test(text)) return 'chevron';
  if (/(diamond|rhomb|菱形)/.test(text)) return 'diamond';
  if (/(slash|hatch|diagonal (bar|dash|line)|斜杠|斜线)/.test(text)) return 'slash';
  if (/(dot|circle|圆点)/.test(text)) return 'circle';
  return 'star';
}

const hexList = (value: unknown, max = 6): string[] =>
  (Array.isArray(value) ? value : []).map(normalizeHexColor).filter(Boolean).slice(0, max) as string[];

/** Element bbox relative to the view's garment box (0-1 of the body), when both are known. */
function relativeBox(element: AnyRecord, view?: AnyRecord): { x0: number; y0: number; x1: number; y1: number } | null {
  const garment = toBox(view?.garmentBox);
  const box = toBox(element?.bbox ?? element?.hints?.bbox);
  if (!garment || !box) return null;
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  return {
    x0: clamp((box.x - garment.x) / garment.width),
    y0: clamp((box.y - garment.y) / garment.height),
    x1: clamp((box.x + box.width - garment.x) / garment.width),
    y1: clamp((box.y + box.height - garment.y) / garment.height),
  };
}

function looksLikeSymbolRow(element: AnyRecord): boolean {
  const text = `${element.description || ''}`.toLowerCase();
  return /((row|line|band) of [a-z -]{0,24}?(stars|diamonds|dots|circles|chevrons)|一排|一行)/.test(text) && !/(side|flank|seam|侧)/.test(text);
}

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

/** A side panel described as stacked bars cycling colors (barber / regimental), not a fade. */
export function looksBanded(element: AnyRecord): boolean {
  const text = `${element?.description || ''}`.toLowerCase();
  return /(alternat|barber|regimental|candy|stacked (color |colou?red )?(bars|stripes|blocks|chevron)|repeating (bars|stripes)|交替|间隔|循环)/.test(text);
}

/** Repeated small motifs that the vision model sometimes labels custom-shape. */
function looksLikeRepeatedMotif(element: AnyRecord): string | null {
  const text = `${element.description || ''} ${JSON.stringify(element.hints || {})}`.toLowerCase();
  if (!/(pattern|repeat|repeating|grid|all-over|allover|scattered|图案|重复|满印|密集)/.test(text)) return null;
  if (/(hex|honeycomb|蜂窝|六边)/.test(text)) return 'hexagon';
  if (/(diamond|rhomb|菱形)/.test(text)) return 'diamond';
  if (/(square|方块|方形)/.test(text)) return 'square';
  if (/(dot|circle|圆点|波点)/.test(text)) return 'circle';
  return null;
}

function elementToSpec(element: AnyRecord, id: string, regionId: string, view?: AnyRecord): GraphicSpec | null {
  const color = normalizeHexColor(element.color);
  if (!color) return null;
  const hints: AnyRecord = element.hints && typeof element.hints === 'object' ? element.hints : {};
  const secondaryColor = normalizeHexColor(element.secondaryColor);
  let type = String(element.type || '').toLowerCase();
  const motif = type === 'custom-shape' ? looksLikeRepeatedMotif(element) : null;
  if (motif) type = 'halftone';
  if (type === 'custom-shape' && looksLikeSymbolRow(element)) type = 'symbol-row';
  if (type === 'custom-shape' && looksLikeChestBand(element)) type = 'chest-band';
  if ((type === 'custom-shape' || type === 'side-panel') && looksLikeSideShards(element)) type = 'side-shards';
  const sideSymbol = looksLikeSideSymbol(element);
  if ((type === 'custom-shape' || type === 'complex-artwork') && sideSymbol) type = 'side-symbols';
  // A curved band crossing the body (shoulder/armpit to hem) is a curved sash;
  // curved stripes/swooshes running down the flanks are curved side panels.
  // Vision models sometimes mislabel a single long diagonal sash as a
  // "chevron" (the start near one edge and the long run can look V-ish in
  // isolation). A real chevron is a short, roughly symmetric V sitting at one
  // height; a box spanning most of the body's height AND a decent width is
  // actually one long diagonal band, regardless of which words described it.
  const rel = relativeBox(element, view);
  const chevronSpansBody = type === 'chevron' && Boolean(rel) && (rel!.y1 - rel!.y0) > 0.4 && (rel!.x1 - rel!.x0) > 0.25;
  const curvedSash = ['custom-shape', 'chevron', 'chest-band'].includes(type) && (looksLikeCurvedSash(element) || chevronSpansBody);
  if (curvedSash) type = 'sash';
  const curvedFlank = !curvedSash && ['chevron', 'custom-shape'].includes(type) && looksLikeCurvedFlank(element);
  if (curvedFlank) type = 'side-panel';
  // A diagonal band sweeping from the side seam (armpit/chest) inward to the
  // hem, optionally with a filled outer wedge of fine fan rays: flank-sweep.
  const flankSweep = ['side-panel', 'custom-shape', 'flank-sweep'].includes(type)
    && (type === 'flank-sweep' || looksLikeFlankSweep(element) || panelLooksLikeFlankSweepBase(element));
  if (flankSweep) type = 'flank-sweep';
  const text = `${element.description || ''}`.toLowerCase();
  // A painted brush-stroke band (frayed edges, dry-brush streaks, layered colors,
  // splatter) compiles to paint-band; a plain torn-edge band stays chest-band.
  const bandHints = `${text} ${JSON.stringify(hints)}`;
  if (type === 'paint-band' || type === 'brush-band' || type === 'painted-band') type = 'paint-band';
  else if (type === 'chest-band' && PAINT_BAND_WORDS.test(bandHints)) type = 'paint-band';
  else if (type === 'custom-shape' && PAINT_BAND_WORDS.test(bandHints)
    && /(stroke|band|across the (chest|body)|horizontal|横|带)/.test(text)) type = 'paint-band';
  // Horizontal "pinstripes" (angle beyond 45 degrees or described as horizontal) are fade/plain stripes across.
  if (type === 'pinstripes') {
    const a = num(hints.angle, -90, 90);
    if ((a !== undefined && Math.abs(a) > 45) || /(horizontal|横条|横纹|横向)/.test(text)) type = 'stripe-fade';
  }
  if (type === 'custom-shape' && /(sunburst|radial (rays|burst|lines)|rays fanning|放射)/.test(text)) type = 'sunburst';
  if (type === 'custom-shape' && /(seigaiha|fish[- ]?scale|scale pattern|鱼鳞|青海波)/.test(text)) type = 'scale-pattern';
  if (type === 'custom-shape' && /(wavy lines|wave lines|contour lines|topographic|op-?art|等高线|波浪线)/.test(text)) type = 'wave-lines';
  // One big star / bolt / diamond placed on the body (not on a seam): a single symbol at its box.
  const singleSymbol = type === 'custom-shape' && rel && !looksLikeRepeatedMotif(element)
    && /(\bstar\b|bolt|lightning|diamond|circle|chevron|triangle|星|闪电|菱形|圆)/.test(text) && !/(stars|pattern|row|repeat|满|一排)/.test(text);
  if (singleSymbol) type = 'single-symbol';
  const coverageFromBox = (edgeName: string | undefined): number | undefined => {
    if (!rel) return undefined;
    const span = edgeName === 'top' ? rel.y1 : edgeName === 'bottom' ? 1 - rel.y0 : edgeName === 'left' ? rel.x1 : edgeName === 'right' ? 1 - rel.x0 : undefined;
    return span === undefined ? undefined : Math.min(1, Math.max(0.1, span + 0.03));
  };
  const coverage = (edgeName: string | undefined, fallback: number) =>
    typeof hints.coverage === 'number' ? num(hints.coverage, 0.1, 1)! : String(hints.coverage || '').toLowerCase() in COVERAGE_EXTENT
      ? COVERAGE_EXTENT[String(hints.coverage).toLowerCase()] : coverageFromBox(edgeName) ?? fallback;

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
      // Band width is not always constant along its run: a sash that is
      // narrow near the shoulder/armpit (`from`) and flares wider toward the
      // hem (`to`) needs a NEGATIVE taper here (sign is the opposite of
      // side-shards/flank-sweep, where positive widens toward the hem).
      const sashTaper = num(hints.taper, -0.6, 0.6);
      if (sashTaper !== undefined) raw.taper = sashTaper;
      else if (/(widen(s|ing)? toward|wider (at|toward) the hem|flares? (out|wider)|narrow(er)? (at|near) the (top|shoulder|armpit)|narrow.{0,6}wide|上窄下宽|越往下越宽|下摆.{0,4}变宽|逐渐变宽)/.test(text)) raw.taper = -0.35;
      else if (/(narrows? toward|tapers? to a point|blade|point at the hem|wider (at|near) the (top|shoulder|armpit)|下摆.{0,4}变窄|逐渐变窄|收窄)/.test(text)) raw.taper = 0.4;
      break;
    }
    case 'pinstripes':
      raw = { ...base, primitive: 'pinstripes', count: num(hints.count, 1, 16) ?? 9, angle: num(hints.angle, -40, 40) ?? 0 };
      break;
    case 'flank-sweep': {
      const width = num(hints.width, 0.02, 0.4) ?? flankSweepWidth(hints.width)
        ?? (/(wide|broad|thick|宽|粗)/.test(text) ? 0.13 : /(narrow|thin|细)/.test(text) ? 0.065 : 0.095);
      const reach = num(hints.reach, 0.08, 0.95) ?? (/past the cent|beyond the cent|过中/.test(text) ? 0.64 : 0.55);
      const startAt = ['armpit', 'chest', 'waist'].includes(hints.startAt)
        ? hints.startAt
        : /(waist|腰)/.test(text) && !/(armpit|chest|腋|胸)/.test(text) ? 'waist'
          : /(chest|胸)/.test(text) ? 'chest'
            : /(armpit|腋)/.test(text) ? 'armpit' : 'chest';
      const sides = ['left', 'right', 'both'].includes(hints.sides) ? hints.sides : 'both';
      const wedgeColor = normalizeHexColor(hints.secondaryColor ?? hints.wedgeColor)
        || (secondaryColor && secondaryColor !== color ? secondaryColor : undefined);
      const fanCount = num(hints.fanCount ?? hints.rays, 1, 40)
        ?? (panelEdgeFrom(hints.edge, text) ? undefined : num(hints.count, 1, 40))
        ?? 12;
      raw = {
        ...base,
        primitive: 'flank-sweep',
        width,
        reach,
        startAt,
        sides,
        cut: hints.cut === 'straight' ? 'straight' : 'angled',
        count: Math.round(fanCount),
      };
      if (hints.curve !== undefined && num(hints.curve, -0.3, 0.3) !== undefined) raw.curve = num(hints.curve, -0.3, 0.3);
      const taper = num(hints.taper, -0.6, 0.6);
      if (taper !== undefined) raw.taper = taper;
      if (wedgeColor) raw.secondaryColor = wedgeColor;
      const piping = num(hints.accentLines ?? hints.pipingCount, 0, 2);
      if (piping) raw.accentLines = Math.round(piping);
      break;
    }
    case 'side-panel': {
      const panelColors = hexList(hints.colors, 5);
      raw = { ...base, primitive: 'side-panel', width: pick(SIDE_PANEL_WIDTH, hints.width, curvedFlank ? SIDE_PANEL_WIDTH.narrow : SIDE_PANEL_WIDTH.medium), cut: hints.cut === 'angled' ? 'angled' : 'straight', sides: ['left', 'right'].includes(hints.sides) ? hints.sides : 'both' };
      if (panelColors.length >= 2) raw.colors = panelColors;
      // Stacked bars cycling colors (barber / regimental) instead of one color fading into the next.
      const bandHint = num(hints.bands ?? hints.bandCount, 2, 48);
      const bandWords = looksBanded(element);
      if (panelColors.length >= 2 && (bandHint !== undefined || bandWords)) {
        raw.bandCount = Math.round(bandHint ?? 18);
        const tilt = num(hints.bandAngle, -45, 45) ?? (/(slant|diagonal|angled|斜)/.test(text) ? 15 : undefined);
        if (tilt) raw.bandAngle = tilt;
      }
      const shapeHint = String(hints.shape || hints.panelShape || '').toLowerCase();
      const panelShape = ['straight', 'bow', 'flare', 'crescent', 'hourglass'].includes(shapeHint)
        ? shapeHint
        : /(hourglass|pinch|waist-in|收腰)/.test(text) ? 'hourglass'
          : /(curv|arc|swoosh|sweep|wrap|bend|crescent|弧|曲)/.test(text)
            ? (/(toward(s)? the armpit|from the armpit|wide at the top|narrow(s|ing)? toward|crescent|上宽)/.test(text) ? 'crescent'
              : /(lower|hem|bottom|widen|flare|下摆|变宽)/.test(text) ? 'flare' : 'bow')
            : undefined;
      if (panelShape && panelShape !== 'straight') raw.panelShape = panelShape;
      const panelEdge = panelEdgeFrom(hints.edge, text);
      if (panelEdge) {
        raw.edgeShape = panelEdge;
        const depth = PANEL_EDGE_DEPTH[String(hints.amplitude || '').toLowerCase()];
        if (depth !== undefined) raw.amplitude = panelEdge === 'spikes' ? depth * 1.8 : depth;
        const teeth = num(hints.count, 2, 16);
        if (teeth !== undefined && (panelEdge === 'zigzag' || panelEdge === 'spikes' || panelEdge === 'wave')) raw.count = Math.round(teeth);
      }
      const piping = num(hints.pipingCount, 0, 2);
      if (piping !== undefined) raw.accentLines = Math.round(piping);
      else if (/(double|two|twin|pair of) (thin )?(piping|lines|stripes)|双线|两条/.test(text)) raw.accentLines = 2;
      const edgeColor = normalizeHexColor(hints.edgeColor) || normalizeHexColor(hints.trimColor)
        || (/(edge|border|piping|trim|outline|滚边|描边|细边)/.test(text) ? secondaryColor : undefined);
      if (edgeColor && edgeColor !== color) raw.secondaryColor = edgeColor;
      const ornamentHint = String(hints.ornament || '').toLowerCase();
      const inColumn = /(column|row|series|stack|一列|一排)/.test(text);
      const ornament = ['circle', 'medallion', 'star', 'diamond', 'bar', 'chevron', 'slash'].includes(ornamentHint)
        ? ornamentHint
        : /(medallion|emblem|seal|ring|纹章|圆形花纹|圆环)/.test(text) ? 'medallion'
          : /(hatch|diagonal (bars|stripes|lines|dashes)|斜纹|斜线)/.test(text) ? 'slash'
          : /(chevron|arrow|箭头)/.test(text) && inColumn ? 'chevron'
          : /(dash|ladder|bar|短横|横条)/.test(text) && inColumn ? 'bar'
          : /(dot|circle|圆点)/.test(text) && inColumn ? 'circle' : undefined;
      if (ornament && !raw.bandCount) {
        raw.ornament = ornament;
        const ornamentColor = normalizeHexColor(hints.ornamentColor);
        if (ornamentColor) raw.ornamentColor = ornamentColor;
        const ornamentCount = num(hints.ornamentCount, 1, 16);
        if (ornamentCount !== undefined) raw.ornamentCount = Math.round(ornamentCount);
      }
      break;
    }
    case 'side-shards': {
      const shardColors = hexList(hints.colors, 6);
      const desc = `${text} ${JSON.stringify(hints)}`.toLowerCase();
      raw = {
        ...base,
        primitive: 'side-shards',
        width: num(hints.width, 0.03, 0.42) ?? pick(SIDE_SHARD_WIDTH, hints.width, SIDE_SHARD_WIDTH.medium),
        count: Math.round(num(hints.count, 2, 6) ?? 4),
        cut: hints.cut === 'angled' ? 'angled' : 'straight',
        sides: ['left', 'right', 'both'].includes(hints.sides) ? hints.sides : 'both',
      };
      if (['armpit', 'chest', 'waist'].includes(hints.startAt)) raw.startAt = hints.startAt;
      const amplitude = num(hints.amplitude, 0.01, 0.2);
      const amplitudeWord = String(hints.amplitude || '').toLowerCase();
      if (amplitude !== undefined) raw.amplitude = amplitude;
      else if (amplitudeWord in SIDE_SHARD_AMPLITUDE) raw.amplitude = SIDE_SHARD_AMPLITUDE[amplitudeWord];
      const taper = num(hints.taper, -0.6, 0.6);
      if (taper !== undefined) raw.taper = taper;
      else if (/(flare|widen|wider at|toward(s)? the hem|下摆变宽)/.test(desc)) raw.taper = 0.15;
      const seed = num(hints.seed, 0, 99999);
      if (seed !== undefined) raw.seed = Math.round(seed);
      if (shardColors.length >= 2) raw.colors = shardColors;
      if (secondaryColor && secondaryColor !== color) raw.secondaryColor = secondaryColor;
      break;
    }
    case 'geometric-mosaic': {
      const stops = hexList(hints.colors, 5);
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
      if (stops.length >= 2) raw.colors = stops;
      const fadeFrom = String(hints.fadeFrom || '').toLowerCase();
      if ((EDGES as readonly string[]).includes(fadeFrom)) {
        raw.solidEdge = fadeFrom;
        raw.extent = pick(COVERAGE_EXTENT, hints.coverage, 1);
      }
      break;
    }
    case 'paint-band': {
      const desc = `${text} ${JSON.stringify(hints)}`.toLowerCase();
      const palette = hexList(hints.colors, 4);
      const y = num(hints.position ?? hints.y, 0.05, 0.95) ?? pick(CHEST_BAND_Y, hints.position, CHEST_BAND_Y.chest);
      const heightHint = hints.thickness ?? hints.height ?? hints.width;
      const height = /(broad|wide|thick|bold|宽|粗)/.test(text)
        ? PAINT_BAND_HEIGHT.wide
        : num(heightHint, 0.03, 0.2) ?? pick(PAINT_BAND_HEIGHT, heightHint, PAINT_BAND_HEIGHT.medium);
      const arch = /(arched|arch(es|ing)? up|\barc\b|curved?|拱)/.test(`${hints.shape || ''} ${desc}`)
        && !/(straight|flat|直)/.test(`${hints.shape || ''} ${text}`);
      raw = {
        ...base,
        primitive: 'paint-band',
        y,
        height,
        curve: arch ? 0.05 : 0,
        amplitude: num(hints.amplitude, 0.005, 0.1) ?? pick(EDGE_AMPLITUDE, hints.amplitude, 0.022),
      };
      const tilt = num(hints.angle, -40, 40);
      if (tilt !== undefined && tilt !== 0) raw.angle = tilt;
      else if (/(diagonal|slanted|tilted|斜)/.test(text)) raw.angle = 8;
      if (palette.length >= 2) raw.colors = palette;
      const drops = num(hints.droplets ?? hints.splatter ?? hints.count, 0, 40);
      if (drops !== undefined) raw.count = Math.round(drops);
      else if (/(splatter|splash|spray|droplet|飞溅|喷溅|泼墨)/.test(text)) raw.count = 24;
      const size = num(hints.dotSize, 0.01, 0.1);
      if (size !== undefined) raw.dotSize = size;
      else if (/(big splatter|large droplets|飞溅)/.test(text)) raw.dotSize = 0.022;
      const seed = num(hints.seed, 0, 99999);
      if (seed !== undefined) raw.seed = Math.round(seed);
      break;
    }
    case 'chest-band': {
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
      // Several thin stacked stripes (often in alternating colors).
      const stripeColors = hexList(hints.colors, 5);
      const stripes = num(hints.count, 1, 5) ?? (stripeColors.length >= 2 ? stripeColors.length : undefined);
      if (stripes && stripes > 1) {
        raw.count = Math.round(stripes);
        if (hints.thickness === undefined && hints.width === undefined) raw.height = BAND_HEIGHT.thin * 0.7;
      }
      if (stripeColors.length >= 2) raw.colors = stripeColors;
      const bandEdge = edgeShapeFrom(hints.edge ?? hints.edgeShape, text, 'flat');
      if (['wave', 'zigzag', 'torn'].includes(bandEdge)) {
        raw.edgeShape = bandEdge;
        raw.curve = 0;
        raw.amplitude = bandEdge === 'torn' ? 0.012 : pick(EDGE_AMPLITUDE, hints.amplitude, bandEdge === 'wave' ? 0.03 : 0.022);
      }
      // "band overlapping the sash" -> draw it above the sash.
      if (/(overlap|over the|on top|覆盖|压)/.test(text)) raw.zIndex = 5;
      if (secondaryColor && secondaryColor !== color && /(line|stripe|edge|trim|细线|描边)/.test(text)) raw.secondaryColor = secondaryColor;
      break;
    }
    case 'hem-band': {
      const bandColors = hexList(hints.colors, 3);
      raw = {
        ...base,
        primitive: 'hem-band',
        count: num(hints.count, 1, 3) ?? (bandColors.length >= 2 ? bandColors.length : 1),
      };
      if (bandColors.length >= 2) raw.colors = bandColors;
      break;
    }
    case 'chevron':
      raw = { ...base, primitive: 'chevron', y: pick(CHEVRON_Y, hints.position, CHEVRON_Y.mid), direction: hints.direction === 'up' ? 'up' : 'down', count: num(hints.count, 1, 3) ?? 1 };
      break;
    case 'shoulder-yoke': {
      const yokeEdge = edgeShapeFrom(hints.edgeShape ?? hints.edge, text, 'arc');
      raw = { ...base, primitive: 'shoulder-yoke', edgeShape: yokeEdge === 'spikes' ? 'zigzag' : yokeEdge };
      if (['wave', 'zigzag', 'torn'].includes(raw.edgeShape)) {
        raw.amplitude = pick(EDGE_AMPLITUDE, hints.amplitude, raw.edgeShape === 'torn' ? 0.015 : 0.025);
        const teeth = num(hints.count, 1, 40);
        if (teeth !== undefined) raw.count = Math.round(teeth);
      }
      // Default to a shallow yoke: a full block down to the armpit is rare and
      // covers most of the print when it is wrong.
      // A number (measured from the photo) is used as is; words map to the usual depths.
      raw.depth = num(hints.depth, 0.05, 0.7) ?? pick(YOKE_DEPTH, hints.depth, YOKE_DEPTH['upper-chest']);
      // Arc direction: the builder sags the middle by default (U); "up" = the body arches up into the yoke (∩).
      if (raw.edgeShape === 'arc' || raw.edgeShape === 'v') {
        const curve = num(hints.curve, -0.3, 0.3);
        const up = String(hints.bulge || '').toLowerCase() === 'up'
          || /(arch(ed|es|ing)? up|bulg\w* up|inverted (u|arc)|拱起|上拱|向上拱)/.test(text);
        if (curve !== undefined) raw.curve = curve;
        else if (up) raw.curve = -0.07;
      }
      break;
    }
    case 'gradient-fade': {
      const stops = hexList(hints.colors, 5);
      raw = {
        ...base,
        primitive: 'gradient-fade',
        solidEdge: edge(hints.solidEdge ?? hints.largestAt, 'bottom'),
        extent: pick(COVERAGE_EXTENT, hints.coverage, 0.45),
      };
      if (stops.length >= 2) raw.colors = stops;
      // "solid block that softens into the body" -> hold the color before fading.
      const hold = num(hints.solidPortion, 0, 0.9);
      if (hold !== undefined) raw.hold = hold;
      else if (/(block|solid|色块|实色)/.test(text) && !raw.colors) raw.hold = 0.5;
      break;
    }
    case 'color-split': {
      const desc = `${text} ${JSON.stringify(hints)}`.toLowerCase();
      const sideHint = String(hints.solidColorSide ?? hints.solidEdge ?? hints.side ?? '').toLowerCase();
      // Which side of the line gets the color: hint, then the bbox, then the words.
      let solidEdge: (typeof EDGES)[number] = 'bottom';
      if ((EDGES as readonly string[]).includes(sideHint)) solidEdge = sideHint as (typeof EDGES)[number];
      else if (rel && rel.y0 < 0.08 && rel.y1 < 0.85 && rel.x1 - rel.x0 > 0.6) solidEdge = 'top';
      else if (rel && rel.y1 > 0.92 && rel.y0 > 0.1 && rel.x1 - rel.x0 > 0.6) solidEdge = 'bottom';
      else if (/(left half|左半)/.test(desc)) solidEdge = 'left';
      else if (/(right half|右半)/.test(desc)) solidEdge = 'right';
      else if (/(upper|top|shoulder|上)/.test(desc) && !/(lower|bottom|下)/.test(desc)) solidEdge = 'top';
      const edgeShape = edgeShapeFrom(hints.edge ?? hints.edgeShape, desc, 'flat');
      const spikeLength = pick(SPIKE_LENGTH, hints.spikeLength, SPIKE_LENGTH.medium);
      const horizontal = solidEdge === 'top' || solidEdge === 'bottom';
      let position = num(hints.position, 0.05, 0.95);
      if (position === undefined && rel) {
        // The bbox of a spiky block includes the spike tips; the base sits lower.
        const tips = edgeShape === 'spikes' ? spikeLength * 0.6 : 0;
        position = solidEdge === 'bottom' ? rel.y0 + tips : solidEdge === 'top' ? rel.y1 - tips : solidEdge === 'left' ? rel.x1 : rel.x0;
        position = Math.min(0.95, Math.max(0.05, position));
      }
      position ??= solidEdge === 'top' ? 0.45 : solidEdge === 'bottom' ? 0.55 : 0.5;
      raw = { ...base, primitive: 'color-split', solidEdge, edgeShape, [horizontal ? 'y' : 'x']: position };
      if (String(hints.edge || '').toLowerCase() === 'angled' || /(angled|diagonal|slanted|tilted|斜)/.test(desc)) {
        raw.angle = num(hints.angle, -40, 40) ?? 14;
      }
      if (edgeShape === 'arc' || edgeShape === 'v') raw.curve = pick(SPLIT_CURVE, hints.amplitude, SPLIT_CURVE.medium);
      if (edgeShape === 'wave' || edgeShape === 'zigzag' || edgeShape === 'torn') {
        raw.amplitude = pick(EDGE_AMPLITUDE, hints.amplitude, edgeShape === 'torn' ? EDGE_AMPLITUDE.small : EDGE_AMPLITUDE.medium);
      }
      const count = num(hints.count ?? hints.waves ?? hints.teeth ?? hints.spikes, 1, 40);
      if (count !== undefined) raw.count = Math.round(count);
      if (edgeShape === 'spikes') raw.length = spikeLength;
      const stripes = hexList(hints.stripeColors);
      if (stripes.length) raw.colors = stripes;
      else if (secondaryColor && secondaryColor !== color && /(stripe|line|trim|piping|border|条|线|描边)/.test(desc)) raw.secondaryColor = secondaryColor;
      break;
    }
    case 'side-stripes': {
      const lineColors = hexList(hints.colors);
      raw = {
        ...base,
        primitive: 'side-stripes',
        count: num(hints.count, 1, 6) ?? (lineColors.length || 2),
        width: pick(SIDE_STRIPE_WIDTH, hints.thickness ?? hints.width, SIDE_STRIPE_WIDTH.medium),
        sides: ['left', 'right'].includes(hints.sides) ? hints.sides : 'both',
      };
      if (['armpit', 'chest', 'waist'].includes(hints.startAt)) raw.startAt = hints.startAt;
      if (lineColors.length) raw.colors = lineColors;
      else if (secondaryColor && secondaryColor !== color) raw.secondaryColor = secondaryColor;
      if (/(touching|adjacent|no gap|side by side|紧挨|相连)/.test(text)) raw.gap = 0;
      break;
    }
    case 'symbol-row': {
      const desc = `${text} ${JSON.stringify(hints)}`.toLowerCase();
      const spread = ROW_SPREAD[String(hints.spread || '').toLowerCase()];
      const width = pick(SYMBOL_SIZE, hints.size, SYMBOL_SIZE.small);
      // The element box is a measurement (where the outer symbols sit); spread / position are coarse
      // words. The box wins: stars flanking a number must not be pushed out to the side seams.
      const half = Math.min(0.2, width / 2);
      const boxRow = rel && rel.x1 - rel.x0 >= 0.05
        ? { xStart: Math.min(0.5, rel.x0 + half), xEnd: Math.max(0.5, rel.x1 - half) }
        : undefined;
      raw = {
        ...base,
        primitive: 'symbol-row',
        symbol: symbolFrom(hints.symbol, desc),
        count: num(hints.count, 1, 16) ?? 5,
        width,
        y: num(hints.y, 0.05, 0.95) ?? (rel ? Math.min(0.95, Math.max(0.05, (rel.y0 + rel.y1) / 2)) : ROW_Y[String(hints.position || '').toLowerCase()] ?? ROW_Y.chest),
        xStart: boxRow ? boxRow.xStart : spread ? spread[0] : ROW_SPREAD.medium[0],
        xEnd: boxRow ? boxRow.xEnd : spread ? spread[1] : ROW_SPREAD.medium[1],
      };
      const symbolColors = hexList(hints.colors);
      if (symbolColors.length >= 2) raw.colors = symbolColors;
      const outlineColor = normalizeHexColor(hints.outlineColor) || (/(outline|border|stroke|描边)/.test(desc) ? secondaryColor || namedColorIn(desc) : undefined);
      if (outlineColor && outlineColor !== color) raw.secondaryColor = outlineColor;
      break;
    }
    case 'single-symbol': {
      const box = rel!;
      const cx = (box.x0 + box.x1) / 2;
      const symbol = symbolFrom(hints.symbol, text);
      raw = {
        ...base,
        primitive: 'symbol-row',
        symbol,
        count: 1,
        width: Math.min(0.6, Math.max(0.05, (box.x1 - box.x0) * 0.95)),
        y: Math.min(0.95, Math.max(0.05, (box.y0 + box.y1) / 2)),
        xStart: cx,
        xEnd: cx,
      };
      const outline = normalizeHexColor(hints.outlineColor) || (/(outline|border|stroke|描边)/.test(text) ? secondaryColor || namedColorIn(text) : undefined);
      if (outline && outline !== color) raw.secondaryColor = outline;
      break;
    }
    case 'side-symbols': {
      const desc = `${text} ${JSON.stringify(hints)}`.toLowerCase();
      const symbol = symbolFrom(hints.symbol, desc);
      const pos = String(hints.position || '').toLowerCase();
      let count = num(hints.count, 1, 16) ?? (symbol === 'triangle' ? 8 : /(column|row|series|stack|一列|一排)/.test(desc) ? 5 : 1);
      if (symbol !== 'triangle' && /(single|one |large|huge|partial|big|大)/.test(desc) && hints.count === undefined) count = 1;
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
      // (Triangles always sit on the seam itself.)
      if (symbol !== 'triangle') raw.x = count === 1 && symbol === 'star' ? 0.03 : 0.07;
      const symbolColors = hexList(hints.colors);
      if (symbolColors.length >= 2) raw.colors = symbolColors;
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
      const largestAt = String(hints.largestAt ?? hints.solidEdge ?? '').toLowerCase();
      const hexDots = /(hex|honeycomb|蜂窝|六边)/.test(text);
      const motifHint = String(hints.motif || '').toLowerCase();
      const extraShape = (['star', 'triangle', 'cross', 'checker'] as const).find((s) => s === motifHint)
        || (/(checker|chequer|棋盘)/.test(text) ? 'checker' : /(\bstars?\b|星)/.test(text) ? 'star' : /(\bcross(es)?\b|plus sign|十字)/.test(text) ? 'cross' : undefined);
      const resolvedDotShape = extraShape || (['circle', 'diamond', 'square', 'hexagon'].includes(motifHint) ? motifHint : motif || (hexDots ? 'hexagon' : 'circle'));
      // A specific textured dot shape (hexagon, checker, star, diamond...) almost
      // always means an all-over fabric texture, not a partial edge-fade field;
      // only the plain default 'circle' (no shape was actually identified) keeps
      // the sparser partial-coverage fallback.
      const specificShape = resolvedDotShape !== 'circle';
      raw = {
        ...base,
        primitive: 'halftone',
        dotShape: resolvedDotShape,
        solidEdge: largestAt === 'sides' ? 'left' : edge(largestAt, 'top'),
        extent: typeof hints.coverage === 'number' ? num(hints.coverage, 0.1, 1) : pick(COVERAGE_EXTENT, hints.coverage, specificShape ? 1 : 0.45),
        columns: pick(DENSITY_COLUMNS, hints.density, specificShape ? DENSITY_COLUMNS.medium : DENSITY_COLUMNS.sparse),
        minDotScale: uniform ? 1 : 0.25,
      };
      const dissolveWords = /(pixel|dissolv|disintegrat|scatter|break|broken|fade|fading|gradual|pixelat|像素|消散|碎|渐隐|渐散|渐变)/.test(text);
      const dissolve = pick(DISSOLVE, hints.dissolve, dissolveWords ? DISSOLVE.some : 0);
      if (dissolve) raw.sizeJitter = dissolve;
      if (raw.dotShape === 'checker') raw.minDotScale = Math.max(raw.minDotScale, 0.65);
      const extentHint = num(hints.extent, 0.1, 1);
      if (extentHint !== undefined) raw.extent = extentHint;
      // Dots biggest along both side seams: two mirrored fields that meet in the middle.
      const sideWords = /(both side seams?|side[ -]seams?|flanks?|lower sides?|sides? of the (body|jersey|shirt)|侧缝|两侧|侧边|侧身)/.test(text);
      const sideField = largestAt === 'sides' || (raw.dotShape === 'checker' && sideWords);
      if (sideField) {
        raw.sides = 'both';
        if (raw.solidEdge !== 'left' && raw.solidEdge !== 'right') raw.solidEdge = 'left';
        // A checkerboard needs enough cells across the body to read as a fine grid.
        raw.columns = Math.max(raw.columns, raw.dotShape === 'checker' ? 44 : 16);
        if (extentHint !== undefined) {
          raw.extent = extentHint;
        } else if (typeof hints.coverage === 'number') {
          raw.extent = num(hints.coverage, 0.1, 1)!;
        } else {
          let sideExtent: number | undefined;
          if (rel) {
            const wide = rel.x1 - rel.x0 >= 0.55;
            const nearLeft = rel.x0 <= 0.15;
            const nearRight = rel.x1 >= 0.85;
            if (!wide && (nearLeft || nearRight)) {
              // The photo shows the front half of the flank patch; reach from
              // the outer edge inward gives the half-width on each side of the seam.
              const reach = nearLeft ? rel.x1 : 1 - rel.x0;
              sideExtent = Math.min(0.34, Math.max(0.12, reach + 0.02));
            }
          }
          // A checker field on the flanks is a narrow band (coverage words are
          // about the whole body, so they would make it far too wide).
          raw.extent = sideExtent ?? (raw.dotShape === 'checker' ? 0.16 : Math.min(0.5, raw.extent ?? 0.45));
        }
      }
      // Vertical span: explicit hints, then the element bbox (e.g. a checker
      // field that only covers the lower flanks), then "lower side" wording.
      const yStartHint = num(hints.yStart, 0, 1);
      const yEndHint = num(hints.yEnd, 0, 1);
      if (yStartHint !== undefined) raw.yStart = yStartHint;
      if (yEndHint !== undefined) raw.yEnd = yEndHint;
      if (sideField && raw.yStart === undefined && raw.yEnd === undefined) {
        if (rel && rel.y1 - rel.y0 < 0.85) {
          if (rel.y0 > 0.12) raw.yStart = Math.round(Math.max(0, rel.y0 - 0.015) * 100) / 100;
          if (rel.y1 < 0.92) raw.yEnd = Math.round(Math.min(1, rel.y1 + 0.015) * 100) / 100;
        } else if (/(lower|bottom|hem|waist|下半|下摆|下侧|底部)/.test(text) && !/(full|entire|all[- ]?over|whole|整件|满)/.test(text)) {
          raw.yStart = 0.68;
        }
      }
      // A localized checker field reads closer to the reference when its
      // squares break up at the edges instead of ending on a hard line. The
      // vision model often marks dissolve "none" for a checkerboard whose
      // description still says fade / pixel, so trust those words too.
      if (raw.dotShape === 'checker' && raw.sizeJitter === undefined && (raw.yStart !== undefined || raw.yEnd !== undefined || sideField) && (dissolveWords || hints.dissolve !== 'none')) {
        raw.sizeJitter = 0.3;
      }
      break;
    }
    case 'stripe-fade': {
      const along = String(hints.orientation || '').toLowerCase() === 'along' || /(speed lines|taper|tapering|拉丝|速度线)/.test(text);
      const hintEdge = String(hints.solidEdge ?? hints.largestAt ?? hints.fadeFrom ?? '').toLowerCase();
      const solidEdge = edge(hintEdge, rel && rel.y0 < 0.1 && rel.y1 < 0.8 ? 'top' : 'bottom');
      const fades = String(hints.sizeChange || '').toLowerCase() !== 'uniform'
        && (/(fade|fading|thinner|gradual|graduated|shrink|渐|变细)/.test(text) || hints.sizeChange === 'shrinking' || along);
      raw = {
        ...base,
        primitive: 'stripe-fade',
        orientation: along ? 'along' : 'across',
        solidEdge,
        extent: coverage(solidEdge, along ? 0.7 : 0.5),
        count: Math.round(num(hints.count, 2, 40) ?? (along ? 12 : 12)),
        minDotScale: fades ? 0.15 : 1,
      };
      const thick = String(hints.thickness ?? hints.width ?? '').toLowerCase();
      if (thick in FADE_STRIPE_WIDTH) raw.width = FADE_STRIPE_WIDTH[thick];
      const tilt = num(hints.angle, -90, 90);
      if (tilt !== undefined && !along && Math.abs(tilt) <= 40 && Math.abs(tilt) > 3) raw.angle = tilt;
      const lineColors = hexList(hints.colors);
      if (lineColors.length >= 2) raw.colors = lineColors;
      break;
    }
    case 'wave-lines': {
      const styleHint = String(hints.style ?? hints.lineStyle ?? '').toLowerCase();
      const lineStyle = ['wave', 'contour', 'zigzag'].includes(styleHint) ? styleHint
        : /(contour|topograph|等高)/.test(text) ? 'contour' : /(zig-?zag|锯齿)/.test(text) ? 'zigzag' : 'wave';
      const hintEdge = String(hints.solidEdge ?? hints.fadeFrom ?? '').toLowerCase();
      const solidEdge = (EDGES as readonly string[]).includes(hintEdge) ? hintEdge : undefined;
      raw = {
        ...base,
        primitive: 'wave-lines',
        lineStyle,
        solidEdge: solidEdge ?? 'bottom',
        extent: solidEdge ? coverage(solidEdge, 0.6) : coverage('bottom', 1),
        count: Math.round(num(hints.count, 2, 60) ?? 18),
        frequency: num(hints.waves ?? hints.frequency, 0.5, 12) ?? (lineStyle === 'contour' ? 1.5 : 2.5),
        amplitude: pick(WAVE_AMPLITUDE, hints.amplitude, lineStyle === 'contour' ? WAVE_AMPLITUDE.large : WAVE_AMPLITUDE.medium),
        width: pick(WAVE_STROKE, hints.thickness ?? hints.width, WAVE_STROKE.medium),
      };
      if (/(fade|fading|thinner|渐)/.test(text)) raw.minDotScale = 0.2;
      const lineColors = hexList(hints.colors);
      if (lineColors.length >= 2) raw.colors = lineColors;
      break;
    }
    case 'scale-pattern': {
      const hintEdge = String(hints.solidEdge ?? hints.fadeFrom ?? '').toLowerCase();
      const solidEdge = (EDGES as readonly string[]).includes(hintEdge) ? hintEdge : undefined;
      raw = {
        ...base,
        primitive: 'scale-pattern',
        columns: pick(SCALE_COLUMNS, hints.size, SCALE_COLUMNS.medium),
        count: Math.round(num(hints.rings, 1, 5) ?? 3),
        secondaryColor: normalizeHexColor(hints.gapColor) || secondaryColor || normalizeHexColor(view?.baseColor) || '#FFFFFF',
      };
      if (raw.secondaryColor === color) raw.secondaryColor = normalizeHexColor(view?.baseColor) || '#FFFFFF';
      if (solidEdge) {
        raw.solidEdge = solidEdge;
        raw.extent = coverage(solidEdge, 0.4);
      }
      break;
    }
    case 'sunburst': {
      const origin = String(hints.origin ?? hints.from ?? '').toLowerCase();
      raw = {
        ...base,
        primitive: 'sunburst',
        count: Math.round(num(hints.count, 3, 40) ?? 12),
        width: pick(RAY_WIDTH, hints.rayWidth ?? hints.thickness, RAY_WIDTH.medium),
      };
      if (/(both|corners|两侧)/.test(origin)) raw.sides = 'both';
      else raw.from = anchor(origin, /(left|左)/.test(text) && !/(right|右)/.test(text) ? 'left-hem' : /(right|右)/.test(text) && !/(left|左)/.test(text) ? 'right-hem' : 'center-hem');
      const reach = String(hints.length || '').toLowerCase();
      if (reach in RAY_LENGTH) raw.length = RAY_LENGTH[reach];
      const rayColors = hexList(hints.colors);
      if (rayColors.length >= 2) raw.colors = rayColors;
      break;
    }
    case 'ornament-band': {
      const layoutHint = String(hints.layout || '').toLowerCase();
      const rows = layoutHint === 'rows' || (layoutHint !== 'side-bands' && /(all-?over|rows|whole|entire|满印|整片)/.test(text));
      const motifHint = String(hints.motif || '').toLowerCase();
      const motifName = (ORNAMENT_MOTIFS as readonly string[]).includes(motifHint)
        ? motifHint
        : ORNAMENT_MOTIF_WORDS.find(([re]) => re.test(text))?.[1] ?? 'diamond-chain';
      raw = { ...base, primitive: 'ornament-band', motif: motifName, layout: rows ? 'rows' : 'side-bands' };
      const background = normalizeHexColor(hints.backgroundColor);
      if (background && background !== color) raw.secondaryColor = background;
      const motifColors = hexList(hints.colors, 4);
      if (motifColors.length >= 2) raw.colors = motifColors;
      if (rows) {
        raw.height = pick(ORNAMENT_ROW_HEIGHT, hints.rowHeight ?? hints.size, ORNAMENT_ROW_HEIGHT.medium);
        const hintEdge = String(hints.solidEdge ?? '').toLowerCase();
        raw.solidEdge = hintEdge === 'top' ? 'top' : 'bottom';
        raw.extent = coverage(raw.solidEdge, 1);
      } else {
        raw.width = pick(ORNAMENT_BAND_WIDTH, hints.width, ORNAMENT_BAND_WIDTH.medium);
        raw.sides = ['left', 'right'].includes(hints.sides) ? hints.sides : 'both';
        if (['armpit', 'chest', 'waist'].includes(hints.startAt)) raw.startAt = hints.startAt;
      }
      break;
    }
    default:
      return null;
  }
  if (secondaryColor && ['sash', 'chevron', 'shoulder-yoke'].includes(raw.primitive) && hints.accentLines) raw.secondaryColor = secondaryColor;
  const parsed = GraphicSpecSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** Surface textures the shorts describe with the same hints as the jersey. */
const SHARED_TEXTURE_TYPES = ['pinstripes', 'geometric-mosaic', 'halftone', 'stripe-fade', 'wave-lines', 'scale-pattern', 'paint-band'];

/**
 * A shorts texture element -> graphic spec, with the jersey compiler's own
 * hint and description rules (tile shape, size, overlap, opacity, angle...).
 * Returns null for any other type.
 */
export function compileTextureElement(element: AnyRecord, id: string, regionId: string): GraphicSpec | null {
  const type = String(element?.type || '').toLowerCase();
  if (!SHARED_TEXTURE_TYPES.includes(type)) return null;
  return elementToSpec({ ...element, type }, id, regionId);
}

/** Two elements describe the same motif on front and back. */
function sameMotif(a: GraphicSpec, b: GraphicSpec) {
  // A two-sided panel on one view and a one-sided panel on the other are different graphics.
  if (a.sides !== undefined && b.sides !== undefined && (a.sides === 'both') !== (b.sides === 'both')) return false;
  // Textures held inside a yoke follow that view's yoke edge: different edges -> separate graphics.
  if (a.boundaryCurve !== undefined || b.boundaryCurve !== undefined || a.zIndex !== b.zIndex) {
    if ((a.boundaryCurve ?? 0) !== (b.boundaryCurve ?? 0) || Math.abs((a.extent ?? 0) - (b.extent ?? 0)) > 0.02) return false;
  }
  return a.primitive === b.primitive && a.color === b.color;
}

/** Side-seam graphics whose left/right copies the model may list separately. */
const PAIRED_TYPES = new Set(['side-panel', 'side-shards', 'flank-sweep', 'side-symbols', 'slash-strokes', 'side-stripes', 'ornament-band']);

/** Whether an element describes a diagonal flank sweep (needs no explicit type). */
export function isFlankSweepBase(element: AnyRecord): boolean {
  const type = String(element?.type || '').toLowerCase();
  return type === 'flank-sweep'
    || (['side-panel', 'custom-shape'].includes(type) && (looksLikeFlankSweep(element) || panelLooksLikeFlankSweepBase(element)));
}

/**
 * A separate sunburst element ("white radial rays fanning from the lower side
 * corners") next to a diagonal flank-sweep is really the fine fan lines of the
 * sweep's outer wedge (filled with that ray color). Fold the ray element into
 * the sweep's hints and remove it from the element list; a standalone sunburst
 * (rays around a logo, from the hem centre...) is left untouched.
 */
export function attachFlankWedges(elements: AnyRecord[]): AnyRecord[] {
  const bases = elements.map((e, i) => (isFlankSweepBase(e) ? i : -1)).filter((i) => i >= 0);
  if (!bases.length) return elements;
  const out = elements.slice();
  const pending = [...bases];
  const used = new Set<number>();
  elements.forEach((e, i) => {
    if (!pending.length || used.has(i) || bases.includes(i)) return;
    const type = String(e?.type || '').toLowerCase();
    if (!['sunburst', 'custom-shape'].includes(type) || !sunburstLooksLikeFlankWedge(e)) return;
    const baseIdx = pending.shift()!;
    const base = elements[baseIdx];
    const hints: AnyRecord = { ...(base.hints && typeof base.hints === 'object' ? base.hints : {}) };
    const rayColor = normalizeHexColor(e?.color)
      || (Array.isArray(e?.hints?.colors) ? normalizeHexColor(e.hints.colors[0]) : undefined);
    if (rayColor && rayColor !== normalizeHexColor(base?.color) && !normalizeHexColor(hints.secondaryColor)) {
      hints.secondaryColor = rayColor;
    }
    const count = num(e?.hints?.count ?? e?.count, 1, 40);
    if (hints.fanCount === undefined) hints.fanCount = count !== undefined ? Math.round(count) : 12;
    out[baseIdx] = { ...base, hints };
    used.add(i);
  });
  return out.filter((_, i) => !used.has(i));
}

/** Logos, crests, wordmarks and numbers are added by the user, never rebuilt as artwork. */
const LOGO_LIKE = /(logo|crest|emblem|badge|wordmark|lettering|typography|team name|sponsor|number|徽标|队徽|标志|文字|号码)/i;
/** A "yoke" that is really just a thin line along the collar/armhole. */
const TRIM_LIKE = /(piping|binding|stripe along|line along|outline along|滚边|包边|细线)/i;

/** Logo / crest / lettering element (added by the user as decals, never rebuilt). */
export function isLogoElement(e: AnyRecord): boolean {
  const type = String(e?.type || '').toLowerCase();
  const text = `${e?.description || ''}`;
  // A decorative motif does not become a logo just because it is described
  // relative to a nearby wordmark. Preserve independently drawable stars,
  // bolts, diamonds and shards; only suppress the actual brand/letterform.
  const independentMotif = /(\bstars?\b|\bbolts?\b|lightning|diamonds?|triangles?|shards?|motifs?|ornaments?|\bstar[- ]cluster\b|星星?|闪电|菱形|三角形|碎片|装饰图形)/i.test(text);
  if (type === 'custom-shape' && independentMotif) return false;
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
    const paired = PAIRED_TYPES.has(type) || isFlankSweepBase(e);
    if (!paired || e?.hints?.sides) {
      out.push(e);
      return;
    }
    const side = sideOf(e);
    if (!side) { out.push(e); return; }
    const twin = withColor.findIndex((o, j) => j > i && !used.has(j)
      && (String(o?.type || '').toLowerCase() === type || (isFlankSweepBase(e) && isFlankSweepBase(o)))
      && normalizeHexColor(o?.color) === normalizeHexColor(e?.color)
      && sideOf(o) && sideOf(o) !== side);
    if (twin >= 0) used.add(twin);
    // Jerseys are symmetric by default: a single listed copy means both sides,
    // unless the model said otherwise with hints.sides. A diagonal flank sweep
    // may genuinely sit on only one flank: its bbox side is trusted.
    const flank = isFlankSweepBase(e);
    const sides = twin >= 0 || !flank ? 'both' : side;
    out.push({ ...e, hints: { ...(e.hints || {}), sides } });
  });
  return out;
}

/** Share of `inner`'s area that lies inside `outer`. */
function insideRatio(inner: { x: number; y: number; width: number; height: number }, outer: { x: number; y: number; width: number; height: number }): number {
  const w = Math.max(0, Math.min(inner.x + inner.width, outer.x + outer.width) - Math.max(inner.x, outer.x));
  const h = Math.max(0, Math.min(inner.y + inner.height, outer.y + outer.height) - Math.max(inner.y, outer.y));
  return (w * h) / Math.max(1e-6, inner.width * inner.height);
}

/**
 * Whether a texture element is printed inside the shoulder yoke. The boxes decide when both are
 * known (the description wording varies by model: "upper chest panel", "on the yoke"...); without
 * boxes the description, and finally a top-anchored texture ending near the yoke's lower edge.
 */
function textureInYoke(element: AnyRecord, spec: GraphicSpec, yokeBox: ReturnType<typeof toBox>, yokeDepth: number): boolean {
  const box = toBox(element?.bbox ?? element?.hints?.bbox);
  if (box && yokeBox) return insideRatio(box, yokeBox) >= 0.6;
  if (/(yoke|shoulder|肩)/i.test(String(element?.description || ''))) return true;
  return !box && spec.solidEdge === 'top' && (spec.extent ?? 1) <= yokeDepth + 0.12;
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
    const elements: AnyRecord[] = normalizeSideElements(attachFlankWedges(Array.isArray(view.elements) ? view.elements : []), view);
    elements.forEach((element, index) => {
      const spec = elementToSpec(element, `ref-${side}-${index + 1}`, regionId, view);
      if (spec) specs.push(spec);
      else unresolved.push({
        side,
        type: String(element?.type || 'unknown'),
        color: normalizeHexColor(element?.color),
        description: String(element?.description || ''),
        hints: element?.hints && typeof element.hints === 'object' ? element.hints : undefined,
      });
    });
    // The vision prompt tells the model to put a whole-panel print ONLY in
    // the dedicated `artwork` field, never duplicated into `elements` (shorts
    // already read `artwork` directly in compileShortsReference; the jersey
    // side only scanned `elements`, so a model that correctly obeys the
    // instruction left nothing here for planReferenceArtwork to find and the
    // print was silently dropped). Add it from `artwork` when the model did
    // not also list it as a complex-artwork element (avoid a duplicate job).
    const art = (view.artwork && typeof view.artwork === 'object' ? view.artwork : undefined) as AnyRecord | undefined;
    if (art?.present === true && !unresolved.some((u) => u.side === side && u.type === 'complex-artwork')) {
      unresolved.push({
        side,
        type: 'complex-artwork',
        color: normalizeHexColor(Array.isArray(art.colors) ? art.colors[0] : art.color),
        description: String(art.description || 'printed artwork'),
        hints: {
          printKind: art.printKind,
          colors: art.colors,
          bbox: art.bbox,
          wholePrint: true,
        },
      });
    }
    // A dot / tile texture sitting ON the shoulder yoke stays inside it and above it.
    const specOf = (index: number) => specs.find((s) => s.id === `ref-${side}-${index + 1}`);
    const yokeIndex = elements.findIndex((_, index) => specOf(index)?.primitive === 'shoulder-yoke');
    const yoke = yokeIndex >= 0 ? specOf(yokeIndex) : undefined;
    if (yoke) {
      const yokeBox = toBox(elements[yokeIndex]?.bbox ?? elements[yokeIndex]?.hints?.bbox);
      elements.forEach((element, index) => {
        const spec = specOf(index);
        if (!spec || !['halftone', 'geometric-mosaic'].includes(spec.primitive)) return;
        if (!textureInYoke(element, spec, yokeBox, yoke.depth ?? 0.22)) return;
        spec.solidEdge = 'top';
        // Follow a curved (arc) yoke edge so the texture neither leaves the yoke nor stops short of it.
        const arc = yoke.edgeShape === undefined || yoke.edgeShape === 'arc' ? (yoke.curve ?? 0.08) : 0;
        // A curved boundary keeps whole motifs inside the edge; a flat one keeps the old small overlap.
        spec.extent = Math.min(1, (yoke.depth ?? 0.22) + (arc ? 0.01 : 0.03) + Math.max(0, arc));
        if (arc) spec.boundaryCurve = arc;
        spec.zIndex = 3;
        spec.sides = undefined;
      });
    }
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
      } else if (backSpec && (spec.primitive === 'side-panel' || spec.primitive === 'side-shards' || spec.primitive === 'side-stripes' || spec.primitive === 'flank-sweep') && spec.sides !== 'both') {
        counterpart = backSpec.sides === spec.sides ? 'same' : 'mirror';
      } else if (backSpec && spec.primitive === 'color-split' && (spec.solidEdge === 'left' || spec.solidEdge === 'right')) {
        // Half-and-half bodies: trust which half the back view colors.
        counterpart = backSpec.solidEdge === spec.solidEdge ? 'same' : 'mirror';
      } else {
        const asymmetric = spec.primitive === 'sash'
          || ((spec.primitive === 'side-panel' || spec.primitive === 'side-shards' || spec.primitive === 'side-stripes' || spec.primitive === 'flank-sweep') && spec.sides !== 'both')
          || (spec.primitive === 'color-split' && (spec.solidEdge === 'left' || spec.solidEdge === 'right'));
        counterpart = asymmetric ? 'mirror' : 'same';
      }
      graphics.push({ ...spec, id: spec.id.replace('ref-front', 'ref'), counterpart });
    } else if (backVisible && ['sash', 'chest-band'].includes(spec.primitive)) {
      // The vision model often reports a large diagonal/cross-body element
      // (sash, chest-band) on only the front, even on sets that clearly carry
      // the same band on the back too — this has repeatedly cost the back its
      // sash in practice. Default to mirroring it rather than silently
      // dropping it from the back; flag the guess so it is easy to spot and
      // remove if this particular design genuinely is front-only.
      notes.push(`${spec.primitive} "${spec.id}" was only found on the front; mirrored it onto the back as a default guess since the back did not show a matching element — verify against the reference and remove it from the back if the design is genuinely front-only.`);
      graphics.push({ ...spec, id: spec.id.replace('ref-front', 'ref'), counterpart: 'mirror' });
    } else {
      graphics.push(spec);
    }
  }
  backSpecs.forEach((spec, i) => { if (!usedBack.has(i)) graphics.push(spec); });
  return { colors, graphics, unresolved, notes };
}

