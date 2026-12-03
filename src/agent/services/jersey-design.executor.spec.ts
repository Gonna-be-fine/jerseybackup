import { BadRequestException } from '@nestjs/common';
import { BoundaryService } from '../../boundary/boundary.service';
import { JerseyDesignExecutor } from './jersey-design.executor';

describe('JerseyDesignExecutor', () => {
  let boundaryService: jest.Mocked<Pick<BoundaryService, 'getBoundary'>>;
  let executor: JerseyDesignExecutor;

  beforeEach(() => {
    boundaryService = { getBoundary: jest.fn() };
    executor = new JerseyDesignExecutor(boundaryService as unknown as BoundaryService);
  });

  it('creates two independently clipped inset layers from the template collar path', async () => {
    const geometry = 'M0 0 H100 V40 H0 Z';
    boundaryService.getBoundary.mockResolvedValue({
      productType: 'basketball',
      sourceFile: 'basketball-jersey-pure.svg',
      viewBox: { x: 0, y: 0, width: 4818, height: 4818 },
      colorRegions: [],
      garmentRegions: [{
        id: 'COLLAR',
        name: '领口',
        description: '篮球服领口',
        side: 'shared',
        fill: '#daaa32',
        geometry,
        geometryBounds: { x: 10, y: 20, width: 100, height: 40 },
        geometryLocalBounds: { x: 0, y: 0, width: 100, height: 40 },
        matrix: { a: 1, b: 0, c: 0, d: 1, e: 10, f: 20 },
        allowedOperations: ['fill', 'overlay', 'pattern'],
      }],
      imageSlots: [],
      textPaths: [],
    });

    const result = await executor.execute('basketball', [{
      regionId: 'COLLAR',
      layers: [
        { id: 'outer-gold', fill: '#D6A52A', scale: 1 },
        { id: 'inner-white', fill: '#F5F5F5', scale: 0.82 },
      ],
    }]);

    expect(result.svg).toContain('<clipPath id="clip-collar"');
    expect(result.svg).toContain('id="outer-gold-collar"');
    expect(result.svg).toContain('id="inner-white-collar"');
    expect(result.svg.match(/clip-path="url\(#clip-collar\)"/g)).toHaveLength(2);
    expect(result.svg).toContain('fill="#D6A52A"');
    expect(result.svg).toContain('fill="#F5F5F5"');
    expect(result.layers[0].layers[0].transform).toEqual({
      a: 1, b: 0, c: 0, d: 1, e: 10, f: 20,
    });
    expect(result.layers[0].layers[1].transform.e).toBeCloseTo(19);
    expect(result.layers[0].layers[1].transform.f).toBeCloseTo(23.6);
  });

  it('rejects a region not present in the template', async () => {
    boundaryService.getBoundary.mockResolvedValue({
      productType: 'basketball',
      sourceFile: 'basketball-jersey-pure.svg',
      viewBox: { x: 0, y: 0, width: 4818, height: 4818 },
      colorRegions: [],
      garmentRegions: [],
      imageSlots: [],
      textPaths: [],
    });

    await expect(executor.execute('basketball', [{
      regionId: 'NOT_A_REGION',
      layers: [{ id: 'outer', fill: '#ffffff', scale: 1 }],
    }])).rejects.toBeInstanceOf(BadRequestException);
  });

  it('returns an empty result when no region layers are requested', async () => {
    const result = await executor.execute('basketball', []);
    expect(result).toEqual({ svg: '', layers: [] });
    expect(boundaryService.getBoundary).not.toHaveBeenCalled();
  });
});
