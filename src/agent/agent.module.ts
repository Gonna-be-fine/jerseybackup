import { Module } from '@nestjs/common';
import { BoundaryModule } from '../boundary/boundary.module';
import { ResourcesModule } from '../resources/resources.module';
import { ImageGenerationModule } from '../image-generation/image-generation.module';
import { JerseyBoundaryTools } from '../ai/tools/jersey-boundary.tools';
import { JerseyDesignAgent } from './jersey-design-agent.service';
import { JerseyDesignStateService } from './jersey-design-state.service';
import { JerseyDesignStateTools } from './tools/jersey-design-state.tools';
import { ZhipuChatModelProvider } from './providers/zhipu-chat-model.provider';
import { JerseyDesignTools } from './tools/jersey-design.tools';
import { GarmentGraphicsService } from './graphics/garment-graphics.service';
import { GarmentSetService } from './garment-set/garment-set.service';

@Module({
  imports: [BoundaryModule, ResourcesModule, ImageGenerationModule],
  providers: [
    JerseyBoundaryTools,
    JerseyDesignTools,
    ZhipuChatModelProvider,
    JerseyDesignAgent,
    JerseyDesignStateService,
    JerseyDesignStateTools,
    GarmentGraphicsService,
    GarmentSetService,
  ],
  exports: [JerseyBoundaryTools, JerseyDesignTools, JerseyDesignAgent, JerseyDesignStateService, JerseyDesignStateTools, ZhipuChatModelProvider, GarmentGraphicsService, GarmentSetService],
})
export class AgentModule {}
