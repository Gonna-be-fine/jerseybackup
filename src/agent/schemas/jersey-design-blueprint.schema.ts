import { z } from 'zod';

/**
 * Shared visual contract created before any editable garment layers or image
 * assets are generated. It describes art direction, not garment geometry.
 */
export const JerseyDesignBlueprintSchema = z.object({
  concept: z.string().min(1).max(160),
  style: z.string().min(1).max(120),
  palette: z.array(z.object({
    role: z.string().min(1).max(40),
    color: z.string().regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/),
    usage: z.string().min(1).max(160),
  })).min(2).max(6),
  visualLanguage: z.array(z.string().min(1).max(100)).min(2).max(8),
  frontComposition: z.string().min(1).max(400),
  backComposition: z.string().min(1).max(400),
  sleeveTreatment: z.string().min(1).max(240),
  trimTreatment: z.string().min(1).max(240),
  typographyDirection: z.string().min(1).max(240),
  graphicRules: z.array(z.string().min(1).max(160)).min(2).max(8),
  regionTreatments: z.array(z.object({
    regionId: z.enum(['FRONT_BODY', 'BACK_BODY', 'LEFT_SLEEVE', 'RIGHT_SLEEVE']),
    primaryTreatment: z.enum(['color-only', 'panel-image', 'pattern']),
    rationale: z.string().min(1).max(200),
  })).max(4).default([]),
  panelOverlayRequirements: z.array(z.object({
    regionId: z.enum(['FRONT_BODY', 'BACK_BODY']),
    description: z.string().min(1).max(160),
    rationale: z.string().min(1).max(160),
  })).max(6).default([]),
  materialRules: z.array(z.string().min(1).max(160)).max(6).default([]),
  avoid: z.array(z.string().min(1).max(160)).max(8).default([]),
});

export type JerseyDesignBlueprint = z.infer<typeof JerseyDesignBlueprintSchema>;
