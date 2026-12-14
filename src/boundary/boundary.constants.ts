export const COLOR_REGION_METADATA: Record<
  string,
  { name: string; ename: string }
> = {
  COLOUR_BASE: { name: '基础色', ename: 'Base Color' },
  COLOUR_SECONDARY: {
    name: '肩部与袖子',
    ename: 'Shoulder & Sleeves',
  },
  COLOUR_PRIMARY: { name: '辅助色', ename: 'Accent Color' },
  COLOUR_HEM: { name: '下摆边色', ename: 'Hem Color' },
  COLOUR_BASE_REVERSE: {
    name: '背面基础色',
    ename: 'Reverse Base Color',
  },
  COLOUR_SECONDARY_REVERSE: {
    name: '背面肩部与袖子',
    ename: 'Reverse Shoulder & Sleeves',
  },
  COLOUR_PRIMARY_REVERSE: {
    name: '背面辅助色',
    ename: 'Reverse Accent Color',
  },
  COLOUR_TERTIARY: {
    name: '第三颜色',
    ename: 'Tertiary Color',
  },
};

export const GARMENT_REGION_METADATA: Record<
  string,
  {
    name: string;
    description: string;
    side: 'front' | 'back' | 'left' | 'right' | 'shared';
    allowedOperations: string[];
  }
> = {
  FRONT_BODY: {
    name: '前衣身',
    description: '球衣正面的主体布面区域',
    side: 'front',
    allowedOperations: ['fill', 'overlay', 'pattern', 'decal', 'text'],
  },
  BACK_BODY: {
    name: '后衣身',
    description: '球衣背面的主体布面区域',
    side: 'back',
    allowedOperations: ['fill', 'overlay', 'pattern', 'decal', 'text'],
  },
  COLLAR: {
    name: '领口',
    description: '球衣领口区域，可在内部创建多层配色和装饰',
    side: 'shared',
    allowedOperations: ['fill', 'overlay', 'pattern'],
  },
  LEFT_SLEEVE: {
    name: '左侧袖片',
    description: '球衣左侧袖片/肩带区域',
    side: 'left',
    allowedOperations: ['fill', 'overlay', 'pattern', 'decal'],
  },
  RIGHT_SLEEVE: {
    name: '右侧袖片',
    description: '球衣右侧袖片/肩带区域',
    side: 'right',
    allowedOperations: ['fill', 'overlay', 'pattern', 'decal'],
  },

  // basketball-pant-pure.svg: each leg piece is one unfolded leg (front and
  // back halves joined at the outer side seam). Side stripes, side inserts,
  // waistband and leg-opening trims are parametric graphics (seam-stripes,
  // seam-panel, waistband, hem-band), not template regions; the template's
  // LEFT_DECO / RIGHT_DECO paths are hidden reference geometry only.
  LEFT_PANT: {
    name: '左裤腿',
    description: '球裤左裤腿主体布面（前后片展开，外侧缝在中部）',
    side: 'left',
    allowedOperations: ['fill', 'overlay', 'pattern', 'decal'],
  },
  RIGHT_PANT: {
    name: '右裤腿',
    description: '球裤右裤腿主体布面（前后片展开，外侧缝在中部）',
    side: 'right',
    allowedOperations: ['fill', 'overlay', 'pattern', 'decal'],
  },
};

/** Purpose metadata for the actual text paths in basketball-jersey-pure.svg. */
export const TEXT_PATH_PURPOSE: Record<string, string> = {
  TEAM_NAME: '队伍名称',
  NUMBER_FRONT: '正面号码',
  PLAYER_NAME: '球员名字',
  NUMBER_BACK: '背面号码',
};

/** Backward compatibility for templates that still wrap text paths in groups. */
export const TEXT_GROUP_PURPOSE: Record<string, string> = {
  NUMBER_FRONT_GROUP: '正面号码',
  NUMBER_BACK_GROUP: '背面号码',
  PLAYER_NAME_GROUP: '球员名字',
  TEAM_NAME_GROUP: '队伍名称',
};

/**
 * productType -> SVG filename.
 * Add a mapping here when a new product template is placed in sources/boundry.
 */
export const BOUNDARY_TEMPLATE_FILES: Record<string, string> = {
  basketball: 'basketball-jersey-pure.svg',
  'basketball-pant': 'basketball-pant-pure.svg',
};

/** Template used for single upper garments and for unknown garment labels. */
export const DEFAULT_UPPER_TEMPLATE = 'basketball';

/** Template used for a single lower garment (shorts / pants). */
export const DEFAULT_LOWER_TEMPLATE = 'basketball-pant';

/** Product-domain names and model aliases -> registered template key. */
export const PRODUCT_TYPE_ALIASES: Record<string, string> = {
  jersey: 'basketball',
  top: 'basketball',
  'basketball-jersey': 'basketball',
  pant: 'basketball-pant',
  pants: 'basketball-pant',
  shorts: 'basketball-pant',
  'basketball-pants': 'basketball-pant',
  'basketball-shorts': 'basketball-pant',
};

/**
 * A suit (top + pants set) is not one template: it is designed as one
 * document per piece that share a visual design system.
 */
export const SUIT_TEMPLATE_SETS: Record<string, { jersey: string; pant: string }> = {
  suit: { jersey: 'basketball', pant: 'basketball-pant' },
  'basketball-suit': { jersey: 'basketball', pant: 'basketball-pant' },
};
