export interface SvgViewBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SvgMatrix {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
}

export type BoundarySide = 'front' | 'back' | 'unknown';

export interface ColorRegion {
  id: string;
  name: string;
  ename: string;
  side: BoundarySide;
  fill: string | null;
  /** Original SVG path data. Kept intact for downstream clipping and collision work. */
  geometry: string;
  /** Exact path bounds before transforms, then conservative AABB after SVG transforms. */
  geometryBounds: { x: number; y: number; width: number; height: number } | null;
  /** Transform from this path's local coordinates to the root SVG coordinate system. */
  matrix: SvgMatrix;

}

export interface ImageSlot {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Axis-aligned bounds after applying the image and ancestor transforms. */
  bounds: { x: number; y: number; width: number; height: number };
  /** Full SVG transform matrix from image-local coordinates to root SVG coordinates. */
  matrix: SvgMatrix;
  sourceTransform: string | null;
}

export interface TextPath {
  /** Stable SVG path ID, e.g. TEAM_NAME or NUMBER_FRONT. */
  pathId: string;
  /** Parent legacy group ID when the path is nested in a registered group. */
  groupId: string | null;
  purpose: string;
  path: string;
  /** Bounds in root SVG viewBox coordinates. */
  bounds: { x: number; y: number; width: number; height: number };
  /** Transform from path-local coordinates to root SVG coordinates. */
  matrix: SvgMatrix;
}

export type GarmentRegionSide = 'front' | 'back' | 'left' | 'right' | 'shared';

export interface GarmentRegion {
  id: string;
  name: string;
  description: string;
  side: GarmentRegionSide;
  fill: string | null;
  /** Original SVG path data; used by the deterministic design executor for clipping. */
  geometry: string;
  geometryBounds: { x: number; y: number; width: number; height: number } | null;
  /** Exact path-local bounds before ancestor transforms. */
  geometryLocalBounds: { x: number; y: number; width: number; height: number } | null;
  matrix: SvgMatrix;
  allowedOperations: string[];
}

export interface BoundaryContext {
  productType: string;
  sourceFile: string;
  viewBox: SvgViewBox;
  colorRegions: ColorRegion[];
  /** Semantic physical regions extracted from the dedicated pure garment template. */
  garmentRegions: GarmentRegion[];
  imageSlots: ImageSlot[];
  textPaths: TextPath[];
}
