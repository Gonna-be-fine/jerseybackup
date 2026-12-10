import { GarmentDesignPlanSchema } from './garment-design-plan.schema';

describe('GarmentDesignPlanSchema', () => {
  const validPlan = {
    schemaVersion: 1,
    productType: 'basketball-jersey',
    concept: {
      name: 'Velocity',
      designPhilosophy: 'A restrained competition uniform built around directional movement.',
    },
    visualSystem: {
      palette: [
        { role: 'base', color: '#10131C', usage: 'Primary body color.' },
        { role: 'accent', color: '#1677FF', usage: 'Structural accent.' },
      ],
      visualLanguage: ['directional geometry', 'controlled contrast'],
      typographyDirection: 'Condensed athletic lettering with strong legibility.',
    },
    regions: [
      {
        regionId: 'FRONT_BODY',
        designIntent: 'Establish the main visual identity without obscuring editable team text.',
        baseColor: '#10131C',
        elements: [
          {
            id: 'front-rail',
            type: 'overlay',
            role: 'structural-accent',
            designIntent: 'Frame the torso with a clean vertical accent.',
            visualDescription: 'A narrow electric-blue geometric rail.',
            placement: 'Along the outer side of the front body.',
            implementation: {
              type: 'overlay',
              shapeDescription: 'A single continuous tapered polygon.',
            },
          },
          {
            id: 'front-texture',
            type: 'pattern',
            role: 'supporting-texture',
            designIntent: 'Add subtle surface depth.',
            visualDescription: 'A low-contrast repeating micro-grid.',
            placement: 'Restricted to the lower side area.',
            implementation: {
              type: 'pattern',
              repeatDescription: 'Small evenly spaced grid units.',
            },
          },
        ],
      },
    ],
    identityElements: [
      {
        type: 'text',
        id: 'team-name',
        role: 'team-identity',
        text: 'VELOCITY',
        targetPathId: 'TEAM_NAME',
        targetRegion: 'FRONT_BODY',
        placement: 'Centered across the upper chest.',
        typographyIntent: 'Large condensed athletic lettering.',
      },
    ],
    relationships: [],
  };

  it('allows multiple surface elements on the same physical region', () => {
    const result = GarmentDesignPlanSchema.safeParse(validPlan);
    expect(result.success).toBe(true);
  });

  it('keeps identity elements separate from surface elements', () => {
    const result = GarmentDesignPlanSchema.safeParse(validPlan);
    if (!result.success) throw result.error;

    expect(result.data.regions[0].elements).toHaveLength(2);
    expect(result.data.identityElements).toHaveLength(1);
    expect(result.data.identityElements[0].type).toBe('text');
  });

  it('rejects an unsupported surface implementation type', () => {
    const invalid: any = structuredClone(validPlan);
    invalid.regions[0].elements[0].type = 'decal';

    expect(GarmentDesignPlanSchema.safeParse(invalid).success).toBe(false);
  });
});
