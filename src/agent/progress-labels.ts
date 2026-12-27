import { REGION_LABELS } from './edit/design-summary';

const PRIMITIVE_LABELS: Record<string, string> = {
  sash: '斜带',
  pinstripes: '竖纹',
  'side-panel': '侧片',
  'side-shards': '多层碎片侧翼',
  'flank-sweep': '斜跨侧带',
  'chest-band': '胸前横条',
  'hem-band': '下摆条',
  chevron: 'V 形纹',
  'shoulder-yoke': '肩部拼色',
  'color-split': '拼色分割',
  'side-stripes': '侧边细条',
  'symbol-row': '一排图案',
  'gradient-fade': '渐变',
  'side-symbols': '侧边图案',
  'slash-strokes': '爪痕',
  halftone: '网点',
  'geometric-mosaic': '几何拼块',
  'stripe-fade': '渐变条纹',
  'wave-lines': '波浪线纹',
  'scale-pattern': '鱼鳞波纹',
  sunburst: '放射线',
  'ornament-band': '民族花边',
  'paint-band': '手绘笔刷条',
  'seam-stripes': '裤侧条',
  'seam-panel': '裤侧拼片',
  waistband: '腰头',
  'leg-sash': '裤腿斜带',
  'leg-chevron': '裤腿 V 形纹',
  'seam-symbols': '裤侧图案',
};

const region = (id: unknown) => (typeof id === 'string' && REGION_LABELS[id] ? REGION_LABELS[id] : '');

/** Primitive / region of an existing graphic, so "update ref-front-1" reads as "调整前衣身斜带". */
export interface ExistingGraphicInfo { primitive?: string; regionId?: string }

/** One short Chinese line for a design-state tool call, or null for read-only tools. */
export function describeToolCall(name: string, rawArgs: unknown, existing?: ExistingGraphicInfo): string | null {
  const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, any>;
  const patch = (args.patch && typeof args.patch === 'object' ? args.patch : {}) as Record<string, any>;
  switch (name) {
    case 'set_visual_design_system':
      return '确定整体风格和配色';
    case 'set_region_color':
      return `给${region(args.regionId) || '衣片'}上色`;
    case 'add_graphic':
      return `添加${region(args.regionId)}${PRIMITIVE_LABELS[args.primitive] || '图形'}`;
    case 'update_graphic':
      return existing?.primitive
        ? `调整${region(existing.regionId)}${PRIMITIVE_LABELS[existing.primitive] || '图形'}`
        : '调整图形';
    case 'add_panel_overlay':
      return `添加${region(args.regionId)}色块`;
    case 'generate_panel_overlay':
      return `生成${region(args.regionId)}印花图案`;
    case 'add_pattern':
      return '添加纹理';
    case 'add_text':
      return args.text ? `添加文字「${String(args.text).slice(0, 12)}」` : '添加文字';
    case 'update_text':
      return patch.text ? `把文字改成「${String(patch.text).slice(0, 12)}」` : '调整文字';
    case 'add_decal':
      return 'logo 方案已定，稍后生成图片';
    case 'update_decal':
      return 'imagenPrompt' in patch || 'designIdea' in patch ? '换一个新 logo' : '调整 logo';
    case 'remove_design_layer':
      return existing?.primitive
        ? `删除${region(existing.regionId)}${PRIMITIVE_LABELS[existing.primitive] || '图形'}`
        : '删除一个图层';
    case 'check_design_rules':
      return '检查配色和排版';
    case 'ask_user':
      return '需要先问你一个问题';
    default:
      return null; // get_design_state, get_design_summary, boundary reads ...
  }
}

/** "上衣" / "球裤" for a template key. */
export function pieceLabelOfTemplate(template: string): string {
  return /pant|short|裤/.test(template) ? '球裤' : '上衣';
}
