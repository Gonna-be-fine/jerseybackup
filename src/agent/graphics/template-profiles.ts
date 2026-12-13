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
  /** Short design notes injected into the Agent prompt. */
  designNotes: string[];
}

const CORE_BODY_PRIMITIVES: GraphicPrimitive[] = ['sash', 'pinstripes', 'side-panel', 'hem-band'];
const ALL_BODY_PRIMITIVES: GraphicPrimitive[] = [
  ...CORE_BODY_PRIMITIVES,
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
];

const BODY_PAIRS = {
  FRONT_BODY: 'BACK_BODY',
  BACK_BODY: 'FRONT_BODY',
  LEFT_SLEEVE: 'RIGHT_SLEEVE',
  RIGHT_SLEEVE: 'LEFT_SLEEVE',
};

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
