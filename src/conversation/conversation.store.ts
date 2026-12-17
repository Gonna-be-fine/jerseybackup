import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'crypto';
import { MoreThan, Repository } from 'typeorm';
import {
  DesignAsset,
  DesignConversation,
  DesignMessage,
  DesignVersion,
  type DesignVersionSource,
  type PieceDocuments,
} from './entities/design-conversation.entity';

/**
 * Persistence of design conversations: conversation row, message log and an
 * append-only version chain of full per-piece snapshots. No AI here.
 */
@Injectable()
export class ConversationStore {
  /** One message at a time per conversation (single process). */
  private readonly busy = new Set<string>();

  constructor(
    @InjectRepository(DesignConversation) private readonly conversations: Repository<DesignConversation>,
    @InjectRepository(DesignMessage) private readonly messages: Repository<DesignMessage>,
    @InjectRepository(DesignVersion) private readonly versions: Repository<DesignVersion>,
    @InjectRepository(DesignAsset) private readonly assets: Repository<DesignAsset>,
  ) {}

  async create(userId: number, productType: string, productKey: string, title: string): Promise<DesignConversation> {
    return this.conversations.save(this.conversations.create({
      id: randomUUID(),
      userId,
      productType,
      productKey,
      title: title.slice(0, 120),
      currentVersion: 0,
      status: 'active',
      state: {},
    }));
  }

  async get(userId: number, id: string): Promise<DesignConversation> {
    const conversation = await this.conversations.findOne({ where: { id, userId } });
    if (!conversation) throw new NotFoundException('对话不存在或已被删除。');
    return conversation;
  }

  async latest(userId: number, productKey: string): Promise<DesignConversation | null> {
    return this.conversations.findOne({
      where: { userId, productKey, status: 'active' },
      order: { updatedAt: 'DESC' },
    });
  }

  async archive(conversation: DesignConversation): Promise<void> {
    conversation.status = 'archived';
    await this.conversations.save(conversation);
  }

  async saveConversation(conversation: DesignConversation): Promise<DesignConversation> {
    return this.conversations.save(conversation);
  }

  async listMessages(conversationId: string, limit = 200): Promise<DesignMessage[]> {
    const rows = await this.messages.find({ where: { conversationId }, order: { id: 'DESC' }, take: limit });
    return rows.reverse();
  }

  async findByClientMessageId(conversationId: string, clientMessageId: string): Promise<{ user: DesignMessage; reply: DesignMessage | null } | null> {
    const user = await this.messages.findOne({ where: { conversationId, clientMessageId, role: 'user' } });
    if (!user) return null;
    const after = await this.messages.find({
      where: { conversationId, role: 'assistant', id: MoreThan(user.id) },
      order: { id: 'ASC' },
      take: 5,
    });
    const reply = after.find((item) => (item.payload as { replyTo?: number } | null)?.replyTo === user.id) || null;
    return { user, reply };
  }

  async addMessage(message: Partial<DesignMessage> & Pick<DesignMessage, 'conversationId' | 'role' | 'content'>): Promise<DesignMessage> {
    return this.messages.save(this.messages.create({ status: 'done', costPoints: 0, intent: null, version: null, clientMessageId: null, payload: null, ...message }));
  }

  async saveMessage(message: DesignMessage): Promise<DesignMessage> {
    return this.messages.save(message);
  }

  async getVersion(conversationId: string, version: number): Promise<DesignVersion | null> {
    if (!version) return null;
    return this.versions.findOne({ where: { conversationId, version } });
  }

  async listVersions(conversationId: string): Promise<Array<Pick<DesignVersion, 'version' | 'parentVersion' | 'source' | 'messageId' | 'createdAt'>>> {
    return this.versions.find({
      where: { conversationId },
      select: ['version', 'parentVersion', 'source', 'messageId', 'createdAt'],
      order: { version: 'ASC' },
    });
  }

  /** Append a version on top of the current one and make it current. */
  async addVersion(
    conversation: DesignConversation,
    input: { source: DesignVersionSource; documents: PieceDocuments; changes?: Record<string, unknown[]> | null; messageId?: number | null; parentVersion?: number | null },
  ): Promise<DesignVersion> {
    const version = await this.versions.save(this.versions.create({
      conversationId: conversation.id,
      version: conversation.currentVersion + 1,
      parentVersion: input.parentVersion === undefined ? (conversation.currentVersion || null) : input.parentVersion,
      source: input.source,
      documents: input.documents,
      changes: input.changes ?? null,
      messageId: input.messageId ?? null,
    }));
    conversation.currentVersion = version.version;
    await this.conversations.save(conversation);
    return version;
  }

  async addAsset(asset: Partial<DesignAsset> & Pick<DesignAsset, 'conversationId' | 'kind' | 'url'>): Promise<void> {
    await this.assets.save(this.assets.create({ prompt: null, pieceId: null, layerId: null, ...asset }));
  }

  /** Serialize work on one conversation: a second message while one runs gets 409. */
  async withLock<T>(conversationId: string, action: () => Promise<T>): Promise<T> {
    if (this.busy.has(conversationId)) {
      throw new ConflictException('上一条消息还在处理中，请稍等它完成后再发送。');
    }
    this.busy.add(conversationId);
    try {
      return await action();
    } finally {
      this.busy.delete(conversationId);
    }
  }
}
