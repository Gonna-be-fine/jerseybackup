/**
 * Decal placement and decal image prompt, shared by the conversational edit
 * flow. Kept identical to the behaviour in AiService.buildDesignResult so a
 * decal added in chat looks and sits like one from a full design.
 * TODO: let AiService.buildDesignResult use these helpers too.
 */

interface Rect { x: number; y: number; width: number; height: number }

export interface DecalBoundaryInfo {
  viewBox?: Rect;
  imageSlots?: Array<Rect & { id: string }>;
  garmentRegions: Array<{ id: string; bounds?: Rect }>;
}

export interface DecalPlacementFields {
  targetSlotId?: string;
  targetRegion?: string;
  x?: number;
  y?: number;
  leftRatio?: number;
  topRatio?: number;
}

const clamp = (value: unknown, min: number, max: number, fallback: number) => {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
};

/**
 * Canvas-relative centre (leftRatio/topRatio) from a logo slot or a region + x/y.
 * A decal that already has a position keeps it: the customer may have dragged
 * it in the editor. Changing its slot/region (update_decal) clears the old one.
 */
export function positionDecal<T extends DecalPlacementFields>(decal: T, boundary: DecalBoundaryInfo): T {
  if (Number.isFinite(decal.leftRatio) && Number.isFinite(decal.topRatio)) return decal;
  const viewBox = boundary.viewBox;
  const slot = (boundary.imageSlots || []).find((item) => item.id === decal.targetSlotId);
  if (slot && viewBox) {
    return {
      ...decal,
      leftRatio: clamp((slot.x + slot.width / 2 - viewBox.x) / viewBox.width, 0, 1, 0.5),
      topRatio: clamp((slot.y + slot.height / 2 - viewBox.y) / viewBox.height, 0, 1, 0.42),
    };
  }
  const bounds = !slot && decal.targetRegion
    ? boundary.garmentRegions.find((region) => region.id === decal.targetRegion)?.bounds
    : undefined;
  if (bounds && viewBox) {
    return {
      ...decal,
      leftRatio: clamp((bounds.x + bounds.width * (decal.x ?? 0.5) - viewBox.x) / viewBox.width, 0, 1, 0.5),
      topRatio: clamp((bounds.y + bounds.height * (decal.y ?? 0.5) - viewBox.y) / viewBox.height, 0, 1, 0.5),
    };
  }
  return { ...decal, leftRatio: decal.leftRatio ?? 0.5, topRatio: decal.topRatio ?? 0.42 };
}

export function buildDecalImagePrompt(
  decal: { designIdea?: string; role?: string; imagenPrompt: string },
  palette: Array<{ role: string; color: string }>,
): string {
  return [
    'Create ONE isolated, standalone sportswear emblem/decal asset on a square digital canvas. The output is the decal artwork itself, not a picture of a jersey or a product wearing the decal.',
    'SUBJECT: ' + (decal.designIdea || decal.role || 'team crest'),
    'Use a centered emblem composition occupying approximately 60-75% of the square canvas, with a clean silhouette and generous empty margin around it.',
    'The emblem may be a shield, crest, patch, monogram, mascot head, or other single independent team mark when requested. It must remain a self-contained graphic object that could be placed onto a garment as a separate decal.',
    'ABSOLUTELY DO NOT draw a jersey, shirt, basketball uniform, vest, clothing silhouette, garment outline, torso, sleeves, neckline, armholes, hem, seams, stitches, mannequin, person wearing clothing, folded apparel, apparel mockup, front/back product view, or any complete garment. Do not make the emblem itself shaped like a full shirt.',
    'Transparent background if supported; otherwise a clean plain white background. No scene, no fabric texture, no product photography, no perspective, no cast shadow, no watermark, and no unrelated second logo.',
    'Intentional, legible lettering is allowed INSIDE THE EMBLEM when requested: team initials, monograms, short team-name lettering, badge text, and identity numbers. Do not add unrelated slogans, captions, random words, pseudo-text, or illegible glyphs. Do not independently repeat the jersey team name, player name, or jersey number unless the decal brief explicitly requests it inside the emblem.',
    'Use only this restrained jersey palette when appropriate: ' + JSON.stringify(palette) + '. Do not copy the full garment composition or any panel artwork into the decal.',
    'Decal-specific design brief: ' + decal.imagenPrompt,
    'FINAL OUTPUT RULE: one isolated emblem/decal only, centered on a plain square canvas. No garment, no clothing, no jersey mockup, no person, no full uniform, and no surrounding product scene. The result must be usable as a transparent or white-background image layer placed independently onto an existing jersey template.',
  ].join(' ');
}

/** Human label for each logo slot, derived from where it sits on its body region. */
export function describeLogoSlots(
  boundary: DecalBoundaryInfo,
  regionLabels: Record<string, string>,
): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const slot of boundary.imageSlots || []) {
    const cx = slot.x + slot.width / 2;
    const cy = slot.y + slot.height / 2;
    const region = boundary.garmentRegions.find(({ bounds }) =>
      bounds && cx >= bounds.x && cx <= bounds.x + bounds.width && cy >= bounds.y && cy <= bounds.y + bounds.height,
    );
    if (!region?.bounds) {
      labels[slot.id] = slot.id;
      continue;
    }
    const rx = (cx - region.bounds.x) / region.bounds.width;
    const ry = (cy - region.bounds.y) / region.bounds.height;
    const vertical = ry < 0.34 ? '上部' : ry < 0.67 ? '中部' : '下部';
    const horizontal = rx < 0.4 ? '偏左' : rx > 0.6 ? '偏右' : '居中';
    labels[slot.id] = `${regionLabels[region.id] || region.id}${vertical}${horizontal}`;
  }
  return labels;
}
