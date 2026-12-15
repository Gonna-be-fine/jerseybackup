import { BadRequestException } from '@nestjs/common';
import { BoundaryService } from '../../boundary/boundary.service';
import { JerseyBoundaryTools } from './jersey-boundary.tools';

describe('JerseyBoundaryTools', () => {
  let boundaryService: jest.Mocked<Pick<BoundaryService, 'getBoundary' | 'getGarmentRegion' | 'validatePlacement' | 'getSupportedProductTypes'>>;
  let tools: JerseyBoundaryTools;

  beforeEach(() => {
    boundaryService = {
      getBoundary: jest.fn(),
      getGarmentRegion: jest.fn(),
      validatePlacement: jest.fn(),
      getSupportedProductTypes: jest.fn().mockReturnValue(['basketball']),
    };
    tools = new JerseyBoundaryTools(boundaryService as unknown as BoundaryService);
  });

  it('publishes Gemini function declarations for boundary, region geometry, and placement tools', () => {
    const declarations = tools.getFunctionDeclarations();
    expect(declarations.map((item) => item.name)).toEqual([
      'get_jersey_boundary',
      'get_garment_region',
      'validate_image_placement',
    ]);
    expect(declarations[2].parameters).toHaveProperty('required');
  });

  it('exposes LangChain tools with Zod argument validation', async () => {
    const [getBoundary, getGarmentRegion, validatePlacement] = tools.getLangChainTools();

    expect(getBoundary.name).toBe('get_jersey_boundary');
    expect(getGarmentRegion.name).toBe('get_garment_region');
    expect(validatePlacement.name).toBe('validate_image_placement');

    const validateTool = validatePlacement as any;
    await expect(
      validateTool.invoke({
        productType: 'basketball',
        targetRegion: 'COLOUR_BASE',
        x: 10,
        y: 20,
        width: -1,
        height: 40,
      } as any),
    ).rejects.toBeDefined();
  });

  it('returns a compact boundary summary without raw SVG path data', async () => {
    boundaryService.getBoundary.mockResolvedValue({
      productType: 'basketball',
      sourceFile: 'basketball-jersey.svg',
      viewBox: { x: 0, y: 0, width: 4818, height: 4818 },
      colorRegions: [],
      garmentRegions: [{
        id: 'FRONT_BODY',
        name: '前衣身',
        description: '篮球服正面的主体布面区域',
        side: 'front',
        fill: '#111111',
        geometry: 'M0 0 H10 V10 Z',
        geometryBounds: { x: 0, y: 0, width: 10, height: 10 },
        geometryLocalBounds: { x: 0, y: 0, width: 10, height: 10 },
        matrix: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 },
        allowedOperations: ['fill', 'overlay', 'pattern'],
      }],
      imageSlots: [],
      textPaths: [],
    });

    const result = await tools.execute('get_jersey_boundary', { productType: 'basketball' });
    expect(result).toMatchObject({
      productType: 'basketball',
      garmentRegions: [{ id: 'FRONT_BODY', bounds: { x: 0, y: 0, width: 10, height: 10 }, allowedOperations: ['fill', 'overlay', 'pattern'] }],
    });
    expect(JSON.stringify(result)).not.toContain('M0 0 H10');
  });

  it('returns exact geometry only for the requested semantic garment region', async () => {
    const region = {
      id: 'COLLAR',
      name: '领口',
      description: '篮球服领口区域',
      side: 'shared' as const,
      fill: '#daaa32',
      geometry: 'M0 0 H10 V10 Z',
      geometryBounds: { x: 0, y: 0, width: 10, height: 10 },
      geometryLocalBounds: { x: 0, y: 0, width: 10, height: 10 },
      matrix: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 },
      allowedOperations: ['fill', 'overlay', 'pattern'],
    };
    boundaryService.getGarmentRegion.mockResolvedValue({
      productType: 'basketball',
      viewBox: { x: 0, y: 0, width: 4818, height: 4818 },
      region,
    });

    const result = await tools.execute('get_garment_region', {
      productType: 'basketball',
      regionId: 'COLLAR',
    });

    expect(boundaryService.getGarmentRegion).toHaveBeenCalledWith('basketball', 'COLLAR');
    expect(result).toMatchObject({
      region: { id: 'COLLAR', geometry: 'M0 0 H10 V10 Z', matrix: region.matrix },
    });
  });
  it('dispatches placement validation to the shared boundary service', async () => {
    boundaryService.validatePlacement.mockResolvedValue({ valid: true } as any);
    await tools.execute('validate_image_placement', {
      productType: 'basketball',
      targetRegion: 'FRONT_BODY',
      x: 10,
      y: 20,
      width: 30,
      height: 40,
      rotation: 15,
    });

    expect(boundaryService.validatePlacement).toHaveBeenCalledWith('basketball', {
      targetRegion: 'FRONT_BODY',
      x: 10,
      y: 20,
      width: 30,
      height: 40,
      rotation: 15,
    });
  });

  it('rejects unknown tools and malformed arguments', async () => {
    await expect(tools.execute('missing_tool', {})).rejects.toBeInstanceOf(BadRequestException);
    await expect(tools.execute('get_jersey_boundary', { productType: '' }))
      .rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('JerseyBoundaryTools with jersey + pant templates', () => {
  let boundaryService: jest.Mocked<Pick<BoundaryService, 'getBoundary' | 'getSupportedProductTypes'>>;
  let tools: JerseyBoundaryTools;

  beforeEach(() => {
    boundaryService = {
      getBoundary: jest.fn().mockResolvedValue({
        productType: 'basketball-pant', sourceFile: 'p.svg', viewBox: { x: 0, y: 0, width: 1, height: 1 },
        colorRegions: [], garmentRegions: [], imageSlots: [], textPaths: [],
      }),
      getSupportedProductTypes: jest.fn().mockReturnValue(['basketball', 'basketball-pant']),
    };
    tools = new JerseyBoundaryTools(boundaryService as unknown as BoundaryService);
  });

  it('resolves exact keys, aliases and unknown labels by garment kind', () => {
    expect(tools.resolveProductType('basketball-pant')).toBe('basketball-pant');
    expect(tools.resolveProductType('jersey')).toBe('basketball');
    expect(tools.resolveProductType('pant')).toBe('basketball-pant');
    expect(tools.resolveProductType('Shorts')).toBe('basketball-pant');
    // Generic / model-written upper-garment labels keep mapping to the jersey.
    expect(tools.resolveProductType('sportswear')).toBe('basketball');
    expect(tools.resolveProductType('basketball jersey')).toBe('basketball');
    expect(tools.resolveProductType('篮球短裤')).toBe('basketball-pant');
  });

  it('treats a multi-piece product as a set of pieces, never as one template', () => {
    expect(() => tools.resolveProductType('suit')).toThrow(BadRequestException);
    expect(() => tools.resolveProductType('basketball-suit')).toThrow(BadRequestException);
    // Single-piece product ids still resolve to their template.
    expect(tools.resolveProductType('basketball-pant')).toBe('basketball-pant');
  });

  it('pins every boundary tool to the server-chosen template', async () => {
    const [getBoundary] = tools.getLangChainTools('basketball-pant');
    await (getBoundary as any).invoke({ productType: 'jersey' });
    expect(boundaryService.getBoundary).toHaveBeenCalledWith('basketball-pant');
    expect(getBoundary.description).toContain('fixed by the server');
  });
});
