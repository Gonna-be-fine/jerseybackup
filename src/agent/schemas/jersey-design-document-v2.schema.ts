import { z } from 'zod';
import { JerseyDesignOutputSchema } from './jersey-design.schema';

const NormalizedPositionSchema = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  width: z.number().positive().max(2),
  height: z.number().positive().max(2),
});

const OverlayBaseSchema = z.object({
  id: z.string().min(1).max(64).regex(/^[a-z0-9_-]+$/),
  regionId: z.string().min(1).max(80),
  position: NormalizedPositionSchema,
  rotation: z.number().min(-360).max(360).default(0),
  opacity: z.number().min(0).max(1).default(1),
  zIndex: z.number().int().min(-1000).max(1000).default(0),
});

const ImageOverlaySchema = OverlayBaseSchema.extend({
  type: z.literal('image'),
  asset: z.object({
    url: z.string().min(1),
    mimeType: z.string().default('image/png'),
  }),
  fit: z.enum(['contain', 'cover', 'stretch']).default('contain'),
});

const SvgOverlaySchema = OverlayBaseSchema.extend({
  type: z.literal('svg'),
  asset: z.object({
    url: z.string().min(1),
    mimeType: z.literal('image/svg+xml').default('image/svg+xml'),
  }),
});

const ShapeOverlaySchema = OverlayBaseSchema.extend({
  type: z.literal('shape'),
  shape: z.enum(['polygon', 'path']),
  description: z.string().max(240).optional(),
  points: z.array(z.object({
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
  })).min(3).max(128).optional(),
  pathData: z.string().min(1).max(20000).optional(),
  fill: z.string().regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/).optional(),
  stroke: z.string().regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/).optional(),
  strokeWidth: z.number().min(0).max(100).default(0),
});

const TemplateShapeOverlaySchema = OverlayBaseSchema.extend({
  type: z.literal('template-shape'),
  sourceRegionId: z.string().min(1).max(80),
  fill: z.string().regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/),
  stroke: z.string().regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/).optional(),
  strokeWidth: z.number().min(0).max(100).default(0),
});

export const PanelOverlayV2Schema = z.discriminatedUnion('type', [
  ImageOverlaySchema,
  SvgOverlaySchema,
  ShapeOverlaySchema,
  TemplateShapeOverlaySchema,
]).superRefine((value, ctx) => {
  if (value.type !== 'shape') return;
  if (value.shape === 'polygon' && (!value.points || value.points.length < 3)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['points'], message: 'Polygon overlays require at least three points.' });
  }
  if (value.shape === 'path' && !value.pathData) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['pathData'], message: 'Path overlays require pathData.' });
  }
});

export const JerseyDesignDocumentV2Schema = z.object({
  schemaVersion: z.literal(2),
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
  coordinateSpace: z.literal('region-normalized'),
  layers: z.object({
    colorControls: z.record(z.string(), z.string().regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/)),
    overlays: z.array(PanelOverlayV2Schema).max(100).default([]),
    patterns: JerseyDesignOutputSchema.shape.patterns,
    decals: JerseyDesignOutputSchema.shape.decals,
    texts: JerseyDesignOutputSchema.shape.texts,
  }),
  metadata: z.object({
    explanation: z.string().optional(),
    colorsRationale: z.string().optional(),
  }).default({}),
});

export type PanelOverlayV2 = z.infer<typeof PanelOverlayV2Schema>;
export type JerseyDesignDocumentV2 = z.infer<typeof JerseyDesignDocumentV2Schema>;
