import { z } from 'zod';

const HexColorSchema = z.string().regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/);

const PaletteEntrySchema = z.object({
  role: z.string().min(1).max(40),
  color: HexColorSchema,
  usage: z.string().min(1).max(200),
});

const SurfaceElementBaseSchema = z.object({
  id: z.string().min(1).max(40).regex(/^[a-z0-9_-]+$/),
  role: z.string().min(1).max(64),
  designIntent: z.string().min(1).max(240),
  visualDescription: z.string().min(1).max(500),
  placement: z.string().min(1).max(240),
});

const OverlayElementSchema = SurfaceElementBaseSchema.extend({
  implementation: z.object({
    type: z.literal('overlay'),
    shapeDescription: z.string().min(1).max(300),
  }),
});

const PanelImageElementSchema = SurfaceElementBaseSchema.extend({
  implementation: z.object({
    type: z.literal('panel-image'),
    imageBrief: z.string().min(1).max(500),
  }),
});

const PatternElementSchema = SurfaceElementBaseSchema.extend({
  implementation: z.object({
    type: z.literal('pattern'),
    repeatDescription: z.string().min(1).max(300),
  }),
});

export const SurfaceElementSchema = z.discriminatedUnion('type', [
  OverlayElementSchema.extend({ type: z.literal('overlay') }).omit({ implementation: true }).extend({
    implementation: OverlayElementSchema.shape.implementation,
  }),
  PanelImageElementSchema.extend({ type: z.literal('panel-image') }).omit({ implementation: true }).extend({
    implementation: PanelImageElementSchema.shape.implementation,
  }),
  PatternElementSchema.extend({ type: z.literal('pattern') }).omit({ implementation: true }).extend({
    implementation: PatternElementSchema.shape.implementation,
  }),
]);

const RegionDesignSchema = z.object({
  regionId: z.string().min(1).max(80),
  designIntent: z.string().min(1).max(400),
  baseColor: HexColorSchema.optional(),
  elements: z.array(SurfaceElementSchema).max(12).default([]),
});

const TextIdentitySchema = z.object({
  type: z.literal('text'),
  id: z.string().min(1).max(40).regex(/^[a-z0-9_-]+$/),
  role: z.string().min(1).max(64),
  text: z.string().min(1).max(40),
  targetPathId: z.enum(['TEAM_NAME', 'NUMBER_FRONT', 'PLAYER_NAME', 'NUMBER_BACK']),
  targetRegion: z.enum(['FRONT_BODY', 'BACK_BODY']),
  placement: z.string().min(1).max(240),
  typographyIntent: z.string().min(1).max(300),
});

const DecalIdentitySchema = z.object({
  type: z.literal('decal'),
  id: z.string().min(1).max(40).regex(/^[a-z0-9_-]+$/),
  role: z.string().min(1).max(64),
  targetSlotId: z.enum(['LOGO_TEAM', 'LOGO_TOP_LEFT', 'LOGO_TOP_RIGHT', 'LOGO_BACK', 'LOGO_BOTTOM']),
  designIdea: z.string().min(1).max(500),
  imagePrompt: z.string().min(1).max(1000),
  removeBackground: z.boolean(),
});

const DesignRelationshipSchema = z.object({
  from: z.string().min(1).max(80),
  to: z.string().min(1).max(80),
  relationship: z.string().min(1).max(200),
  rationale: z.string().min(1).max(240),
});

const DesignReviewSchema = z.object({
  score: z.number().min(0).max(10),
  strengths: z.array(z.string().min(1).max(200)).max(6),
  issues: z.array(z.string().min(1).max(200)).max(8),
  revisionRequired: z.boolean(),
});

export const GarmentDesignPlanSchema = z.object({
  schemaVersion: z.literal(1),
  productType: z.string().min(1).max(80),
  concept: z.object({
    name: z.string().min(1).max(120),
    designPhilosophy: z.string().min(1).max(800),
  }),
  visualSystem: z.object({
    palette: z.array(PaletteEntrySchema).min(2).max(8),
    visualLanguage: z.array(z.string().min(1).max(160)).min(1).max(10),
    typographyDirection: z.string().min(1).max(300),
    materialDirection: z.string().max(300).optional(),
  }),
  regions: z.array(RegionDesignSchema).min(1).max(24),
  identityElements: z.array(z.discriminatedUnion('type', [
    TextIdentitySchema,
    DecalIdentitySchema,
  ])).max(32).default([]),
  relationships: z.array(DesignRelationshipSchema).max(24).default([]),
  review: DesignReviewSchema.optional(),
});

export type GarmentDesignPlan = z.infer<typeof GarmentDesignPlanSchema>;
export type SurfaceElement = z.infer<typeof SurfaceElementSchema>;
