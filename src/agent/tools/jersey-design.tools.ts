import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { tool } from 'langchain';
import { z } from 'zod';
import { ResourcesService } from '../../resources/resources.service';
import { ImageGenerationService } from '../../image-generation/image-generation.service';

export interface GeneratedDesignAsset {
  id: string;
  dataUrl: string;
  mimeType: string;
  prompt: string;
}

@Injectable()
export class JerseyDesignTools {
  private readonly logger = new Logger(JerseyDesignTools.name);
  private readonly generatedAssets = new Map<string, GeneratedDesignAsset>();
  private readonly maxStoredAssets = 20;

  constructor(
    private readonly resourcesService: ResourcesService,
    private readonly imageGenerationService: ImageGenerationService,
  ) {}

  getLangChainTools() {
    const searchAssets = tool(
      async ({ keyword, limit }) => {
        const result = await this.resourcesService.searchResources(
          keyword.trim(),
          1,
          limit,
        );
        return JSON.stringify({
          query: keyword,
          total: result.total,
          items: result.items.map((item) => ({
            id: item.id,
            name: item.name,
            category: item.category?.name || '',
            tags: item.tags || '',
            hasPng: item.hasPng,
            svgUrl: `${process.env.RESOURCE_BASE_URL || 'http://localhost:3000'}/resources/${item.relativePath}`,
          })),
        });
      },
      {
        name: 'search_jersey_assets',
        description:
          'Search the existing reusable SVG decal/emblem library by keyword. Use this before generating a new badge when a suitable existing asset may already exist. Returns asset IDs, names, categories, tags and URLs; it does not return SVG source.',
        schema: z.object({
          keyword: z.string().min(1).max(80),
          limit: z.number().int().min(1).max(8).default(5),
        }),
      },
    );

    return [searchAssets];
  }

  consumeGeneratedAsset(id: string): GeneratedDesignAsset | undefined {
    const asset = this.generatedAssets.get(id);
    if (asset) this.generatedAssets.delete(id);
    return asset;
  }

  private trimGeneratedAssets() {
    while (this.generatedAssets.size > this.maxStoredAssets) {
      const oldestId = this.generatedAssets.keys().next().value;
      if (!oldestId) return;
      this.generatedAssets.delete(oldestId);
    }
  }
}
