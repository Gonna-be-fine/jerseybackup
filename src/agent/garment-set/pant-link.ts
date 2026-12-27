import { GraphicSpecSchema, type GraphicPrimitive, type GraphicSpec } from '../graphics/garment-graphics';
import type { JerseyDesignDocumentV2 } from '../schemas/jersey-design-document-v2.schema';

/**
 * Deterministic jersey -> pant translation for a suit.
 *
 * No model call: the pant inherits the jersey's base color and the graphics
 * that make sense on an unfolded leg piece. Jersey side panels / side stripes
 * become seam panels / seam stripes down the outer leg seam; without one, a
 * thin seam stripe in the jersey trim color keeps the set connected.
 * Anything that depends on upper-body anchors (sash, shoulder yoke, chest
 * band...) is reported as skipped instead of being forced onto the legs.
 * The result is a baseline the pant Agent may restyle.
 */

type Pattern = JerseyDesignDocumentV2['layers']['patterns'][number];

export interface PantLinkOptions {
  /** [primary, counterpart] leg regions; graphics are built on the first and mirrored. */
  legRegionIds: [string, string];
  /** Solid trim regions colored with the trim color (none on the parametric pant template). */
  trimRegionIds: string[];
  /** Primitives the pant template accepts. */
  allowedPrimitives: GraphicPrimitive[];
  /** Fixed leg-opening trim height (fraction of leg height); hem graphics start above it. 0 when none. */
  hemTrimHeight: number;
}

export interface PantLinkSkip {
  id: string;
  primitive?: string;
  reason: string;
}

export interface PantLinkPlan {
  colorControls: Record<string, string>;
  graphics: GraphicSpec[];
  patterns: Pattern[];
  /** Short Chinese notes on carried-over colors and patterns (graphics are labelled after rendering). */
  mapped: string[];
  skipped: PantLinkSkip[];
}

const HEX = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const UPPER_BODY_REGIONS = ['FRONT_BODY', 'BACK_BODY'];
const TRIM_SOURCE_REGIONS = ['COLLAR', 'LEFT_SLEEVE', 'RIGHT_SLEEVE'];
/** Jersey side elements: they map to seam graphics on the legs. */
const SIDE_PRIMITIVES: GraphicPrimitive[] = ['side-panel', 'side-stripes'];
/** Jersey primitives with a leg counterpart (side elements included). */
const LEG_COUNTERPARTS: GraphicPrimitive[] = [...SIDE_PRIMITIVES, 'chevron', 'side-symbols'];
/** Below this RGB distance a trim color would disappear on the leg base color. */
const MIN_TRIM_DISTANCE = 60;

const PRIMITIVE_LABELS: Partial<Record<GraphicPrimitive, string>> = {
  'hem-band': '下摆条 → 裤脚条',
  'gradient-fade': '渐变',
  halftone: '网点',
  pinstripes: '竖纹',
  'geometric-mosaic': '几何拼块',
  'stripe-fade': '渐变条纹',
  'wave-lines': '波浪线纹',
  'scale-pattern': '鱼鳞波纹',
  'color-split': '上下拼色',
  'seam-panel': '侧片 → 裤侧拼片',
  'seam-stripes': '侧边条 → 裤侧条',
  waistband: '腰头',
  'symbol-row': '一排图案',
  'leg-chevron': '人字纹 → 裤腿V形纹',
  'seam-symbols': '侧边符号 → 裤侧符号',
  'leg-sash': '裤腿斜带',
  'paint-band': '手绘笔刷条',
};

export function describePantGraphic(spec: Pick<GraphicSpec, 'primitive'> & { id?: string }): string {
  if (spec.id === 'pant-seam-trim') return '裤侧条（取上衣镶边色）';
  return PRIMITIVE_LABELS[spec.primitive] || spec.primitive;
}

export function normalizeHex(value?: string | null): string | null {
  if (!value || !HEX.test(value.trim())) return null;
  const v = value.trim().slice(1);
  const full = v.length === 3 ? v.split('').map((c) => c + c).join('') : v;
  return '#' + full.toUpperCase();
}

function rgb(hex: string): [number, number, number] {
  const v = parseInt(hex.slice(1), 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

export function rgbDistance(a: string, b: string): number {
  const [r1, g1, b1] = rgb(a);
  const [r2, g2, b2] = rgb(b);
  return Math.hypot(r1 - r2, g1 - g2, b1 - b2);
}

function luminance(hex: string): number {
  const [r, g, b] = rgb(hex).map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function pickLegBaseColor(jersey: JerseyDesignDocumentV2): string {
  const controls = jersey.layers.colorControls || {};
  return (
    normalizeHex(controls.FRONT_BODY) ||
    normalizeHex(controls.BACK_BODY) ||
    normalizeHex(jersey.visualDesignSystem?.palette?.[0]?.color) ||
    '#111827'
  );
}

/**
 * Trim = the jersey's side element color, else its collar/sleeve trim, else a
 * hem band, else a palette accent; always distinct from the leg base. Null
 * when the jersey has no usable trim color.
 */
export function findTrimColor(jersey: JerseyDesignDocumentV2, base: string): string | null {
  const graphics = jersey.layers.graphics || [];
  const candidates: Array<string | null | undefined> = [];
  for (const g of graphics.filter((item) => SIDE_PRIMITIVES.includes(item.primitive))) {
    candidates.push(g.colors?.[0], g.color, g.secondaryColor);
  }
  for (const regionId of TRIM_SOURCE_REGIONS) candidates.push(jersey.layers.colorControls?.[regionId]);
  for (const g of graphics.filter((item) => item.primitive === 'hem-band')) candidates.push(g.color);
  const palette = jersey.visualDesignSystem?.palette || [];
  const accentFirst = [...palette].sort((a, b) => Number(/accent|点缀|辅助/i.test(b.role)) - Number(/accent|点缀|辅助/i.test(a.role)));
  for (const entry of accentFirst) candidates.push(entry.color);

  for (const raw of candidates) {
    const color = normalizeHex(raw);
    if (color && rgbDistance(color, base) >= MIN_TRIM_DISTANCE) return color;
  }
  return null;
}

/** findTrimColor with a black/white fallback by base luminance. */
export function pickTrimColor(jersey: JerseyDesignDocumentV2, base: string): string {
  return findTrimColor(jersey, base) || (luminance(base) > 0.4 ? '#111827' : '#FFFFFF');
}

/** First graphic per primitive, front body first, so front/back counterparts are not doubled. */
function sourceGraphics(jersey: JerseyDesignDocumentV2): GraphicSpec[] {
  const graphics = [...(jersey.layers.graphics || [])];
  const rank = (g: GraphicSpec) => {
    const index = UPPER_BODY_REGIONS.indexOf(g.regionId);
    return index < 0 ? UPPER_BODY_REGIONS.length : index;
  };
  graphics.sort((a, b) => rank(a) - rank(b));
  const seen = new Set<GraphicPrimitive>();
  const result: GraphicSpec[] = [];
  for (const g of graphics) {
    if (seen.has(g.primitive)) continue;
    seen.add(g.primitive);
    result.push(g);
  }
  return result;
}

function isSkip(value: GraphicSpec | PantLinkSkip): value is PantLinkSkip {
  return 'reason' in value;
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** Jersey side-panel / side-stripes / chevron / side-symbols -> their leg counterpart fields. */
function seamFields(spec: GraphicSpec): Record<string, unknown> | null {
  if (spec.primitive === 'side-panel') {
    return {
      primitive: 'seam-panel',
      // A jersey side panel is one side of the body; on a leg the panel straddles the seam.
      width: clamp((spec.width ?? 0.14) * 0.8, 0.05, 0.22),
      taper: spec.taper,
      panelShape: spec.panelShape,
      curve: spec.curve === undefined ? undefined : clamp(spec.curve * 0.6, -0.3, 0.3),
      cut: spec.cut,
      secondaryColor: spec.secondaryColor,
      accentLines: spec.accentLines,
      edgeWidth: spec.edgeWidth,
      colors: spec.colors,
      edgeShape: spec.edgeShape === 'wave' || spec.edgeShape === 'zigzag' || spec.edgeShape === 'spikes' || spec.edgeShape === 'torn' ? spec.edgeShape : undefined,
      amplitude: spec.edgeShape ? spec.amplitude : undefined,
      count: spec.edgeShape ? spec.count : undefined,
    };
  }
  if (spec.primitive === 'side-stripes') {
    return {
      primitive: 'seam-stripes',
      count: spec.count,
      width: spec.width === undefined ? undefined : clamp(spec.width, 0.006, 0.03),
      gap: spec.gap,
      secondaryColor: spec.secondaryColor,
      colors: spec.colors,
    };
  }
  if (spec.primitive === 'chevron') {
    return {
      primitive: 'leg-chevron',
      direction: spec.direction,
      angle: spec.angle === undefined ? undefined : Math.abs(spec.angle),
      width: spec.width === undefined ? undefined : clamp(spec.width, 0.02, 0.08),
      count: spec.count,
      gap: spec.gap,
      secondaryColor: spec.secondaryColor,
    };
  }
  if (spec.primitive === 'side-symbols') {
    return {
      primitive: 'seam-symbols',
      symbol: spec.symbol,
      count: spec.count,
      width: spec.width === undefined ? undefined : clamp(spec.width, 0.03, 0.1),
      angle: spec.angle,
      colors: spec.colors,
      secondaryColor: spec.secondaryColor,
    };
  }
  return null;
}

function translateGraphic(spec: GraphicSpec, options: PantLinkOptions): GraphicSpec | PantLinkSkip {
  const skip = (reason: string): PantLinkSkip => ({ id: spec.id, primitive: spec.primitive, reason });
  const seam = LEG_COUNTERPARTS.includes(spec.primitive) ? seamFields(spec) : null;
  const primitive = (seam?.primitive as GraphicPrimitive | undefined) || spec.primitive;
  if (!options.allowedPrimitives.includes(primitive)) {
    return skip('依赖肩部、腋下或胸部等上衣部位，裤子模板不适用');
  }
  if (primitive === 'color-split' && (spec.solidEdge === 'left' || spec.solidEdge === 'right')) {
    return skip('左右拼色在展开的裤腿上方向不明确');
  }

  const base = {
    id: ('pant-' + primitive).slice(0, 30),
    regionId: options.legRegionIds[0],
    color: spec.color,
    opacity: spec.opacity,
    counterpart: 'mirror',
  };
  // Seam graphics keep only the fields that mean the same on a leg; the
  // jersey's armpit/seam-relative ones (startAt, sides, x, ornaments) do not.
  const next: Record<string, unknown> = seam ? { ...base, ...seam } : { ...spec, ...base };
  if (spec.primitive === 'hem-band') {
    // A fixed leg-opening trim (if the template has one) sits on top of the leg: start above it.
    if (options.hemTrimHeight > 0) next.offset = Math.min(0.5, (spec.offset || 0) + options.hemTrimHeight + 0.01);
  }
  const parsed = GraphicSpecSchema.safeParse(next);
  if (!parsed.success) {
    return skip('参数无法用于裤子：' + parsed.error.issues.map((i) => i.message).join('; ').slice(0, 120));
  }
  return parsed.data;
}

function translatePattern(pattern: Pattern, options: PantLinkOptions): Pattern | null {
  const coversBody = pattern.targetMode === 'all' ||
    pattern.targetPartIds.some((id) => UPPER_BODY_REGIONS.includes(id));
  if (!coversBody) return null;
  return {
    ...pattern,
    id: pattern.id ? ('pant-' + pattern.id).slice(0, 40) : undefined,
    targetMode: 'parts',
    targetPartIds: [...options.legRegionIds],
  };
}

export function planPantFromJersey(jersey: JerseyDesignDocumentV2, options: PantLinkOptions): PantLinkPlan {
  const base = pickLegBaseColor(jersey);
  const trim = findTrimColor(jersey, base);
  const colorControls: Record<string, string> = {};
  for (const id of options.legRegionIds) colorControls[id] = base;
  for (const id of options.trimRegionIds) colorControls[id] = trim || pickTrimColor(jersey, base);

  const mapped = [`裤身主色 ${base}（取自上衣衣身）`];
  const skipped: PantLinkSkip[] = [];
  const graphics: GraphicSpec[] = [];
  for (const spec of sourceGraphics(jersey)) {
    const translated = translateGraphic(spec, options);
    if (isSkip(translated)) {
      skipped.push(translated);
      continue;
    }
    graphics.push(translated);
  }

  // No jersey side element: a thin seam stripe in the jersey trim color keeps the set connected.
  const hasSeamGraphic = graphics.some((g) => g.primitive === 'seam-stripes' || g.primitive === 'seam-panel' || g.primitive === 'seam-symbols');
  if (!hasSeamGraphic && trim && options.allowedPrimitives.includes('seam-stripes')) {
    const parsed = GraphicSpecSchema.safeParse({
      id: 'pant-seam-trim',
      primitive: 'seam-stripes',
      regionId: options.legRegionIds[0],
      color: trim,
      count: 1,
      width: 0.016,
      counterpart: 'mirror',
    });
    if (parsed.success) graphics.push(parsed.data);
  }

  const patterns: Pattern[] = [];
  for (const pattern of jersey.layers.patterns || []) {
    const translated = translatePattern(pattern, options);
    if (translated) {
      patterns.push(translated);
      mapped.push('图案 ' + (pattern.name || pattern.brief));
    }
  }

  const freeOverlays = new Set(
    (jersey.layers.overlays || []).filter((o) => !o.groupId && UPPER_BODY_REGIONS.includes(o.regionId)).map((o) => o.id),
  );
  if (freeOverlays.size) {
    skipped.push({ id: Array.from(freeOverlays).slice(0, 5).join(','), reason: `${freeOverlays.size} 个手绘/图片图层只属于上衣，未同步到裤子` });
  }
  if ((jersey.layers.texts || []).length || (jersey.layers.decals || []).length) {
    skipped.push({ id: 'texts-decals', reason: '上衣的文字与队徽不自动带到裤子；需要时可单独让 AI 在裤子上添加' });
  }

  return { colorControls, graphics, patterns, mapped, skipped };
}
