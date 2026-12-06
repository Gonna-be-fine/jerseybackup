/**
 * Backend-owned typography catalog.
 *
 * This is the single source of truth for the AI design API. The frontend can
 * consume GET /api/ai/typography later instead of sending the catalog per request.
 */
export const TYPOGRAPHY_FONTS = [
  {
    id: '三极简体',
    name: '三极简体',
    category: 'standard',
    asset: '/fonts/SJsuqian-Regular.ttf',
  },
  {
    id: '小香蕉子体',
    name: '小香蕉子体',
    category: 'display',
    asset: '/fonts/XiaoXiangjiaofont.ttf',
  },
  {
    id: '阿里妈妈体',
    name: '阿里妈妈体',
    category: 'display',
    asset: '/fonts/AlimamaDongFangDaKai-Regular.ttf',
  },
  {
    id: 'American Captain',
    name: 'American Captain',
    category: 'sports',
    asset: '/fonts/css/American_Captain.css',
  },
  {
    id: 'Athletic',
    name: 'Athletic',
    category: 'sports',
    asset: '/fonts/ChicagoAthleticSlabSerif2-8OjMn.ttf',
  },
  {
    id: 'Komikazoom',
    name: 'Komikazoom',
    category: 'display',
    asset: '/fonts/css/Komikazoom.css',
  },
  {
    id: 'Hardsign',
    name: 'Hardsign',
    category: 'display',
    asset: '/fonts/HardsignLayered-eZ1MB.ttf',
  },
  {
    id: 'Marguerite',
    name: 'Marguerite',
    category: 'script',
    asset: '/fonts/css/Marguerite.css',
  },
  {
    id: 'DELIRIUM NCV',
    name: 'DELIRIUM NCV',
    category: 'display',
    asset: '/fonts/css/DELIRIUM_NCV.css',
  },
  {
    id: 'High Trash',
    name: 'High Trash',
    category: 'display',
    asset: '/fonts/HighTrash-R92KV.otf',
  },
  {
    id: 'AirAmerica',
    name: 'AirAmerica',
    category: 'sports',
    asset: '/fonts/AirAmericanaBoldItalic-3ln18.ttf',
  },
  {
    id: 'summber-bike',
    name: 'summber-bike',
    category: 'sports',
    asset: '/fonts/SummerBike-Wpdm4.otf',
  },
] as const;

export const TYPOGRAPHY_FONT_IDS = TYPOGRAPHY_FONTS.map((font) => font.id) as [string, ...string[]];

export const TYPOGRAPHY_PROPERTIES = {
  fontSize: { type: 'number', min: 1, max: 500, default: 40 },
  fontWeight: { type: 'number', min: 100, max: 900, default: 500 },
  charSpacing: { type: 'number', min: -500, max: 2000, default: 100 },
  textAlign: {
    type: 'enum',
    values: ['left', 'center', 'right', 'justify'],
    default: 'center',
  },
  lineHeight: { type: 'number', min: 0.1, max: 5, default: 1.2 },
  fontStyle: { type: 'enum', values: ['normal', 'italic'], default: 'normal' },
  underline: { type: 'boolean', default: false },
  stroke: { type: 'color', default: '' },
  strokeWidth: { type: 'number', min: 0, max: 30, default: 1 },
  isCurved: { type: 'boolean', default: false },
  curveValue: { type: 'number', min: -100, max: 100, default: 0 },
} as const;

export const TYPOGRAPHY_CATALOG_VERSION = 1;

export function getTypographyCatalog() {
  return {
    version: TYPOGRAPHY_CATALOG_VERSION,
    fonts: TYPOGRAPHY_FONTS,
    properties: TYPOGRAPHY_PROPERTIES,
  };
}
