import { z } from 'zod';
import { TYPOGRAPHY_FONT_IDS } from '../../ai/config/typography.catalog';

const HexColorSchema = z.string().regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/);

const TextElementSchema = z.object({
  id: z.string().min(1).max(40).regex(/^[a-z0-9_-]+$/).optional(),
  text: z.string().min(1).max(40),
  targetPathId: z.enum(['TEAM_NAME', 'NUMBER_FRONT', 'PLAYER_NAME', 'NUMBER_BACK']),
  // Physical body panel used as the text placement coordinate space.
  targetRegion: z.enum(['FRONT_BODY', 'BACK_BODY']).optional(),
  // Normalized center point inside targetRegion bounds (0..1).
  x: z.number().min(0).max(1).optional(),
  y: z.number().min(0).max(1).optional(),
  fill: HexColorSchema,
  fontFamily: z.enum(TYPOGRAPHY_FONT_IDS).optional(),
  fontSize: z.number().positive().max(500),
  fontWeight: z.number().min(100).max(900).optional(),
  charSpacing: z.number().min(-500).max(2000).optional(),
  textAlign: z.enum(['left', 'center', 'right', 'justify']).optional(),
  lineHeight: z.number().min(0.1).max(5).optional(),
  fontStyle: z.enum(['normal', 'italic']).optional(),
  underline: z.boolean().optional(),
  stroke: z.string().optional(),
  strokeWidth: z.number().min(0).max(30).optional(),
  isCurved: z.boolean(),
  curveValue: z.number().min(-100).max(100),
});

const DecalSchema = z.object({
  id: z.string().min(1).max(40).regex(/^[a-z0-9_-]+$/).optional(),
  role: z.string().min(1).max(64),
  targetSlotId: z.enum(['LOGO_TEAM', 'LOGO_TOP_LEFT', 'LOGO_TOP_RIGHT', 'LOGO_BACK', 'LOGO_BOTTOM']),
  libraryKeyword: z.string().max(100).optional(),
  designIdea: z.string().max(500),
  imagenPrompt: z.string().min(1).max(1000),
  scale: z.number().positive().max(1),
  // AI decides whether the generated decal has a removable plain background.
  removeBackground: z.boolean().default(false),
  leftRatio: z.number().min(0).max(1).optional(),
  topRatio: z.number().min(0).max(1).optional(),
  assetUrl: z.string().url().optional(),
  mimeType: z.string().optional(),
  status: z.enum(['not_requested', 'completed', 'failed']).optional(),
  generationError: z.string().max(500).optional(),
});

const PatternSchema = z.object({
  id: z.string().min(1).max(40).regex(/^[a-z0-9_-]+$/).optional(),
  source: z.enum(['preset', 'generated_svg']),
  patternId: z.string().optional(),
  libraryKeyword: z.string().max(100).optional(),
  brief: z.string().min(1).max(120),
  designIdea: z.string().max(500).optional(),
  targetMode: z.enum(['all', 'parts']),
  targetPartIds: z.array(z.string().min(1)).max(12),
  scale: z.number().positive().max(10),
  angle: z.number().min(-360).max(360),
  opacity: z.number().min(0).max(1),
  offsetX: z.number().min(-200).max(200).optional(),
  offsetY: z.number().min(-200).max(200).optional(),
  patternColor: HexColorSchema.optional(),
  bgColorMode: z.string().max(64).optional(),
  // Resolved renderer asset URL/data URL; populated by the backend after planning.
  url: z.string().optional(),
  name: z.string().optional(),
  category: z.string().optional(),
  generationAttempts: z.number().int().nonnegative().optional(),
  generationError: z.string().optional(),
});

const PanelOverlayPointSchema = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
});

const PanelOverlaySchema = z.object({
  id: z.string().min(1).max(40).regex(/^[a-z0-9_-]+$/),
  regionId: z.enum(['FRONT_BODY', 'BACK_BODY', 'COLLAR', 'LEFT_SLEEVE', 'RIGHT_SLEEVE']),
  fill: HexColorSchema,
  stroke: HexColorSchema.optional(),
  strokeWidth: z.number().min(0).max(100).optional(),
  description: z.string().min(1).max(240),
  opacity: z.number().min(0).max(1).optional(),
  rotation: z.number().min(-360).max(360).optional(),
  zIndex: z.number().int().min(-1000).max(1000).optional(),
  // Points are normalized to the semantic garment-region bounding box.
  points: z.array(PanelOverlayPointSchema).min(3).max(32),
});

const RegionLayerSchema = z.object({
  id: z.string().min(1).max(40).regex(/^[a-z0-9_-]+$/),
  fill: HexColorSchema,
  // The COLLAR template path is one continuous closed trim shape. Keep its overlay full-size so the ring stays connected.
  scale: z.literal(1),
});

const RegionLayersSchema = z.object({
  regionId: z.literal('COLLAR'),
  layers: z.array(RegionLayerSchema).length(1),
});

export const JerseyDesignOutputSchema = z.object({
  jerseyColors: z.record(z.string(), HexColorSchema),
  colorsRationale: z.string().max(1000).optional(),
  texts: z.array(TextElementSchema).max(24),
  decals: z.array(DecalSchema).max(2),
  patterns: z.array(PatternSchema).max(20),
  regionLayers: z.array(RegionLayersSchema).max(1).default([]),
  panelOverlays: z.array(PanelOverlaySchema).max(100).default([]),
  explanation: z.string().max(2000).optional(),
});

export type JerseyDesignOutput = z.infer<typeof JerseyDesignOutputSchema>;
