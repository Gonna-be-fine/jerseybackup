import { GRAPHIC_SYMBOLS, GraphicSpecSchema, type GraphicSpec } from '../graphics/garment-graphics';
import { normalizeHexColor } from '../graphics/reference-compiler';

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
  shapes: Array<{ type: string; color?: string; description: string; bbox?: number[] }>;
  /** Print the vectors cannot draw (camo, marble...), recreated as image artwork. */
  artwork?: { description: string; printKind: 'repeat' | 'placement'; colors: string[] };
  /** The reference shorts carry lettering / numbers / logos (not recreated). */
  hasLettering: boolean;
  /** Short Chinese labels of what was recognised (for the reply). */
  summary: string[];
  notes: string[];
}

const STRIPE_WIDTH: Record<string, number> = { thin: 0.008, medium: 0.014, wide: 0.022 };
const PANEL_WIDTH: Record<string, number> = { thin: 0.06, medium: 0.1, wide: 0.16 };
const START_Y: Record<string, number> = { waist: 0, hip: 0.18, 'mid-thigh': 0.4 };
const PANEL_SHAPES = ['straight', 'flare', 'bow', 'crescent', 'hourglass'];
const TEXTURE_TYPES = ['gradient-fade', 'halftone', 'pinstripes', 'color-split', 'geometric-mosaic', 'symbol-row'];
const SASH_TYPES = ['leg-sash', 'sash'];
const CHEVRON_TYPES = ['leg-chevron', 'chevron'];
const SYMBOL_TYPES = ['seam-symbols', 'side-symbols', 'symbols'];
const SASH_WIDTH: Record<string, number> = { thin: 0.06, medium: 0.1, wide: 0.16 };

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
    }, '侧拼片');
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
      count: clampInt(cuffs.count, 1, 3, 1),
      height: 0.04,
    }, '裤脚边');
    if (cuffColors.length > 1) result.notes.push(`The leg cuffs alternate ${cuffColors.join(' / ')}; the compiled hem-band uses ${cuffColors[0]}.`);
  }

  // Surface textures, leg graphics and free shapes. Nothing is dropped: what
  // the library cannot express goes to `shapes` for the Agent to draw.
  const elements = (Array.isArray(s.elements) ? s.elements : []) as AnyRecord[];
  const toShape = (element: AnyRecord, type: string) => {
    const bbox = Array.isArray(element.bbox) && element.bbox.length === 4 && element.bbox.every((v: unknown) => Number.isFinite(Number(v)))
      ? (element.bbox as unknown[]).map(Number)
      : undefined;
    result.shapes.push({
      type: type || 'custom-shape',
      color: hexList(element.colors, element.color)[0],
      description: String(element.description || type || 'shape').slice(0, 200),
      bbox,
    });
  };
  for (const element of elements) {
    const type = String(element?.type || '').toLowerCase();
    const hints = (element?.hints && typeof element.hints === 'object' ? element.hints : {}) as AnyRecord;
    const pick = (key: string): unknown => element?.[key] ?? hints[key];
    const colors = hexList(element?.colors, element?.color);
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
    const label = ({ 'gradient-fade': '渐变', halftone: '网点', pinstripes: '竖纹', 'color-split': '拼色', 'geometric-mosaic': '几何拼块', 'symbol-row': '一排图案' } as Record<string, string>)[type];
    if (type === 'gradient-fade') push({ ...common, colors: colors.length > 1 ? colors : undefined, solidEdge: 'bottom', extent: 0.5 }, label);
    else if (type === 'halftone') push({ ...common, solidEdge: 'bottom', extent: 0.45, opacity: 0.7 }, label);
    else if (type === 'pinstripes') push({ ...common, count: 9, opacity: 0.7 }, label);
    else if (type === 'color-split') push({ ...common, solidEdge: 'bottom', y: 0.6 }, label);
    else if (type === 'geometric-mosaic') push({ ...common, colors: colors.length > 1 ? colors : undefined }, label);
    else push({ ...common, y: 0.8 }, label);
  }
  if (result.shapes.length) result.summary.push(`其他图形 ${result.shapes.length} 个（AI 手绘）`);

  // Print the vectors cannot draw.
  const art = (s.artwork && typeof s.artwork === 'object' ? s.artwork : {}) as AnyRecord;
  if (art.present === true) {
    result.artwork = {
      description: String(art.description || 'printed artwork').slice(0, 300),
      printKind: art.printKind === 'placement' ? 'placement' : 'repeat',
      colors: hexList(art.colors),
    };
    result.summary.push(result.artwork.printKind === 'repeat' ? '满版印花' : '定位印花');
  }
  return result;
}

/** Prompt for the shorts Agent: rebuild the compiled reference exactly (mirrors buildConceptRealizationPrompt). */
export function buildShortsRealizationPrompt(input: {
  originalPrompt: string;
  compiled: CompiledShortsReference;
  shortsAnalysis: unknown;
  /** Customer text that must appear on the shorts (shorts-only products). */
  requiredText?: string;
  /** Image artwork may be generated in this run. */
  allowArtwork: boolean;
  legRegionIds?: [string, string];
}): string {
  const { compiled } = input;
  const [leg, otherLeg] = input.legRegionIds || ['LEFT_PANT', 'RIGHT_PANT'];
  const colorCalls = Object.entries(compiled.colors).map(([regionId, color]) => ({ regionId, color }));
  const art = compiled.artwork;
  let step = 3;
  const shapesLine = compiled.shapes.length
    ? `${step++}. These shapes are not covered by the graphics library. Build each with add_panel_overlay as a clean polygon on ${leg} (region-normalized points; bbox is in the WHOLE photo, so place the shape at the same relative spot on the leg), then its mirror image on ${otherLeg}: ` + JSON.stringify(compiled.shapes)
    : '';
  const artworkLine = !art
    ? ''
    : !input.allowArtwork
      ? `The reference shorts carry a print (${art.description}) that cannot be generated in this run: do not imitate it with overlays or patterns, just mention it in your explanation.`
      : art.printKind === 'repeat'
        ? `${step}. The reference shorts carry an all-over print: ${art.description} (colors ${art.colors.join(', ') || 'from the palette'}). Recreate it with generate_panel_overlay on ${leg} and on ${otherLeg} (same prompt, fit cover, zIndex -1 so the side graphics stay on top). Do not imitate it with vector overlays.`
        : `${step}. The reference shorts carry a placement print: ${art.description} (colors ${art.colors.join(', ') || 'from the palette'}). Recreate it once with generate_panel_overlay on the leg where it sits, positioned on the front half of that leg (the half from the side seam to the crotch edge), fit contain.`;
  const hasRequiredText = Boolean(input.requiredText?.trim());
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
      : 'Text: do NOT call add_text or add_decal' + (compiled.hasLettering ? '; lettering and logos on the reference shorts are not recreated.' : '.'),
    compiled.notes.length ? 'Notes: ' + compiled.notes.join(' ') : '',
    '',
    'Reference shorts analysis (for your explanation only): ' + JSON.stringify(input.shortsAnalysis ?? {}),
  ].filter(Boolean).join('\n');
}
