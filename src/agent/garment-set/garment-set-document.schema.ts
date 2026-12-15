import { z } from 'zod';
import {
  JerseyDesignDocumentV2Schema,
  VisualDesignSystemSchema,
} from '../schemas/jersey-design-document-v2.schema';

/** How one piece of a set was produced in the latest run. */
export const PieceLinkInfoSchema = z.object({
  /** agent = designed by the Agent; rules = derived from the leading piece only; kept = untouched this run. */
  source: z.enum(['agent', 'rules', 'kept']),
  /** Leading piece it was derived from / echoes, when linked. */
  from: z.string().optional(),
  mapped: z.array(z.string()).default([]),
  skipped: z.array(z.object({
    id: z.string(),
    primitive: z.string().optional(),
    reason: z.string(),
  })).default([]),
  /** Set when the Agent pass failed and the rules baseline was kept. */
  agentError: z.string().optional(),
});

/**
 * A product design: one V2 document per garment piece plus the visual design
 * system they share. A single garment is a set with one piece, so jersey-only,
 * shorts-only and suit products share one format, and a revision can change
 * any subset of pieces while keeping the others.
 */
export const GarmentSetDocumentSchema = z.object({
  schemaVersion: z.literal(1),
  kind: z.literal('garment-set'),
  /** Product id from PRODUCT_DEFINITIONS (basketball-jersey, basketball-pant, basketball-suit...). */
  productType: z.string().min(1),
  visualDesignSystem: VisualDesignSystemSchema.optional(),
  /** Piece id (jersey, pant...) -> its design document. Missing = not designed yet. */
  pieces: z.record(z.string(), JerseyDesignDocumentV2Schema),
  links: z.array(z.object({ from: z.string(), to: z.string(), rule: z.string() })).default([]),
  /** Per piece: how it was produced in the latest run. */
  pieceInfo: z.record(z.string(), PieceLinkInfoSchema).default({}),
  renderHints: z.object({
    /** Template regions the renderer must keep above design overlays, per piece. */
    keepOnTopRegionIds: z.record(z.string(), z.array(z.string())).default({}),
  }).default({ keepOnTopRegionIds: {} }),
});

export type GarmentSetDocument = z.infer<typeof GarmentSetDocumentSchema>;
export type PieceLinkInfo = z.infer<typeof PieceLinkInfoSchema>;
