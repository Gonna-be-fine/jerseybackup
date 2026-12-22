import { Column, CreateDateColumn, Entity, Index, PrimaryColumn, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

export type DesignMessageRole = 'user' | 'assistant';
export type DesignMessageStatus = 'pending' | 'done' | 'clarify' | 'unchanged' | 'failed';
export type DesignIntent = 'edit' | 'design' | 'realize' | 'concept' | 'select_concept' | 'undo' | 'revert' | 'chat';
export type DesignVersionSource = 'client' | 'ai-edit' | 'ai-design' | 'ai-realize' | 'ai-concept' | 'revert';

/** Per-piece V2 documents (jersey, pant ...). */
export type PieceDocuments = Record<string, unknown>;

/** One design conversation of one user on one product page. */
@Entity('design_conversations')
@Index(['userId', 'productKey', 'updatedAt'])
export class DesignConversation {
  @PrimaryColumn({ type: 'varchar', length: 40 })
  id: string;

  @Column()
  userId: number;

  /** Product id/alias for the backend product catalog (jersey / suit ...). */
  @Column({ type: 'varchar', length: 100 })
  productType: string;

  /** Which editor page the conversation belongs to (route productId); used to restore after a refresh. */
  @Column({ type: 'varchar', length: 120, default: '' })
  productKey: string;

  @Column({ type: 'varchar', length: 120, default: '' })
  title: string;

  /** 0 = no design yet. */
  @Column({ type: 'int', default: 0 })
  currentVersion: number;

  @Column({ type: 'varchar', length: 20, default: 'active' })
  status: 'active' | 'archived';

  /** Durable task state is separate from the chat transcript. */
  @Column({ type: 'json', nullable: true })
  state: {
    focusByPiece?: Record<string, string[]>;
    referenceTask?: {
      id: string;
      referenceImageUrl: string;
      prompt: string;
      productType: string;
      pieces: string[];
      designContext?: Record<string, unknown>;
      visualAnalysis?: unknown;
      compiled?: unknown;
      shortsCompiled?: unknown;
      status: 'running' | 'failed' | 'completed';
      attempts: number;
      lastError?: string;
      updatedAt: string;
    };
  } | null;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}

@Entity('design_messages')
@Index(['conversationId', 'id'])
@Index(['conversationId', 'clientMessageId'])
export class DesignMessage {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ type: 'varchar', length: 40 })
  conversationId: string;

  @Column({ type: 'varchar', length: 12 })
  role: DesignMessageRole;

  @Column({ type: 'text' })
  content: string;

  @Column({ type: 'varchar', length: 20, nullable: true })
  intent: DesignIntent | null;

  @Column({ type: 'varchar', length: 12, default: 'done' })
  status: DesignMessageStatus;

  /** Version this message produced (assistant) or was sent against (user). */
  @Column({ type: 'int', nullable: true })
  version: number | null;

  @Column({ type: 'int', default: 0 })
  costPoints: number;

  /** Client-side id of a user message: a retried request returns the same reply. */
  @Column({ type: 'varchar', length: 64, nullable: true })
  clientMessageId: string | null;

  /** pieces, question, changes, concepts, referenceImageUrl, replyTo ... */
  @Column({ type: 'json', nullable: true })
  payload: Record<string, unknown> | null;

  @CreateDateColumn()
  createdAt: Date;
}

/** Full snapshot of every piece after one step. Reverting copies an old one into a new version. */
@Entity('design_versions')
@Index(['conversationId', 'version'], { unique: true })
export class DesignVersion {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ type: 'varchar', length: 40 })
  conversationId: string;

  @Column({ type: 'int' })
  version: number;

  @Column({ type: 'int', nullable: true })
  parentVersion: number | null;

  @Column({ type: 'varchar', length: 20 })
  source: DesignVersionSource;

  @Column({ type: 'json' })
  documents: PieceDocuments;

  /** Per piece: [{op, kind, id}] relative to the parent version. */
  @Column({ type: 'json', nullable: true })
  changes: Record<string, unknown[]> | null;

  @Column({ type: 'int', nullable: true })
  messageId: number | null;

  @CreateDateColumn()
  createdAt: Date;
}

/** Generated assets of a conversation (logos, reference images) for reuse and audit. */
@Entity('design_assets')
@Index(['conversationId'])
export class DesignAsset {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ type: 'varchar', length: 40 })
  conversationId: string;

  @Column({ type: 'varchar', length: 20 })
  kind: 'logo' | 'reference' | 'concept';

  @Column({ type: 'varchar', length: 500 })
  url: string;

  @Column({ type: 'text', nullable: true })
  prompt: string | null;

  @Column({ type: 'varchar', length: 40, nullable: true })
  pieceId: string | null;

  @Column({ type: 'varchar', length: 40, nullable: true })
  layerId: string | null;

  @CreateDateColumn()
  createdAt: Date;
}
