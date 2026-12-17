import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AgentModule } from '../agent/agent.module';
import { AiModule } from '../ai/ai.module';
import { AiTask } from '../ai/entities/ai-task.entity';
import { ImageGenerationModule } from '../image-generation/image-generation.module';
import { PointsModule } from '../points/points.module';
import { ConversationController } from './conversation.controller';
import { ConversationStore } from './conversation.store';
import { DesignChatService } from './design-chat.service';
import { DesignEditService } from './design-edit.service';
import { DesignAsset, DesignConversation, DesignMessage, DesignVersion } from './entities/design-conversation.entity';
import { IntentRouter } from './intent-router';
import { ProgressHub } from './progress-hub';

/**
 * Conversational design: /ai/chat routes each message (edit / design /
 * realize / concept / undo / chat), keeps a message log and a version chain.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([AiTask, DesignConversation, DesignMessage, DesignVersion, DesignAsset]),
    AgentModule,
    AiModule,
    ImageGenerationModule,
    PointsModule,
  ],
  controllers: [ConversationController],
  providers: [DesignEditService, ConversationStore, IntentRouter, DesignChatService, ProgressHub],
  exports: [DesignEditService, DesignChatService],
})
export class ConversationModule {}
