import { z } from 'zod';

const HexColorSchema = z.string().regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/);

export const JerseyConceptSchema = z.object({
  name: z.string().min(2).max(40),
  designDirection: z.string().trim().min(2).max(80),
  visualFocalPoint: z.string().trim().min(5).max(200),
  tagline: z.string().min(2).max(80),
  designPhilosophy: z.string().min(10).max(500),
  palette: z.array(
    z.object({
      name: z.string().min(1).max(30),
      hex: HexColorSchema,
      usage: z.string().min(1).max(100),
    }),
  ).min(2).max(4),
  visualLanguage: z.array(z.string().min(1).max(80)).min(2).max(6),
  panelIdeas: z.array(z.string().min(1).max(160)).min(2).max(5),
  graphicIdeas: z.array(z.string().min(1).max(160)).min(1).max(4),
  imagePrompt: z.string().min(30).max(1800),
});

export const JerseyConceptPlanSchema = z.object({
  brief: z.object({
    theme: z.string().trim().min(2).max(160),
    audience: z.string().min(2).max(100),
    keywords: z.array(z.string().min(1).max(40)).min(2).max(8),
    visualGoals: z.array(z.string().min(1).max(100)).min(2).max(6),
    requiredTexts: z.array(z.string().min(1).max(40)).max(8),
  }),
  concepts: z.array(JerseyConceptSchema).length(3),
}).superRefine((plan, context) => {
  const directions = plan.concepts.map((concept) =>
    concept.designDirection.trim().toLowerCase(),
  );
  if (new Set(directions).size !== 3) {
    context.addIssue({
      code: 'custom',
      path: ['concepts'],
      message: 'The three concepts must use three distinct design directions.',
    });
  }
});

export type JerseyConcept = z.infer<typeof JerseyConceptSchema>;
export type JerseyConceptPlan = z.infer<typeof JerseyConceptPlanSchema>;
