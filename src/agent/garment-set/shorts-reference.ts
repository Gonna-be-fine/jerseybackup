import { GRAPHIC_SYMBOLS, GraphicSpecSchema, type GraphicSpec } from '../graphics/garment-graphics';
import { compileTextureElement, normalizeHexColor, panelEdgeFrom } from '../graphics/reference-compiler';
import { describeTextCalls, type LegTextCall } from '../graphics/reference-lettering';
import type { JerseyDesignDocumentV2 } from '../schemas/jersey-design-document-v2.schema';

/**
 * Reference shorts -> exact tool calls for the shorts Agent.
 *
 * The vision model describes the shorts of a reference photo in a small
 * vocabulary (side stripes / side panel, waistband, cuffs, textures, an
 * optional print). This compiler turns it into set_region_color and
 * add_graphic arguments on the left leg (mirrored on the right leg), the same
 * way compileReferenceAnalysis does for the jersey. The Agent then makes
 * exactly these calls (see buildShortsRealizationPrompt).
 */

type AnyRecord = Record<string, any>;

export interface CompiledShortsReference {
  /** false when the photo shows no shorts. */
  present: boolean;
  colors: Record<string, string>;
  graphics: GraphicSpec[];
  /** Shapes the graphics library cannot express: the Agent draws them with add_panel_overlay. */
  shapes: Array<{
    type: string;
    color?: string;
    description: string;
    bbox?: number[];
    /** [top, bottom] on the leg (0 = waist, 1 = hem), from the photo. */
    legY?: [number, number];
    /** The shape sits on the outer side seam in the photo. */
    onSeam?: boolean;
  }>;
  /** Print the vectors cannot draw (camo, marble...), recreated as image artwork. */
  artwork?: { description: string; printKind: 'repeat' | 'placement'; colors: string[] };
  /** The reference shorts carry lettering / numbers / logos (not recreated). */
  hasLettering: boolean;
  /** The side-panel ornament symbol was not named by the photo (the jersey's may be used). */
  ornamentSymbolGuessed?: boolean;
  /** Short Chinese labels of what was recognised (for the reply). */
  summary: string[];
  notes: string[];
}

const STRIPE_WIDTH: Record<string, number> = { thin: 0.008, medium: 0.014, wide: 0.022 };
const PANEL_WIDTH: Record<string, number> = { thin: 0.06, medium: 0.1, wide: 0.16 };
const START_Y: Record<string, number> = { waist: 0, hip: 0.18, 'mid-thigh': 0.4 };
const PANEL_SHAPES = ['straight', 'flare', 'bow', 'crescent', 'hourglass'];
const TEXTURE_TYPES = ['gradient-fade', 'halftone', 'pinstripes', 'color-split', 'geometric-mosaic', 'symbol-row', 'stripe-fade', 'wave-lines', 'scale-pattern', 'paint-band'];
/** Textures compiled with the jersey compiler's hint rules. */
const COMPILED_TEXTURES = ['pinstripes', 'geometric-mosaic', 'halftone', 'stripe-fade', 'wave-lines', 'scale-pattern', 'paint-band'];
const SASH_TYPES = ['leg-sash', 'sash'];
const CHEVRON_TYPES = ['leg-chevron', 'chevron'];
const SYMBOL_TYPES = ['seam-symbols', 'side-symbols', 'symbols'];
const SASH_WIDTH: Record<string, number> = { thin: 0.06, medium: 0.1, wide: 0.16 };
/** Free shapes the library draws as a seam symbol when they sit on the side seam. */
const SHAPE_SYMBOLS: Array<[RegExp, string]> = [
  [/bolt|lightning|闪电/i, 'bolt'],
  [/\bstar|星/i, 'star'],
  [/diamond|菱/i, 'diamond'],
  [/chevron|arrow|箭头/i, 'chevron'],
  [/triangle|三角/i, 'triangle'],
  [/circle|\bdot|圆/i, 'circle'],
];

const round2 = (v: number) => Math.round(v * 100) / 100;

/** An element describing motifs printed INSIDE the side panel (not a free shape). */
const PANEL_ORNAMENT = /\b(inside|within|in|on|along) (the |a |each )?[\w\s/-]{0,30}?(side )?(panel|insert)s?\b|\bpanels? (is |are )?(filled|decorated|printed)|ornament|侧片.{0,8}(花纹|点缀|图案)|(花纹|点缀|图案).{0,8}侧片/i;
const ORNAMENT_SYMBOLS: Array<[RegExp, string]> = [[/hatch|slash|diagonal (bars|dashes)|斜线/i, 'slash'], ...SHAPE_SYMBOLS];
const ORNAMENT_SYMBOL_NAMES = ['star', 'diamond', 'circle', 'chevron', 'slash', 'bolt', 'triangle'];
const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

function readBox(value: unknown): [number, number, number, number] | null {
  if (!Array.isArray(value) || value.length !== 4) return null;
  const b = value.map(Number);
  if (!b.every(Number.isFinite) || b[2] <= b[0] || b[3] <= b[1]) return null;
  return b as [number, number, number, number];
}

/**
 * Where a shape of the photo sits on one unfolded leg. The photo shows each
 * leg's front, its outer edge being the side seam (the image-left leg's left
 * edge, the image-right leg's right edge).
 */
function placeOnLeg(bbox: number[] | undefined, shortsBox: [number, number, number, number] | null, description: string) {
  const b = readBox(bbox);
  if (!b || !shortsBox) return null;
  const [s0, s1, s2, s3] = shortsBox;
  const legW = (s2 - s0) / 2;
  const cx = ((b[0] + b[2]) / 2 - s0) / (s2 - s0);
  if (cx < 0 || cx > 1) return null;
  const outerGap = (cx < 0.5 ? b[0] - s0 : s2 - b[2]) / legW;
  const top = clamp((b[1] - s1) / (s3 - s1), 0, 1);
  const bottom = clamp((b[3] - s1) / (s3 - s1), 0, 1);
  if (bottom <= top) return null;
  return {
    onSeam: outerGap <= 0.2 || (/seam|side|outer|flank|侧/i.test(description) && outerGap <= 0.35),
    legY: [round2(top), round2(bottom)] as [number, number],
    // A photo leg is about half the unfolded leg, and a seam shape also
    // wraps a little onto the back half that the photo does not show.
    width: round2(clamp(((b[2] - b[0]) / legW) * 0.7, 0.03, 0.35)),
  };
}

function colorDistance(a: string, b: string): number {
  const v = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const [x, y] = [v(a), v(b)];
  return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
}

const DIAGONAL = /diagonal|slant|angled|oblique|\btilted|斜/i;
const LEG_EDGES = ['top', 'bottom'];

/**
 * Shorts pinstripes / tiles / dots from the shorts' OWN recognition: the
 * hints (when the vision model gave them) and the description ("hexagon
 * grid", "shard mosaic", "diagonal pinstripes") go through the jersey
 * compiler rules, then leg-specific placement is applied.
 */
function compileShortsTexture(
  element: AnyRecord,
  type: string,
  colors: string[],
  hints: AnyRecord,
  placement?: { place: ReturnType<typeof placeOnLeg>; shortsBox: [number, number, number, number] | null },
): GraphicSpec | null {
  // Hint keys may sit on the element itself or under "hints".
  const { type: _t, color: _c, description: _d, hints: _h, bbox: _b, ...topLevel } = element || {};
  const mergedHints: AnyRecord = { ...topLevel, ...hints };
  if (mergedHints.colors === undefined && colors.length > 1) mergedHints.colors = colors;
  const spec = compileTextureElement(
    { type, color: colors[0], description: element?.description, hints: mergedHints },
    'ref-' + type,
    'LEFT_PANT',
  );
  if (!spec) return null;
  const next: Record<string, unknown> = { ...spec };
  const text = String(element?.description || '');
  if (type === 'pinstripes') {
    // "Diagonal" without an angle hint: a moderate slant (mirrored on the other leg).
    if (mergedHints.angle === undefined && DIAGONAL.test(text)) next.angle = 30;
    next.opacity = 0.7;
  } else if (type === 'halftone') {
    const edge = String(mergedHints.largestAt ?? mergedHints.solidEdge ?? '').toLowerCase();
    const motifHint = String(mergedHints.motif ?? '').toLowerCase();
    const checker = spec.dotShape === 'checker' || motifHint === 'checker' || /(checker|chequer|棋盘)/i.test(text);
    const place = placement?.place ?? null;
    const shortsBox = placement?.shortsBox ?? null;
    const box = readBox(element?.bbox) ?? readBox(mergedHints.bbox);
    // A field on the side of the shorts: the outer hip / side seam wraps the
    // unfolded leg, so anchor it on the seam instead of the hem or waist.
    const sideField = edge === 'sides' || edge === 'seam'
      || /(side seam|side panels?|outer (side|hip|seam|leg)|hip|flank|along the side|side of the (leg|legs|shorts|pants)|侧缝|侧边|裤侧|侧片|胯|髋|腰侧)/i.test(text)
      || Boolean(place?.onSeam);
    if (sideField) {
      // Half-width of the band on each side of the seam. A box on ONE leg is a
      // fraction of the whole shorts width; the unfolded leg also wraps the
      // back half that the front photo does not show.
      let extent = checker ? 0.16 : 0.14;
      if (box && shortsBox && box[2] - box[0] < 0.55 * (shortsBox[2] - shortsBox[0])) {
        extent = Math.max(0.1, Math.min(0.3, ((box[2] - box[0]) / (shortsBox[2] - shortsBox[0])) * 1.15));
      } else if (typeof mergedHints.coverage === 'number' && Number.isFinite(mergedHints.coverage)) {
        extent = Math.max(0.1, Math.min(0.3, mergedHints.coverage / 2));
      }
      next.seamCentered = true;
      delete next.sides;
      delete next.solidEdge;
      next.extent = round2(extent);
      const cols = Number(next.columns);
      // Enough columns across the unfolded leg so a checkerboard stays a fine grid.
      next.columns = Math.max(Number.isFinite(cols) ? cols : 0, checker ? 44 : 16);
      const legY = place?.legY;
      const numOr = (v: unknown): number | undefined => {
        const n = Number(v);
        return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : undefined;
      };
      let yStart = numOr(mergedHints.yStart);
      let yEnd = numOr(mergedHints.yEnd);
      if (yStart === undefined && yEnd === undefined) {
        if (legY && legY[1] - legY[0] >= 0.04 && legY[1] - legY[0] <= 0.9) {
          yStart = round2(Math.max(0, legY[0] - 0.01));
          yEnd = round2(Math.min(1, legY[1] + 0.01));
        } else if (/(upper|top|waist|hip|上|腰|胯|髋)/i.test(text) || (checker && /side panels?/i.test(text))) {
          // A checkerboard on the shorts' side panels is the hip patch (it
          // may still be described as reaching the hem along the panel).
          yStart = 0.04;
          yEnd = 0.3;
        } else if (/(lower|bottom|hem|thigh|下|裤脚)/i.test(text)) {
          yStart = 0.68;
          yEnd = 0.98;
        } else if (checker) {
          yStart = 0.04;
          yEnd = 0.3;
        } else {
          yStart = 0.04;
          yEnd = 0.5;
        }
      }
      if (yStart !== undefined) next.yStart = yStart;
      if (yEnd !== undefined) next.yEnd = yEnd;
      if (checker && next.sizeJitter === undefined) next.sizeJitter = 0.3;
      next.opacity = checker ? 1 : 0.8;
    } else {
      // Dots grow toward the hem unless the photo says otherwise; "sides" has no meaning on a leg.
      next.solidEdge = LEG_EDGES.includes(edge) ? edge : 'bottom';
      delete next.sides;
      next.opacity = checker ? 1 : 0.7;
      const legY = place?.legY;
      if (legY && legY[1] - legY[0] < 0.9) {
        if (next.yStart === undefined) next.yStart = round2(Math.max(0, legY[0] - 0.01));
        if (next.yEnd === undefined) next.yEnd = round2(Math.min(1, legY[1] + 0.01));
      }
      if (checker && next.sizeJitter === undefined && (next.yStart !== undefined || next.yEnd !== undefined)) next.sizeJitter = 0.3;
    }
  }
  const parsed = GraphicSpecSchema.safeParse(next);
  return parsed.success ? parsed.data : null;
}

const clampInt = (value: unknown, min: number, max: number, fallback: number) => {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

function hexList(...values: unknown[]): string[] {
  const out: string[] = [];
  for (const value of values.flat()) {
    const hex = normalizeHexColor(value);
    if (hex && !out.includes(hex)) out.push(hex);
  }
  return out;
}

export function compileShortsReference(
  shorts: unknown,
  legRegionIds: [string, string] = ['LEFT_PANT', 'RIGHT_PANT'],
): CompiledShortsReference {
  const empty: CompiledShortsReference = { present: false, colors: {}, graphics: [], shapes: [], hasLettering: false, summary: [], notes: [] };
  const s = (shorts && typeof shorts === 'object' ? shorts : {}) as AnyRecord;
  if (s.present !== true) return empty;

  const [leg, otherLeg] = legRegionIds;
  const base = normalizeHexColor(s.baseColor) || '#111827';
  const result: CompiledShortsReference = {
    present: true,
    colors: { [leg]: base, [otherLeg]: base },
    graphics: [],
    shapes: [],
    hasLettering: Array.isArray(s.textBoxes) && s.textBoxes.length > 0,
    summary: [`底色 ${base}`],
    notes: [],
  };
  const used = new Set<string>();
  const push = (raw: AnyRecord, label: string) => {
    let id = String(raw.id);
    for (let n = 2; used.has(id); n += 1) id = `${raw.id}-${n}`;
    const parsed = GraphicSpecSchema.safeParse({ ...raw, id, regionId: leg, counterpart: 'mirror' });
    if (!parsed.success) {
      result.notes.push(`${label} could not be compiled (${parsed.error.issues.map((i) => i.message).join('; ').slice(0, 120)}); rebuild it as close as possible.`);
      return;
    }
    used.add(id);
    result.graphics.push(parsed.data);
    result.summary.push(label);
  };

  // Side treatment.
  const side = (s.side && typeof s.side === 'object' ? s.side : {}) as AnyRecord;
  const sideColors = hexList(side.colors, side.color);
  const startY = START_Y[String(side.startsAt)] ?? 0;
  if (side.type === 'stripes' && sideColors.length) {
    push({
      id: 'ref-side',
      primitive: 'seam-stripes',
      color: sideColors[0],
      colors: sideColors.length > 1 ? sideColors : undefined,
      count: clampInt(side.count, 1, 6, Math.max(1, sideColors.length)),
      width: STRIPE_WIDTH[String(side.width)] ?? STRIPE_WIDTH.medium,
      gap: 0.006,
      y: startY || undefined,
      cut: side.pointedTop ? 'angled' : undefined,
    }, '侧边条');
  } else if (side.type === 'panel' && sideColors.length) {
    const piping = normalizeHexColor(side.pipingColor);
    const panelEdge = panelEdgeFrom(side.edge, String(side.description || ''));
    const edgeDepth = ({ small: 0.02, medium: 0.035, large: 0.055 } as Record<string, number>)[String(side.amplitude || '').toLowerCase()];
    push({
      id: 'ref-side',
      primitive: 'seam-panel',
      color: sideColors[0],
      colors: sideColors.length > 1 ? sideColors : undefined,
      width: PANEL_WIDTH[String(side.width)] ?? PANEL_WIDTH.medium,
      panelShape: PANEL_SHAPES.includes(String(side.shape)) ? String(side.shape) : undefined,
      y: startY || undefined,
      cut: side.pointedTop ? 'angled' : undefined,
      secondaryColor: piping,
      accentLines: piping ? 1 : undefined,
      edgeShape: panelEdge,
      amplitude: panelEdge && edgeDepth !== undefined ? (panelEdge === 'spikes' ? edgeDepth * 1.8 : edgeDepth) : undefined,
    }, panelEdge ? `侧拼片（${({ zigzag: '锯齿', spikes: '火焰', torn: '笔刷', wave: '波浪' } as Record<string, string>)[panelEdge]}边）` : '侧拼片');
  }

  // Waistband and leg cuffs.
  const waist = (s.waistband && typeof s.waistband === 'object' ? s.waistband : {}) as AnyRecord;
  const waistColors = hexList(waist.colors, waist.color);
  if (waist.present === true && waistColors.length) {
    push({
      id: 'ref-waist',
      primitive: 'waistband',
      color: waistColors[0],
      colors: waistColors.length > 1 ? waistColors : undefined,
      count: clampInt(waist.count, 1, 3, Math.max(1, Math.min(3, waistColors.length))),
      height: 0.05,
    }, '腰头');
  }
  const cuffs = (s.cuffs && typeof s.cuffs === 'object' ? s.cuffs : {}) as AnyRecord;
  const cuffColors = hexList(cuffs.colors, cuffs.color);
  if (cuffs.present === true && cuffColors.length) {
    push({
      id: 'ref-cuff',
      primitive: 'hem-band',
      color: cuffColors[0],
      colors: cuffColors.length > 1 ? cuffColors.slice(0, 3) : undefined,
      count: clampInt(cuffs.count, 1, 3, Math.max(1, Math.min(3, cuffColors.length))),
      height: 0.04,
    }, '裤脚边');
    if (cuffColors.length > 3) result.notes.push(`The leg cuffs show ${cuffColors.length} colors; hem-band has 3 bands, so only the first 3 colors were used.`);
  }

  // Surface textures, leg graphics and free shapes. Nothing is dropped: what
  // the library cannot express goes to `shapes` for the Agent to draw.
  const elements = (Array.isArray(s.elements) ? s.elements : []) as AnyRecord[];
  const shortsBox = readBox(s.box);
  const seamShapes: Array<{ symbol: string; color: string }> = [];
  // Motifs in a column inside the side panel: from side.ornament, or from an
  // element that describes them ("gold ornamentation inside the navy panel").
  const hasPanel = result.graphics.some((g) => g.id === 'ref-side' && g.primitive === 'seam-panel');
  let ornament: { symbol?: string; color: string; count?: number } | null = null;
  const sideOrnament = (side.ornament && typeof side.ornament === 'object' ? side.ornament : {}) as AnyRecord;
  const sideOrnamentColor = normalizeHexColor(sideOrnament.color);
  const sideOrnamentSymbol = String(sideOrnament.symbol || '').toLowerCase();
  if (hasPanel && sideOrnamentColor && sideOrnamentSymbol !== 'none') {
    ornament = {
      symbol: ORNAMENT_SYMBOL_NAMES.includes(sideOrnamentSymbol) ? sideOrnamentSymbol : undefined,
      color: sideOrnamentColor,
      count: Number.isFinite(Number(sideOrnament.count)) ? Number(sideOrnament.count) : undefined,
    };
  }
  const toShape = (element: AnyRecord, type: string) => {
    const bbox = readBox(element.bbox) ?? undefined;
    const description = String(element.description || type || 'shape').slice(0, 200);
    const colors = hexList(element.colors, element.color);
    const place = placeOnLeg(bbox, shortsBox, description);
    // A bolt / star / diamond on the side seam is a seam symbol: exact
    // geometry from the library instead of a hand-drawn polygon.
    const symbol = SHAPE_SYMBOLS.find(([pattern]) => pattern.test(description))?.[1];
    if (place?.onSeam && symbol && colors.length) {
      // Both photo legs show it: the mirrored graphic covers the other leg.
      if (seamShapes.some((shape) => shape.symbol === symbol)) return;
      seamShapes.push({ symbol, color: colors[0] });
      push({
        id: 'ref-seam-shape',
        primitive: 'seam-symbols',
        symbol,
        count: 1,
        color: colors[0],
        secondaryColor: colors[1],
        width: place.width,
        y: round2((place.legY[0] + place.legY[1]) / 2),
        length: round2(clamp(place.legY[1] - place.legY[0], 0.03, 0.9)),
        // "Shooting upward": the point of the symbol is at the top.
        direction: /upward|pointing up|points up|向上|朝上/i.test(description) ? 'up' : undefined,
      }, '侧缝大图形');
      return;
    }
    result.shapes.push({
      type: type || 'custom-shape',
      color: colors[0],
      description,
      bbox,
      ...(place ? { legY: place.legY, onSeam: place.onSeam } : {}),
    });
  };
  for (const element of elements) {
    const type = String(element?.type || '').toLowerCase();
    const hints = (element?.hints && typeof element.hints === 'object' ? element.hints : {}) as AnyRecord;
    const pick = (key: string): unknown => element?.[key] ?? hints[key];
    const colors = hexList(element?.colors, element?.color);
    const description = String(element?.description || '');
    const placement = { place: placeOnLeg(readBox(element?.bbox) ?? readBox(hints.bbox) ?? undefined, shortsBox, description), shortsBox };
    if (hasPanel && colors.length && !TEXTURE_TYPES.includes(type) && PANEL_ORNAMENT.test(description)) {
      if (!ornament) {
        const named = String(pick('symbol') ?? pick('motif') ?? '').toLowerCase();
        const count = Number(pick('count'));
        ornament = {
          symbol: ORNAMENT_SYMBOL_NAMES.includes(named) ? named : ORNAMENT_SYMBOLS.find(([pattern]) => pattern.test(description))?.[1],
          color: colors[0],
          count: Number.isFinite(count) ? count : undefined,
        };
      }
      continue;
    }
    if (!colors.length) {
      if (type) toShape(element, type);
      continue;
    }
    if (SASH_TYPES.includes(type)) {
      const angle = Number(pick('angle'));
      push({
        id: 'ref-leg-sash',
        primitive: 'leg-sash',
        color: colors[0],
        secondaryColor: normalizeHexColor(pick('pipingColor')),
        width: SASH_WIDTH[String(pick('width'))] ?? SASH_WIDTH.medium,
        angle: Number.isFinite(angle) && angle !== 0 ? Math.max(-60, Math.min(60, angle)) : undefined,
      }, '裤腿斜带');
      continue;
    }
    if (CHEVRON_TYPES.includes(type)) {
      push({
        id: 'ref-leg-chevron',
        primitive: 'leg-chevron',
        color: colors[0],
        direction: pick('direction') === 'up' ? 'up' : undefined,
        count: clampInt(pick('count'), 1, 3, 1),
      }, '裤腿V形纹');
      continue;
    }
    if (SYMBOL_TYPES.includes(type)) {
      const rawSymbol = pick('symbol') ?? pick('motif');
      const symbol = (typeof rawSymbol === 'string' ? rawSymbol : 'star').toLowerCase();
      push({
        id: 'ref-seam-symbols',
        primitive: 'seam-symbols',
        color: colors[0],
        colors: colors.length > 1 ? colors : undefined,
        symbol: (GRAPHIC_SYMBOLS as readonly string[]).includes(symbol) ? symbol : 'star',
        count: clampInt(pick('count'), 1, 16, 5),
      }, '裤侧符号');
      continue;
    }
    if (!TEXTURE_TYPES.includes(type)) {
      toShape(element, type);
      continue;
    }
    const common = { id: 'ref-' + type, primitive: type, color: colors[0] };
    const label = ({ 'gradient-fade': '渐变', halftone: '网点', pinstripes: '竖纹', 'color-split': '拼色', 'geometric-mosaic': '几何拼块', 'symbol-row': '一排图案', 'stripe-fade': '渐变条纹', 'wave-lines': '波浪线纹', 'scale-pattern': '鱼鳞波纹', 'paint-band': '手绘笔刷条' } as Record<string, string>)[type];
    if (COMPILED_TEXTURES.includes(type)) {
      const texture = compileShortsTexture(element, type, colors, hints, placement);
      if (texture) {
        push(texture, texture.primitive === 'pinstripes' && texture.angle ? '斜纹' : texture.primitive === 'stripe-fade' ? '渐变条纹' : label);
        continue;
      }
    }
    if (type === 'gradient-fade') push({ ...common, colors: colors.length > 1 ? colors : undefined, solidEdge: 'bottom', extent: 0.5 }, label);
    else if (type === 'halftone') push({ ...common, solidEdge: 'bottom', extent: 0.45, opacity: 0.7 }, label);
    else if (type === 'pinstripes') push({ ...common, count: 9, opacity: 0.7 }, label);
    else if (type === 'color-split') push({ ...common, solidEdge: 'bottom', y: 0.6 }, label);
    else if (type === 'geometric-mosaic') push({ ...common, colors: colors.length > 1 ? colors : undefined }, label);
    else push({ ...common, y: 0.8 }, label);
  }
  if (result.shapes.length) result.summary.push(`其他图形 ${result.shapes.length} 个（AI 手绘）`);

  // A big seam shape is often also reported as a side panel of its color
  // (the bolt IS the side treatment): keep the shape, drop the panel.
  const panelIndex = result.graphics.findIndex((g) => g.id === 'ref-side' && g.primitive === 'seam-panel');
  const panel = panelIndex >= 0 ? result.graphics[panelIndex] : undefined;
  if (panel && seamShapes.some((shape) => colorDistance(shape.color, panel.color) < 60)) {
    result.graphics.splice(panelIndex, 1);
    result.summary = result.summary.filter((label) => !label.startsWith('侧拼片'));
    result.notes.push('The side panel reported for these shorts is the seam shape itself, so it was not added separately.');
  }

  // The panel ornaments: a column of symbols centred on the seam, inside the panel.
  const keptPanel = result.graphics.find((g) => g.id === 'ref-side' && g.primitive === 'seam-panel');
  if (keptPanel && ornament) {
    // Clear of the waistband at the top and the cuff at the hem.
    const top = Math.min(0.5, (keptPanel.y ?? 0) + 0.15);
    const bottom = 0.88;
    result.ornamentSymbolGuessed = !ornament.symbol;
    push({
      id: 'ref-panel-ornament',
      primitive: 'seam-symbols',
      symbol: ornament.symbol || 'diamond',
      color: ornament.color,
      count: clampInt(ornament.count, 2, 16, 8),
      width: round2(clamp((keptPanel.width ?? PANEL_WIDTH.medium) * 0.6, 0.02, 0.2)),
      y: round2((top + bottom) / 2),
      length: round2(bottom - top),
    }, '侧片点缀');
  }

  // Print the vectors cannot draw.
  const art = (s.artwork && typeof s.artwork === 'object' ? s.artwork : {}) as AnyRecord;
  if (art.present === true) {
    const description = String(art.description || 'printed artwork').slice(0, 300);
    // A print "across both legs" / "matching the jersey" covers both legs even
    // when the vision model called it a placement print.
    const coversBothLegs = /both legs|each leg|across|all[- ]?over|whole|entire|matching|same as the jersey|两(条)?腿|满版|整条/i.test(description);
    result.artwork = {
      description,
      printKind: art.printKind === 'placement' && !coversBothLegs ? 'placement' : 'repeat',
      colors: hexList(art.colors),
    };
    result.summary.push(result.artwork.printKind === 'repeat' ? '满版印花' : '定位印花');
  }
  return result;
}

/**
 * The jersey of the set already carries the reference print as an image
 * (extracted from the photo): lay the same image over both legs instead of
 * generating a new one, so both pieces share one print. Back artwork is
 * preferred (its lettering holes are smaller than the front's).
 */
export function reuseJerseyArtwork(
  jersey: JerseyDesignDocumentV2 | null | undefined,
  legRegionIds: [string, string] = ['LEFT_PANT', 'RIGHT_PANT'],
): Array<Record<string, any>> {
  const images = (jersey?.layers?.overlays || []).filter(
    (o) => o.type === 'image' && typeof o.groupId === 'string' && o.groupId.startsWith('ref-art-'),
  ) as Array<Record<string, any>>;
  const source = images.find((o) => o.regionId === 'BACK_BODY') || images.find((o) => o.regionId === 'FRONT_BODY') || images[0];
  if (!source?.asset?.url) return [];
  return legRegionIds.map((regionId, index) => ({
    id: `ref-art-pant-${index ? 'r' : 'l'}`,
    groupId: 'ref-art-pant',
    type: 'image',
    regionId,
    asset: { url: source.asset.url, mimeType: source.asset.mimeType || 'image/png' },
    position: { x: 0, y: 0, width: 1, height: 1 },
    fit: 'cover',
    rotation: 0,
    opacity: 1,
    // Above the base color, below every vector graphic and text.
    zIndex: -1,
  }));
}

/** Gradient fields the shorts take from the jersey (colors and direction). */
const GRADIENT_FIELDS = ['color', 'colors', 'solidEdge', 'extent', 'hold'] as const;
const ORNAMENT_SYMBOL: Record<string, string> = {
  circle: 'circle', medallion: 'circle', star: 'star', diamond: 'diamond', chevron: 'chevron', slash: 'slash', bar: 'slash',
};

/**
 * When both the jersey and the shorts of a set carry a gradient, the shorts
 * gradient takes the jersey's colors and vertical direction so both pieces
 * fade the same way (a left/right jersey fade keeps the shorts' own). A
 * seam-symbols column takes the jersey's side symbol or side-panel ornament.
 * Tiles, dots, stripes and symbol rows keep the shorts' own recognition:
 * copied jersey tile parameters looked worse on the legs.
 */
export function inheritJerseyGraphics(
  compiled: CompiledShortsReference,
  jersey: JerseyDesignDocumentV2 | null | undefined,
): CompiledShortsReference {
  const jerseyGraphics = jersey?.layers?.graphics || [];
  if (!compiled.present || !jerseyGraphics.length) return compiled;
  const rank = (g: GraphicSpec) => (g.regionId === 'FRONT_BODY' ? 0 : g.regionId === 'BACK_BODY' ? 1 : 2);
  const byPrimitive = new Map<string, GraphicSpec>();
  for (const g of [...jerseyGraphics].sort((a, b) => rank(a) - rank(b))) {
    if (!byPrimitive.has(g.primitive)) byPrimitive.set(g.primitive, g);
  }

  const inherited: string[] = [];
  const graphics = compiled.graphics.map((g) => {
    let next: Record<string, unknown> | null = null;
    const source = byPrimitive.get(g.primitive);
    if (g.primitive === 'gradient-fade' && source && (source.solidEdge === 'top' || source.solidEdge === 'bottom')) {
      next = { ...g };
      for (const key of GRADIENT_FIELDS) next[key] = (source as Record<string, unknown>)[key];
    } else if (g.primitive === 'seam-symbols' && g.id === 'ref-panel-ornament') {
      // Ornaments inside the side panel: the jersey's panel ornament, only
      // when the photo of the shorts did not name the symbol.
      const panel = byPrimitive.get('side-panel');
      if (compiled.ornamentSymbolGuessed && panel?.ornament && panel.ornament !== 'none' && ORNAMENT_SYMBOL[panel.ornament]) {
        next = { ...g, symbol: ORNAMENT_SYMBOL[panel.ornament], color: panel.ornamentColor || g.color };
      }
    } else if (g.primitive === 'seam-symbols' && g.id !== 'ref-seam-shape') {
      const symbols = byPrimitive.get('side-symbols');
      const panel = byPrimitive.get('side-panel');
      if (symbols?.symbol) {
        next = { ...g, symbol: symbols.symbol, color: symbols.color, colors: symbols.colors };
      } else if (panel?.ornament && panel.ornament !== 'none' && ORNAMENT_SYMBOL[panel.ornament]) {
        next = { ...g, symbol: ORNAMENT_SYMBOL[panel.ornament], color: panel.ornamentColor || g.color, colors: undefined };
      }
    }
    if (!next) return g;
    const parsed = GraphicSpecSchema.safeParse(next);
    if (!parsed.success) return g;
    inherited.push(g.primitive);
    return parsed.data;
  });
  if (!inherited.length) return compiled;
  return {
    ...compiled,
    graphics,
    summary: [...compiled.summary, `沿用上衣参数：${inherited.join('、')}`],
    notes: [...compiled.notes, `The ${inherited.join(', ')} parameters were copied from the jersey of this set so both pieces match; keep them as given.`],
  };
}

/** Prompt for the shorts Agent: rebuild the compiled reference exactly (mirrors buildConceptRealizationPrompt). */
export function buildShortsRealizationPrompt(input: {
  originalPrompt: string;
  compiled: CompiledShortsReference;
  shortsAnalysis: unknown;
  /** Customer text that must appear on the shorts (shorts-only products). */
  requiredText?: string;
  /** Lettering read on the reference shorts (used when there is no required text). */
  lettering?: LegTextCall[];
  /** Image artwork may be generated in this run. */
  allowArtwork: boolean;
  /** The print is laid on both legs by the backend (reused jersey artwork). */
  artworkProvided?: boolean;
  legRegionIds?: [string, string];
}): string {
  const { compiled } = input;
  const [leg, otherLeg] = input.legRegionIds || ['LEFT_PANT', 'RIGHT_PANT'];
  const colorCalls = Object.entries(compiled.colors).map(([regionId, color]) => ({ regionId, color }));
  const art = compiled.artwork;
  let step = 3;
  const shapesLine = compiled.shapes.length
    ? `${step++}. These shapes are not covered by the graphics library. Build each with add_panel_overlay as a clean polygon on ${leg} (region-normalized points), then its mirror image on ${otherLeg}. legY is the shape's [top, bottom] on the leg (0 = waist, 1 = hem): keep the polygon inside that range. onSeam true = centre it on the outer side seam (see get_jersey_boundary); otherwise put it on the front half of the leg. Draw it above the side graphics (higher zIndex). bbox is in the WHOLE photo, for reference only: ` + JSON.stringify(compiled.shapes)
    : '';
  const artworkLine = !art
    ? ''
    : input.artworkProvided
      ? `The reference shorts print (${art.description}) is added by the backend on both legs, from the same artwork as the jersey. Do NOT recreate it with generate_panel_overlay, overlays or patterns; just mention it in your explanation.`
      : !input.allowArtwork
        ? `The reference shorts carry a print (${art.description}) that cannot be generated in this run: do not imitate it with overlays or patterns, just mention it in your explanation.`
        : art.printKind === 'repeat'
        ? `${step}. The reference shorts carry an all-over print: ${art.description} (colors ${art.colors.join(', ') || 'from the palette'}). Recreate it with generate_panel_overlay on ${leg} and on ${otherLeg} (same prompt, fit cover, zIndex -1 so the side graphics stay on top). Do not imitate it with vector overlays.`
        : `${step}. The reference shorts carry a placement print: ${art.description} (colors ${art.colors.join(', ') || 'from the palette'}). Recreate it once with generate_panel_overlay on the leg where it sits, positioned on the front half of that leg (the half from the side seam to the crotch edge), fit contain.`;
  const hasRequiredText = Boolean(input.requiredText?.trim());
  const lettering = input.lettering || [];
  return [
    'Recreate the shorts of the reference image the customer selected as editable shorts. Fidelity to the reference is the goal: do not redesign, add or remove elements.',
    '',
    'Original customer request:',
    input.originalPrompt,
    '',
    'The reference shorts have already been analysed and compiled into exact tool calls. Make exactly these calls, in this order, with these arguments:',
    '1. set_region_color for each of: ' + JSON.stringify(colorCalls),
    compiled.graphics.length
      ? '2. add_graphic for each of: ' + JSON.stringify(compiled.graphics)
      : '2. No graphics: the reference shorts are plain.',
    shapesLine,
    artworkLine,
    'Call set_visual_design_system first using these colors as the palette. Do not change the arguments above unless a tool rejects them; if it does, fix only the rejected field.',
    'Do not add any other graphic, overlay, pattern or decal.',
    hasRequiredText
      ? 'Text: add the customer text exactly ("' + input.requiredText + '") with add_text on one leg, small and low on the front half, in a color that contrasts with the base color.'
      : lettering.length
        ? describeTextCalls(lettering, 'shorts') + ' Logos on the reference shorts are not recreated: do NOT call add_decal.'
        : 'Text: do NOT call add_text or add_decal' + (compiled.hasLettering ? '; lettering and logos on the reference shorts are not recreated.' : '.'),
    compiled.notes.length ? 'Notes: ' + compiled.notes.join(' ') : '',
    '',
    'Reference shorts analysis (for your explanation only): ' + JSON.stringify(input.shortsAnalysis ?? {}),
  ].filter(Boolean).join('\n');
}
