import { JerseyDesignTools } from './jersey-design.tools';
import { ResourcesService } from '../../resources/resources.service';

describe('JerseyDesignTools', () => {
  const resources = {
    searchResources: jest.fn().mockResolvedValue({
      total: 1,
      items: [
        {
          id: 12,
          name: 'Falcon Crest',
          category: { name: 'Mascot' },
          tags: 'falcon,bird',
          hasPng: true,
          relativePath: 'mascot/falcon.svg',
        },
      ],
    }),
  };

  let service: JerseyDesignTools;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new JerseyDesignTools(resources as unknown as ResourcesService);
  });

  it('exposes the reusable asset search tool without legacy generation tools', async () => {
    const tools = service.getLangChainTools();
    expect(tools).toHaveLength(1);

    const [searchAssets] = tools;
    const result = JSON.parse(
      String(await (searchAssets as any).invoke({ keyword: 'falcon', limit: 3 })),
    );

    expect(resources.searchResources).toHaveBeenCalledWith('falcon', 1, 3);
    expect(result.items[0]).toMatchObject({
      id: 12,
      name: 'Falcon Crest',
      category: 'Mascot',
      hasPng: true,
    });
    expect(result.items[0].svgUrl).toContain('/resources/mascot/falcon.svg');
  });
});
