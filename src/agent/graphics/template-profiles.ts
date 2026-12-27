import type { GraphicAnchor, GraphicPrimitive, Point } from './garment-graphics';

/**
 * Per-template configuration for the parametric graphics library.
 *
 * Geometry functions never hardcode a garment: anchors (shoulder, armpit,
 * hem...) are derived from the real SVG outline at runtime. A profile only
 * says which primitives make sense on which region, how regions pair up
 * front/back, where typography lives, and optionally corrects an anchor that
 * the automatic derivation gets wrong for an unusual cut.
 *
 * Adding a new garment = register its SVG in BOUNDARY_TEMPLATE_FILES and
 * (optionally) add a profile here. No geometry code changes.
 */
export interface RegionRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface TemplateGraphicsProfile {
  /** Human label used in prompts, e.g. "basketball jersey". */
  garmentLabel: string;
  /** Primitives allowed per physical region. Regions not listed accept none. */
  graphicRegions: Record<string, GraphicPrimitive[]>;
  /** Counterpart used by counterpart="mirror" | "same". */
  pairedRegions: Record<string, string>;
  /** Region-normalized zones reserved for names/numbers/sponsors. */
  typographyZones: Record<string, RegionRect[]>;
  /** Optional manual anchor corrections (region-normalized, viewer perspective). */
  anchorOverrides?: Record<string, Partial<Record<GraphicAnchor, Point>>>;
  /**
   * Outer side seam of a leg piece (region-normalized polyline sorted by y).
   * Seam primitives (seam-stripes, seam-panel) follow it.
   */
  seamLines?: Record<string, Point[]>;
  /**
   * Solid trim regions that sit ON TOP of a graphic region in the template.
   * Renderers must keep them above design overlays.
   */
  trimRegionIds?: string[];
  /** Height of a fixed hem trim, fraction of the graphic region height (0 when none). */
  hemTrimHeight?: number;
  /** Short design notes injected into the Agent prompt. */
  designNotes: string[];
  /**
   * jersey (default) = the jersey Agent prompt and text-path / logo-slot
   * tools, unchanged; generic = prompt built from the template capabilities,
   * text and decals placed by region.
   */
  promptKind?: 'jersey' | 'generic';
}

const CORE_BODY_PRIMITIVES: GraphicPrimitive[] = ['sash', 'pinstripes', 'side-panel', 'hem-band'];
const ALL_BODY_PRIMITIVES: GraphicPrimitive[] = [
  ...CORE_BODY_PRIMITIVES,
  'side-shards',
  'flank-sweep',
  'chevron',
  'shoulder-yoke',
  'gradient-fade',
  'halftone',
  'chest-band',
  'slash-strokes',
  'side-symbols',
  'geometric-mosaic',
  'color-split',
  'side-stripes',
  'symbol-row',
  'stripe-fade',
  'wave-lines',
  'scale-pattern',
  'sunburst',
  'ornament-band',
  'paint-band',
];

const BODY_PAIRS = {
  FRONT_BODY: 'BACK_BODY',
  BACK_BODY: 'FRONT_BODY',
  LEFT_SLEEVE: 'RIGHT_SLEEVE',
  RIGHT_SLEEVE: 'LEFT_SLEEVE',
};

/**
 * Primitives that only need the hem / top edge or fill the whole panel.
 * Shoulder, armpit and side-seam primitives (sash, side-panel, side-stripes,
 * shoulder-yoke, chest-band...) assume an upper-body outline and are not
 * meaningful on an unfolded leg piece; legs use the seam primitives instead.
 * flank-sweep, side-shards and ornament-band's side-bands layout are
 * exceptions: on a leg region they anchor to the template's seamLine (the
 * real outer side seam, inside the piece) instead of the outline edges, the
 * same way the halftone seamCentered patch does. slash-strokes and sunburst
 * need no adaptation at all — they are already positioned by free x/y or by
 * generic region anchors (hem corners), not by any shoulder/armpit anatomy.
 */
export const PANT_LEG_PRIMITIVES: GraphicPrimitive[] = [
  'seam-stripes',
  'seam-panel',
  'waistband',
  'leg-sash',
  'leg-chevron',
  'seam-symbols',
  'hem-band',
  'gradient-fade',
  'halftone',
  'pinstripes',
  'geometric-mosaic',
  'color-split',
  'symbol-row',
  'stripe-fade',
  'wave-lines',
  'scale-pattern',
  'paint-band',
  'flank-sweep',
  'side-shards',
  'slash-strokes',
  'sunburst',
  'ornament-band',
];

export const TEMPLATE_GRAPHICS_PROFILES: Record<string, TemplateGraphicsProfile> = {
  basketball: {
    garmentLabel: 'basketball jersey (sleeveless tank)',
    graphicRegions: {
      FRONT_BODY: ALL_BODY_PRIMITIVES,
      BACK_BODY: ALL_BODY_PRIMITIVES,
      // LEFT_SLEEVE / RIGHT_SLEEVE / COLLAR are thin trim strips on this template:
      // solid color only.
    },
    pairedRegions: BODY_PAIRS,
    typographyZones: {
      // Team name above, large number below (measured from basketball-jersey-pure.svg).
      FRONT_BODY: [{ x: 0.2, y: 0.36, width: 0.6, height: 0.38 }],
      // Player name across the shoulders, big number in the middle.
      BACK_BODY: [{ x: 0.16, y: 0.18, width: 0.68, height: 0.52 }],
    },
    designNotes: [
      'Sleeveless tank: the "sleeves" and collar are thin trims, use solid colors there.',
      'Side panels start at the armhole; sashes usually run shoulder -> opposite hem.',
      'On a tank the shoulder-yoke covers the straps and upper chest; keep its edge above the team name.',
      'gradient-fade / halftone work best from the hem upward and must stay subtle behind numbers.',
    ],
  },

  // Ready for when football-jersey-pure.svg is registered in BOUNDARY_TEMPLATE_FILES.
  // Kept to the core set until the football template is verified.
  football: {
    garmentLabel: 'football (soccer) shirt with sleeves',
    graphicRegions: {
      FRONT_BODY: CORE_BODY_PRIMITIVES,
      BACK_BODY: CORE_BODY_PRIMITIVES,
      LEFT_SLEEVE: ['pinstripes', 'hem-band'],
      RIGHT_SLEEVE: ['pinstripes', 'hem-band'],
    },
    pairedRegions: BODY_PAIRS,
    typographyZones: {
      // Chest center is the sponsor area; small number optional on the front.
      FRONT_BODY: [{ x: 0.2, y: 0.32, width: 0.6, height: 0.22 }],
      BACK_BODY: [{ x: 0.16, y: 0.14, width: 0.68, height: 0.56 }],
    },
    designNotes: [
      'Keep the chest center clean for the sponsor; sleeves can take cuff bands (hem-band) or stripes.',
    ],
  },

  'basketball-pant': {
    garmentLabel: 'basketball shorts (two unfolded leg pieces)',
    promptKind: 'generic',
    graphicRegions: {
      LEFT_PANT: PANT_LEG_PRIMITIVES,
      RIGHT_PANT: PANT_LEG_PRIMITIVES,
    },
    pairedRegions: { LEFT_PANT: 'RIGHT_PANT', RIGHT_PANT: 'LEFT_PANT' },
    typographyZones: {},
    // Measured from the (now hidden) LEFT_DECO / RIGHT_DECO stripes of
    // basketball-pant-pure.svg: the gap between the two stripes is the seam,
    // x 0.604 at y 0.52 and 0.5905 at y 0.88 on the left leg; the right leg is
    // its mirror. Extended linearly to the waist and below the hem.
    seamLines: {
      LEFT_PANT: [{ x: 0.6235, y: 0 }, { x: 0.604, y: 0.52 }, { x: 0.5855, y: 1.03 }],
      RIGHT_PANT: [{ x: 0.3765, y: 0 }, { x: 0.396, y: 0.52 }, { x: 0.4145, y: 1.03 }],
    },
    trimRegionIds: [],
    hemTrimHeight: 0,
    designNotes: [
      'Each leg region is one unfolded leg: front and back halves joined at the outer side seam, which runs down the middle of the piece (about 60% across the left leg). The left/right edges are the crotch curves, not side seams.',
      'Side details are built with seam-stripes (thin side stripes / piping), seam-panel (wide side insert) or seam-symbols (a column of stars / bolts / teeth down the seam); a leg-sash or leg-chevron can cross the seam; waist and leg-opening trims with waistband and hem-band. Nothing is fixed by the template: choose the style.',
      'flank-sweep, side-shards and ornament-band (side-bands layout) also work here: they anchor to the outer side seam instead of the outline, so sides "left"/"right" pick which half of the leg (front or back) the graphic sweeps across; "both" draws one on each half from the same seam. Preview in 3D and flip the side if it lands on the wrong half.',
      'slash-strokes and sunburst need no seam at all: slash-strokes is a free-floating claw mark placed by x/y, and sunburst fans out from a hem corner or hem centre (both work the same as on the jersey).',
      'Always build leg graphics on LEFT_PANT with counterpart "mirror" so both legs match.',
    ],
  },
};

/** Used for templates without a dedicated profile. */
export const DEFAULT_GRAPHICS_PROFILE: TemplateGraphicsProfile = {
  garmentLabel: 'sports jersey',
  graphicRegions: {
    FRONT_BODY: ALL_BODY_PRIMITIVES,
    BACK_BODY: ALL_BODY_PRIMITIVES,
  },
  pairedRegions: BODY_PAIRS,
  typographyZones: {
    FRONT_BODY: [{ x: 0.2, y: 0.35, width: 0.6, height: 0.38 }],
    BACK_BODY: [{ x: 0.16, y: 0.16, width: 0.68, height: 0.54 }],
  },
  designNotes: [],
};

export function getTemplateGraphicsProfile(productType: string): TemplateGraphicsProfile {
  return TEMPLATE_GRAPHICS_PROFILES[(productType || '').trim().toLowerCase()] || DEFAULT_GRAPHICS_PROFILE;
}
