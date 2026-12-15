/**
 * Product catalog: a product is a set of garment pieces, each designed on its
 * own boundary template (see BOUNDARY_TEMPLATE_FILES). Single garments
 * (jersey only, shorts only) and sets (suit) use the same model, so the AI
 * can design one piece, several pieces or the whole set.
 *
 * Adding a product = register its templates and add an entry here.
 */

export interface ProductPieceDefinition {
  /** Stable piece id, also the frontend model/canvas type (jersey, pant...). */
  id: string;
  /** Boundary template key (BOUNDARY_TEMPLATE_FILES). */
  template: string;
  label: string;
}

/** Deterministic rules that derive a baseline for one piece from another. */
export type PieceLinkRule = 'jersey-to-pant';

export interface ProductLinkDefinition {
  /** The piece that leads (designed first, defines the shared palette). */
  from: string;
  /** The piece that follows it. */
  to: string;
  rule: PieceLinkRule;
  /** Prompt note for the leading piece: what of it carries over. */
  sourceNote: string;
  /** Prompt note for the following piece: how to echo the leader. */
  targetNote: string;
}

export interface ProductDefinition {
  id: string;
  label: string;
  /** Ordered: a link source always comes before its target. */
  pieces: ProductPieceDefinition[];
  links: ProductLinkDefinition[];
}

const JERSEY_PIECE: ProductPieceDefinition = { id: 'jersey', template: 'basketball', label: '上衣' };
const PANT_PIECE: ProductPieceDefinition = { id: 'pant', template: 'basketball-pant', label: '球裤' };

export const PRODUCT_DEFINITIONS: Record<string, ProductDefinition> = {
  'basketball-jersey': { id: 'basketball-jersey', label: '篮球上衣', pieces: [JERSEY_PIECE], links: [] },
  'basketball-pant': { id: 'basketball-pant', label: '篮球短裤', pieces: [PANT_PIECE], links: [] },
  'basketball-suit': {
    id: 'basketball-suit',
    label: '篮球套装',
    pieces: [JERSEY_PIECE, PANT_PIECE],
    links: [{
      from: 'jersey',
      to: 'pant',
      rule: 'jersey-to-pant',
      sourceNote: 'This jersey is the top of a matching suit. The shorts are designed after it from your result: FRONT_BODY color -> legs, side-panel -> a side insert down the leg seam, side-stripes (or the COLLAR/sleeve trim color) -> side stripes down the leg seam, hem-band -> leg cuffs, and gradient-fade / halftone / pinstripes / geometric-mosaic / top-bottom color-split are carried over. Sashes, yokes, chest bands, chevrons and symbols stay on the jersey only, so make sure the palette and the side / hem treatment express the concept.',
      targetNote: 'These shorts complete a suit whose jersey is already designed (summary below). The shared palette is fixed. Echo the jersey: its side panels / side stripes / trim colors become the shorts side treatment, its hem bands become cuffs; same edge language, quieter scale. The document already holds a baseline derived from the jersey: keep, adjust (same id) or remove its layers as needed. 2-4 graphics in total usually look best.',
    }],
  },
};

/** Product-domain names and legacy values -> product id. */
export const PRODUCT_ALIASES: Record<string, string> = {
  jersey: 'basketball-jersey',
  basketball: 'basketball-jersey',
  top: 'basketball-jersey',
  pant: 'basketball-pant',
  pants: 'basketball-pant',
  shorts: 'basketball-pant',
  'basketball-pants': 'basketball-pant',
  'basketball-shorts': 'basketball-pant',
  suit: 'basketball-suit',
};

export const DEFAULT_PRODUCT = 'basketball-jersey';
export const DEFAULT_LOWER_PRODUCT = 'basketball-pant';

/**
 * Resolve any product label to a product definition. Unknown labels keep the
 * historical behaviour (a jersey), unless they clearly mean a lower garment.
 */
export function resolveProductDefinition(productType?: string): ProductDefinition {
  const normalized = (productType || '').trim().toLowerCase();
  const direct = PRODUCT_DEFINITIONS[normalized] || PRODUCT_DEFINITIONS[PRODUCT_ALIASES[normalized] || ''];
  if (direct) return direct;
  if (/pant|short|trouser|bottom|裤/.test(normalized)) return PRODUCT_DEFINITIONS[DEFAULT_LOWER_PRODUCT];
  return PRODUCT_DEFINITIONS[DEFAULT_PRODUCT];
}

/** True when the label names a product made of several pieces (never a single template). */
export function isMultiPieceProduct(productType?: string): boolean {
  const normalized = (productType || '').trim().toLowerCase();
  const product = PRODUCT_DEFINITIONS[normalized] || PRODUCT_DEFINITIONS[PRODUCT_ALIASES[normalized] || ''];
  return Boolean(product && product.pieces.length > 1);
}
