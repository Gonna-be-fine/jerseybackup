import { z } from 'zod';
import { JerseyDesignOutputSchema } from './jersey-design.schema';
import { JerseyDesignBlueprintSchema } from './jersey-design-blueprint.schema';

/**
 * Canonical, template-independent design payload.
 *
 * The source SVG is immutable. This document stores only editable design
 * instructions and references the exact template coordinate system they use.
 * Renderers (2D Fabric/SVG and 3D UV texture) consume the same layer data.
 */
export const JerseyDesignDocumentSchema = z.object({
  schemaVersion: z.literal(1),
  template: z.object({
    productType: z.string().min(1),
    sourceFile: z.string().min(1),
    viewBox: z.object({
      x: z.number(),
      y: z.number(),
      width: z.number().positive(),
      height: z.number().positive(),
    }),
  }),
  coordinateSpace: z.literal('template-viewBox'),
  layers: z.object({
    colorControls: JerseyDesignOutputSchema.shape.jerseyColors,
    regionLayers: JerseyDesignOutputSchema.shape.regionLayers,
    panelOverlays: JerseyDesignOutputSchema.shape.panelOverlays,
    panelImages: z.array(z.object({
      id: z.string().min(1),
      regionId: z.enum(['FRONT_BODY', 'BACK_BODY', 'LEFT_SLEEVE', 'RIGHT_SLEEVE', 'COLLAR']),
      assetUrl: z.string().min(1).optional(),
      prompt: z.string().optional(),
      aspectRatio: z.string().optional(),
      fit: z.enum(['cover', 'contain', 'stretch']).default('cover'),
      position: z.object({
        x: z.number().min(0).max(1),
        y: z.number().min(0).max(1),
        width: z.number().positive().max(2),
        height: z.number().positive().max(2),
      }).optional(),
      rotation: z.number().min(-360).max(360).optional(),
      opacity: z.number().min(0).max(1).optional(),
      zIndex: z.number().int().min(-1000).max(1000).optional(),
    })).default([]),
    patterns: JerseyDesignOutputSchema.shape.patterns,
    decals: JerseyDesignOutputSchema.shape.decals,
    texts: JerseyDesignOutputSchema.shape.texts,
  }),
  metadata: z.object({
    explanation: z.string().optional(),
    colorsRationale: z.string().optional(),
    designBlueprint: JerseyDesignBlueprintSchema.optional(),
  }).default({}),
});

export type JerseyDesignDocument = z.infer<typeof JerseyDesignDocumentSchema>;
