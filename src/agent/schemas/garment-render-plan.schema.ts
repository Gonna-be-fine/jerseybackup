import { z } from 'zod';

const HexColorSchema = z.string().regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/);

const PointSchema = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
});

const RenderOverlaySchema = z.object({
  id: z.string().min(1).max(40).regex(/^[a-z0-9_-]+$/),
  fill: HexColorSchema,
  points: z.array(PointSchema).min(3).max(32),
  zIndex: z.number().int().min(0).max(100).default(0),
});

const RenderRegionSchema = z.object({
  regionId: z.enum(['FRONT_BODY', 'BACK_BODY', 'LEFT_SLEEVE', 'RIGHT_SLEEVE', 'COLLAR']),
  baseColor: HexColorSchema.optional(),
  overlays: z.array(RenderOverlaySchema).max(30).default([]),
});

const RenderTextSchema = z.object({
  id: z.string().min(1).max(40).regex(/^[a-z0-9_-]+$/),
  text: z.string().min(1).max(40),
  targetPathId: z.enum(['TEAM_NAME', 'NUMBER_FRONT', 'PLAYER_NAME', 'NUMBER_BACK']),
  targetRegion: z.enum(['FRONT_BODY', 'BACK_BODY']),
  fontFamily: z.string().min(1).max(80),
  fill: HexColorSchema,
  fontSizeRatio: z.number().min(0.5).max(4),
  charSpacing: z.number().min(-500).max(2000).default(100),
  stroke: HexColorSchema.optional(),
  strokeWidth: z.number().min(0).max(30).default(0),
});

const PendingElementSchema = z.object({
  regionId: z.string().min(1).max(80),
  elementId: z.string().min(1).max(40),
  implementationType: z.enum(['panel-image', 'pattern']),
  reason: z.string().min(1).max(200),
});

export const GarmentRenderPlanSchema = z.object({
  schemaVersion: z.literal(1),
  coordinateSpace: z.literal('region-relative'),
  regions: z.array(RenderRegionSchema).max(24),
  texts: z.array(RenderTextSchema).max(32),
  pendingElements: z.array(PendingElementSchema).max(100).default([]),
});

export type GarmentRenderPlan = z.infer<typeof GarmentRenderPlanSchema>;
