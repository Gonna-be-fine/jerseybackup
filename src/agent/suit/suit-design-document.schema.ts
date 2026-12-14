import { z } from 'zod';
import {
  JerseyDesignDocumentV2Schema,
  VisualDesignSystemSchema,
} from '../schemas/jersey-design-document-v2.schema';

/**
 * A suit (top + pants set) is one V2 document per piece plus the visual
 * design system they share. Each piece keeps its own template, so the design
 * engine still works on one garment at a time.
 */
export const SuitDesignDocumentSchema = z.object({
  schemaVersion: z.literal(1),
  kind: z.literal('suit'),
  /** Requested product type, e.g. "suit". */
  productType: z.string().min(1),
  visualDesignSystem: VisualDesignSystemSchema.optional(),
  /** When true, jersey color/graphic edits are re-applied to the pant by the link rules. */
  linkPieces: z.boolean().default(true),
  pieces: z.object({
    jersey: JerseyDesignDocumentV2Schema,
    pant: JerseyDesignDocumentV2Schema,
  }),
  renderHints: z.object({
    /** Template regions the renderer must keep above design overlays, per piece. */
    keepOnTopRegionIds: z.object({
      jersey: z.array(z.string()).default([]),
      pant: z.array(z.string()).default([]),
    }),
  }),
  link: z.object({
    /** rules = deterministic jersey -> pant link; agent = restyled by the pant Agent. */
    source: z.enum(['rules', 'agent']),
    mapped: z.array(z.string()).default([]),
    skipped: z.array(z.object({
      id: z.string(),
      primitive: z.string().optional(),
      reason: z.string(),
    })).default([]),
    agentError: z.string().optional(),
  }),
});

export type SuitDesignDocument = z.infer<typeof SuitDesignDocumentSchema>;
