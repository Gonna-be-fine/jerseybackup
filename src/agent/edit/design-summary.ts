import type { JerseyDesignDocumentV2 } from '../schemas/jersey-design-document-v2.schema';

/**
 * Pure helpers for incremental (conversational) edits of a V2 design document:
 * a compact one-line-per-layer summary for the model, stable layer ids,
 * a before/after diff and decal image carry-over. No model calls, no I/O.
 */

type Doc = JerseyDesignDocumentV2;
type Decal = Doc['layers']['decals'][number];

export const REGION_LABELS: Record<string, string> = {
  FRONT_BODY: '前衣身',
  BACK_BODY: '后衣身',
  COLLAR: '领口',
  LEFT_SLEEVE: '左袖片',
  RIGHT_SLEEVE: '右袖片',
  LEFT_PANT: '左裤腿',
  RIGHT_PANT: '右裤腿',
};

export const TEXT_PURPOSE_LABELS: Record<string, string> = {
  TEAM_NAME: '胸前队名',
  NUMBER_FRONT: '胸前号码',
  PLAYER_NAME: '背后球员名',
  NUMBER_BACK: '背后号码',
  CUSTOM: '自定义文字',
};

export interface DesignSummaryOptions {
  /** e.g. "basketball jersey" / "上衣". */
  garmentLabel?: string;
  /** Layers the previous turn touched: the default referent of "它 / 再…一点". */
  focusLayerIds?: string[];
  /** Logo slot id -> human label (jersey templates). Enables the free-slot line. */
  slotLabels?: Record<string, string>;
}

export type DesignChangeKind = 'color' | 'graphic' | 'overlay' | 'pattern' | 'decal' | 'text' | 'visualSystem';

export interface DesignChange {
  op: 'add' | 'update' | 'remove';
  kind: DesignChangeKind;
  id: string;
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** Key-order independent JSON, so a re-parsed layer is not reported as changed. */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

const slug = (value: string | undefined, fallback: string) =>
  (value || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '') || fallback;

const fmt = (value: unknown) =>
  typeof value === 'number' ? String(Math.round(value * 1000) / 1000) : String(value);

const region = (id?: string) => (id ? `${id}(${REGION_LABELS[id] || id})` : '-');

/**
 * Colors the garment really uses now (base colors, graphics, texts), most
 * used first. Edits change colors without touching visualDesignSystem, so
 * this, not the original palette, is what new logos should match.
 */
export function currentDesignColors(doc: Doc, limit = 5): string[] {
  const counts = new Map<string, number>();
  const add = (color: unknown, weight = 1) => {
    if (typeof color !== 'string' || !/^#[0-9a-fA-F]{3,6}$/.test(color)) return;
    const key = color.toUpperCase();
    counts.set(key, (counts.get(key) || 0) + weight);
  };
  for (const color of Object.values(doc.layers.colorControls)) add(color, 2);
  for (const graphic of doc.layers.graphics) {
    add(graphic.color);
    add(graphic.secondaryColor);
    for (const color of (graphic as { colors?: string[] }).colors || []) add(color);
  }
  for (const text of doc.layers.texts) add(text.fill);
  return Array.from(counts.entries()).sort((a, b) => b[1] - a[1]).slice(0, limit).map(([color]) => color);
}

/**
 * Give every text / decal / pattern a stable id so the model can address it
 * (ids are optional in the schema; older documents may lack them).
 */
export function ensureLayerIds(doc: Doc): { document: Doc; assigned: string[] } {
  const next = clone(doc);
  const used = new Set<string>([
    ...next.layers.graphics.map((item) => item.id),
    ...next.layers.overlays.map((item) => item.id),
    ...next.layers.patterns.map((item) => item.id),
    ...next.layers.decals.map((item) => item.id),
    ...next.layers.texts.map((item) => item.id),
  ].filter((id): id is string => Boolean(id)));
  const assigned: string[] = [];
  const take = (base: string) => {
    let id = base.slice(0, 40);
    for (let n = 2; used.has(id); n += 1) {
      const suffix = `-${n}`;
      id = base.slice(0, 40 - suffix.length) + suffix;
    }
    used.add(id);
    assigned.push(id);
    return id;
  };
  for (const text of next.layers.texts) {
    if (!text.id) text.id = take(`text-${slug(text.targetPathId, 'custom')}`);
  }
  for (const decal of next.layers.decals) {
    if (!decal.id) decal.id = take(`decal-${slug(decal.targetSlotId || decal.targetRegion || decal.role, 'logo')}`);
  }
  for (const pattern of next.layers.patterns) {
    if (!pattern.id) pattern.id = take(`pattern-${slug(pattern.patternId || pattern.libraryKeyword, 'texture')}`);
  }
  return { document: next, assigned };
}

const GRAPHIC_PARAM_KEYS = [
  'from', 'to', 'width', 'height', 'count', 'gap', 'angle', 'x', 'y', 'curve', 'taper', 'sides',
  'edgeShape', 'symbol', 'solidEdge', 'extent', 'direction', 'panelShape', 'tileShape', 'dotShape',
  'secondaryColor', 'colors', 'accentLines', 'ornament',
];

function decalImageState(decal: Decal): string {
  if (decal.assetUrl) return '图片已生成';
  if (decal.status === 'failed') return '图片生成失败';
  return '图片未生成';
}

/** One line per layer, ids in brackets. This is what the edit Agent sees instead of raw JSON. */
export function summarizeDesignDocument(doc: Doc, options: DesignSummaryOptions = {}): string {
  const lines: string[] = [];
  const section = (title: string, items: string[]) => {
    lines.push(title);
    lines.push(...(items.length ? items.map((item) => `  ${item}`) : ['  (无)']));
  };

  lines.push(`模板 ${doc.template.productType}${options.garmentLabel ? ` / ${options.garmentLabel}` : ''}`);
  const vds = doc.visualDesignSystem;
  if (vds) {
    lines.push(`初始风格: ${vds.styleDirection}；初始色板: ${vds.palette.map((p) => `${p.color} ${p.role}`).join(', ')}`);
  }
  lines.push(`当前实际用色(多→少): ${currentDesignColors(doc).join(', ') || '无'}`);
  const colors = Object.entries(doc.layers.colorControls);
  lines.push(`底色: ${colors.length ? colors.map(([id, color]) => `${region(id)} ${color}`).join('; ') : '无'}`);

  section('图形 graphics (update_graphic 改参数 / remove_design_layer 删除):', doc.layers.graphics.map((graphic) => {
    const record = graphic as unknown as Record<string, unknown>;
    const params = GRAPHIC_PARAM_KEYS
      .filter((key) => record[key] !== undefined && record[key] !== null)
      .map((key) => `${key}=${Array.isArray(record[key]) ? (record[key] as unknown[]).join('/') : fmt(record[key])}`);
    const childOverlays = doc.layers.overlays
      .filter((overlay) => overlay.groupId === graphic.id)
      .map((overlay) => `${overlay.id}:${overlay.type}@${overlay.regionId}`);
    return [
      `[${graphic.id}] ${graphic.primitive} ${region(graphic.regionId)} ${graphic.color}`,
      ...params,
      graphic.counterpart && graphic.counterpart !== 'none' ? `对侧=${graphic.counterpart}` : '',
      graphic.opacity !== undefined && graphic.opacity < 1 ? `opacity=${fmt(graphic.opacity)}` : '',
      childOverlays.length ? `子图层=${childOverlays.join(', ')}` : '',
    ].filter(Boolean).join(' ');
  }));

  const graphicIds = new Set(doc.layers.graphics.map((graphic) => graphic.id));
  section('独立覆盖层 overlays:', doc.layers.overlays.filter((overlay) =>
    !overlay.groupId || !graphicIds.has(overlay.groupId)).map((overlay) => {
    const detail = overlay.type === 'shape' || overlay.type === 'template-shape' ? ` ${overlay.fill}` : '';
    const description = overlay.type === 'shape' && overlay.description ? ` ${overlay.description}` : '';
    return `[${overlay.id}] ${overlay.type} ${region(overlay.regionId)}${detail}${description}`;
  }));

  section('纹理 patterns:', doc.layers.patterns.map((pattern) =>
    `[${pattern.id}] ${pattern.source} ${pattern.name || pattern.brief} 部位=${pattern.targetMode === 'all' ? '全部' : pattern.targetPartIds.join('/')} opacity=${fmt(pattern.opacity)}`,
  ));

  section('文字 texts (update_text 改字段 / remove_design_layer 删除):', doc.layers.texts.map((text) => {
    const position = text.x !== undefined && text.y !== undefined ? ` (${fmt(text.x)},${fmt(text.y)})` : '';
    return `[${text.id}] ${TEXT_PURPOSE_LABELS[text.targetPathId] || text.targetPathId} "${text.text}" ${region(text.targetRegion)}${position} ${text.fill} 字号${fmt(text.fontSize)}`;
  }));

  section('Logo / 贴图 decals (update_decal 改字段，换图 = 新 designIdea + imagenPrompt):', doc.layers.decals.map((decal) => {
    const place = decal.targetSlotId
      ? `${decal.targetSlotId}${options.slotLabels?.[decal.targetSlotId] ? `(${options.slotLabels[decal.targetSlotId]})` : ''}`
      : `${region(decal.targetRegion)}${decal.x !== undefined ? ` (${fmt(decal.x)},${fmt(decal.y)})` : ''}`;
    return `[${decal.id}] ${place} 内容: ${decal.designIdea || decal.role} scale=${fmt(decal.scale)} ${decalImageState(decal)}`;
  }));

  if (options.slotLabels) {
    const used = new Set(doc.layers.decals.map((decal) => decal.targetSlotId).filter(Boolean));
    const free = Object.entries(options.slotLabels).filter(([id]) => !used.has(id));
    lines.push(`空闲 logo 位: ${free.length ? free.map(([id, label]) => `${id}(${label})`).join(', ') : '无'}`);
  }
  lines.push(`logo 数量: ${doc.layers.decals.length}/2`);
  if (options.focusLayerIds?.length) {
    lines.push(`当前焦点(上一轮刚改过): ${options.focusLayerIds.join(', ')}`);
  }
  return lines.join('\n');
}

function diffById<T extends { id?: string }>(kind: DesignChangeKind, before: T[], after: T[], out: DesignChange[]) {
  const toMap = (items: T[]) => new Map(
    items.filter((item) => item.id).map((item) => [item.id as string, stableStringify(item)] as [string, string]),
  );
  const previous = toMap(before);
  const next = toMap(after);
  for (const [id, value] of next) {
    if (!previous.has(id)) out.push({ op: 'add', kind, id });
    else if (previous.get(id) !== value) out.push({ op: 'update', kind, id });
  }
  for (const id of previous.keys()) {
    if (!next.has(id)) out.push({ op: 'remove', kind, id });
  }
}

/**
 * What one edit changed, by stable layer id. Overlays generated by a
 * parametric graphic (groupId) are reported through their graphic only.
 */
export function diffDesignDocuments(before: Doc, after: Doc): DesignChange[] {
  const changes: DesignChange[] = [];
  const beforeColors = before.layers.colorControls;
  const afterColors = after.layers.colorControls;
  for (const id of new Set([...Object.keys(beforeColors), ...Object.keys(afterColors)])) {
    if (!(id in beforeColors)) changes.push({ op: 'add', kind: 'color', id });
    else if (!(id in afterColors)) changes.push({ op: 'remove', kind: 'color', id });
    else if (beforeColors[id].toLowerCase() !== afterColors[id].toLowerCase()) changes.push({ op: 'update', kind: 'color', id });
  }
  if (stableStringify(before.visualDesignSystem ?? null) !== stableStringify(after.visualDesignSystem ?? null)) {
    changes.push({ op: before.visualDesignSystem ? 'update' : 'add', kind: 'visualSystem', id: 'visualDesignSystem' });
  }
  diffById('graphic', before.layers.graphics, after.layers.graphics, changes);
  // A graphic's overlay changes are folded into the graphic change itself, so
  // an unchanged parent can still report lost/added child overlays (and an
  // orphan groupId is always compared).
  const updatedGraphicIds = new Set(
    changes.filter((change) => change.kind === 'graphic').map((change) => change.id),
  );
  const overlaysToCompare = (doc: Doc) =>
    doc.layers.overlays.filter((overlay) => !overlay.groupId || !updatedGraphicIds.has(overlay.groupId));
  diffById('overlay', overlaysToCompare(before), overlaysToCompare(after), changes);
  diffById('pattern', before.layers.patterns, after.layers.patterns, changes);
  diffById('decal', before.layers.decals, after.layers.decals, changes);
  diffById('text', before.layers.texts, after.layers.texts, changes);
  return changes;
}

/**
 * Client editors send the current document back before a chat turn. The
 * canvas serializer used to drop every `shape` / `template-shape` child
 * overlay while keeping the graphic itself. That is not a deletion: restore
 * them, but only for a systematic piece-wide loss so that deleting individual
 * child overlays on purpose still sticks.
 */
export function restoreGraphicChildOverlays(before: Doc, after: Doc): { document: Doc; restored: string[] } {
  const next = clone(after);
  const shapeTypes = new Set(['shape', 'template-shape']);
  const graphicIds = new Set(next.layers.graphics.map((graphic) => graphic.id));
  const overlayIds = new Set(next.layers.overlays.map((overlay) => overlay.id));

  const shapeChildren = new Map<string, { before: number; after: number }>();
  for (const overlay of before.layers.overlays) {
    if (!overlay.groupId || !graphicIds.has(overlay.groupId) || !shapeTypes.has(overlay.type)) continue;
    const group = shapeChildren.get(overlay.groupId) || { before: 0, after: 0 };
    group.before += 1;
    shapeChildren.set(overlay.groupId, group);
  }
  if (!shapeChildren.size) return { document: next, restored: [] };
  for (const overlay of next.layers.overlays) {
    if (!overlay.groupId || !shapeTypes.has(overlay.type)) continue;
    const group = shapeChildren.get(overlay.groupId);
    if (group) group.after += 1;
  }
  // Any surviving shape child means the client serializer kept them and the
  // missing ones were deleted on purpose.
  if ([...shapeChildren.values()].some((group) => group.after > 0)) {
    return { document: next, restored: [] };
  }

  const restored: string[] = [];
  for (const overlay of before.layers.overlays) {
    if (!overlay.groupId || !graphicIds.has(overlay.groupId) || !shapeTypes.has(overlay.type)) continue;
    if (overlayIds.has(overlay.id)) continue;
    next.layers.overlays.push(clone(overlay));
    restored.push(overlay.id);
  }
  return { document: next, restored };
}

const sameArtwork = (a: Decal, b: Decal) =>
  a.imagenPrompt === b.imagenPrompt && (a.designIdea || '') === (b.designIdea || '');

/**
 * Keep the generated image of every decal whose artwork did not change (the
 * model re-sends specs without assetUrl when it only moves or resizes one),
 * drop stale images of decals whose artwork changed, and report which decals
 * need a new image: new decals and decals with new artwork only.
 */
export function carryOverDecalAssets(before: Doc, after: Doc): { document: Doc; needsImage: string[] } {
  const next = clone(after);
  const previous = new Map(before.layers.decals.filter((decal) => decal.id).map((decal) => [decal.id as string, decal]));
  const needsImage: string[] = [];
  for (const decal of next.layers.decals) {
    const old = decal.id ? previous.get(decal.id) : undefined;
    if (old && sameArtwork(old, decal)) {
      if (!decal.assetUrl && old.assetUrl) {
        decal.assetUrl = old.assetUrl;
        decal.mimeType = old.mimeType;
        decal.status = old.status;
        delete decal.generationError;
      }
      continue;
    }
    if (old?.assetUrl && decal.assetUrl === old.assetUrl) {
      delete decal.assetUrl;
      delete decal.mimeType;
    }
    if (!decal.assetUrl) {
      delete decal.status;
      delete decal.generationError;
      if (decal.id) needsImage.push(decal.id);
    }
  }
  return { document: next, needsImage };
}
