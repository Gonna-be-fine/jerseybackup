import { Injectable, Logger } from '@nestjs/common';
import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { z } from 'zod';
import { ZhipuChatModelProvider } from '../agent/providers/zhipu-chat-model.provider';
import type { DesignIntent } from './entities/design-conversation.entity';

export interface RouteInput {
  message: string;
  /** Pieces of the product in order, with labels and whether each has a design. */
  pieces: Array<{ id: string; label: string; designed: boolean; summary?: string }>;
  /** The piece the customer has selected in the panel (fallback target). */
  activePieceId?: string;
  hasImage: boolean;
  selectedConceptId?: string;
  /** The previous assistant turn, for follow-ups (answers, "就按第 2 张"). */
  lastAssistant?: { intent: DesignIntent | null; status: string; pieces?: string[]; conceptCount?: number } | null;
  history?: Array<{ role: 'user' | 'assistant'; content: string }>;
}

export interface RouteDecision {
  intent: DesignIntent;
  pieces: string[];
  /** revert: target version. */
  version?: number;
  /** select_concept: 0-based index when picked by words ("第 2 张"). */
  conceptIndex?: number;
  by: 'rule' | 'model' | 'fallback';
  reason?: string;
}

const CN_DIGITS: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
const toNumber = (raw: string) => {
  if (/^\d+$/.test(raw)) return Number(raw);
  if (raw.length === 1) return CN_DIGITS[raw];
  if (raw.startsWith('十')) return 10 + (CN_DIGITS[raw[1]] || 0);
  if (raw.endsWith('十')) return (CN_DIGITS[raw[0]] || 0) * 10;
  return (CN_DIGITS[raw[0]] || 0) * 10 + (CN_DIGITS[raw[2]] || 0);
};

/** Max concept previews per message (each one is an image generation + points). */
export const MAX_CONCEPTS = 4;

/**
 * How many preview images the customer asked for: "两张" -> 2, "3 套" -> 3,
 * "几张 / 一些 / 多张" -> 3, nothing said -> 1. Capped at MAX_CONCEPTS.
 */
export function conceptCountOf(text: string): number {
  const counted = /(\d+|[一二两三四五六七八九十])\s*(?:张|个|套|款|种|幅|版)/.exec(text);
  if (counted) return Math.min(MAX_CONCEPTS, Math.max(1, toNumber(counted[1]) || 1));
  if (/几(?:张|个|套|款|种|幅|版)|一些|多张|多套|多个/.test(text)) return 3;
  return 1;
}

/** Pieces named in the text: 裤 -> pant, 上衣/胸/袖... -> jersey, 整套/全套/上下 -> all. */
export function detectPieces(text: string, pieceIds: string[]): string[] {
  if (pieceIds.length < 2) return [...pieceIds];
  if (/整套|全套|套装|上下装|上衣和裤|裤子和上衣|衣服和裤/.test(text)) return [...pieceIds];
  const found: string[] = [];
  if (pieceIds.includes('jersey') && /上衣|球衣|衣服|衣身|胸|袖|领|背后|后背|背面|正面/.test(text)) found.push('jersey');
  if (pieceIds.includes('pant') && /裤|腰头|裤脚/.test(text)) found.push('pant');
  return pieceIds.filter((id) => found.includes(id));
}

/** Deterministic routes that need no model call. null = ask the classifier. */
export function routeByRules(input: RouteInput): RouteDecision | null {
  const text = input.message.trim();
  const pieceIds = input.pieces.map((piece) => piece.id);
  const named = detectPieces(text, pieceIds);
  const targets = named.length ? named : input.activePieceId && pieceIds.includes(input.activePieceId) ? [input.activePieceId] : pieceIds.slice(0, 1);
  const designedAny = input.pieces.some((piece) => piece.designed);

  if (input.selectedConceptId) return { intent: 'select_concept', pieces: ['jersey'], by: 'rule' };
  if (input.hasImage) return { intent: 'realize', pieces: named.length ? named : pieceIds, by: 'rule' };

  const revert = /(?:回到|退回到?|恢复到?|还原到|切回|换回)\s*第?\s*(\d+|[一二两三四五六七八九十]{1,3})\s*(?:版|个版本)/.exec(text);
  if (revert) return { intent: 'revert', pieces: [], version: toNumber(revert[1]), by: 'rule' };
  if (/^(?:撤销|撤回|undo|回退|上一步|退回上一步|恢复上一步|撤销(?:上一步|刚才|这次)?(?:的)?(?:修改|操作)?|不要刚才的(?:修改)?|还原刚才的?(?:修改)?)[。.!！]?$/i.test(text)) {
    return { intent: 'undo', pieces: [], by: 'rule' };
  }

  const last = input.lastAssistant;
  if (last?.conceptCount) {
    const pick = /第\s*([1-9]|[一二两三四五六七八九])\s*(?:个|张|套|款|种|幅)/.exec(text);
    if (pick) return { intent: 'select_concept', pieces: ['jersey'], conceptIndex: toNumber(pick[1]) - 1, by: 'rule' };
    if (last.conceptCount === 1 && /就(?:按|用|选|要)?(?:这|那)(?:个|张|套|款)|就它|就这样|可以[，,]?(?:就)?(?:按|用)/.test(text)) {
      return { intent: 'select_concept', pieces: ['jersey'], conceptIndex: 0, by: 'rule' };
    }
  }
  // The customer answers the question the edit asked ("删队名").
  if (last?.status === 'clarify' && last.intent === 'edit' && text.length <= 40) {
    return { intent: 'edit', pieces: named.length ? named : last.pieces?.length ? last.pieces : targets, by: 'rule', reason: 'answer to edit question' };
  }
  if (/参考图|效果图|预览图|概念图|灵感图|出(?:几|一|两|三)?张图|给我(?:几|一|两|三)?(?:个|张|套|款)?.{0,8}(?:参考|方案|效果)/.test(text)) {
    return { intent: 'concept', pieces: ['jersey'], by: 'rule' };
  }
  if (!designedAny) {
    const question = /[?？]$|吗[?？]?$|怎么样|合适|建议|推荐|什么颜色|哪个好/.test(text);
    return { intent: question ? 'chat' : 'design', pieces: named.length ? named : pieceIds, by: 'rule', reason: 'nothing designed yet' };
  }
  return null;
}

const DecisionSchema = z.object({
  intent: z.enum(['edit', 'design', 'concept', 'chat']),
  pieces: z.array(z.string()).max(4).default([]),
  reason: z.string().max(200).optional(),
});

/**
 * Decide what one chat message wants. Rules first; otherwise one short
 * JSON-only model call. Never throws: a model failure falls back to
 * "edit the active piece" (or "design" when nothing exists yet).
 */
@Injectable()
export class IntentRouter {
  private readonly logger = new Logger(IntentRouter.name);

  constructor(private readonly modelProvider: ZhipuChatModelProvider) {}

  async route(input: RouteInput): Promise<RouteDecision> {
    const ruled = routeByRules(input);
    if (ruled) return ruled;

    const pieceIds = input.pieces.map((piece) => piece.id);
    const named = detectPieces(input.message, pieceIds);
    const active = input.activePieceId && pieceIds.includes(input.activePieceId) ? input.activePieceId : pieceIds[0];
    const fallback: RouteDecision = { intent: 'edit', pieces: named.length ? named : [active], by: 'fallback' };

    try {
      const model = this.modelProvider.createChatModel(process.env.ZHIPU_ROUTER_MODEL || undefined);
      const response = await model.invoke([
        new SystemMessage(this.systemPrompt(input, active)),
        new HumanMessage(input.message.slice(0, 1000)),
      ]);
      const raw = typeof response.content === 'string'
        ? response.content
        : (response.content as Array<{ text?: string }>).map((part) => part.text || '').join('');
      const json = raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1);
      const parsed = DecisionSchema.parse(JSON.parse(json));
      let pieces = parsed.pieces.filter((id) => pieceIds.includes(id));
      if (named.length) pieces = named; // explicit words beat the model
      if (!pieces.length) pieces = parsed.intent === 'design' ? pieceIds : [active];
      if (parsed.intent === 'concept') pieces = ['jersey'];
      return { intent: parsed.intent, pieces, by: 'model', reason: parsed.reason };
    } catch (error) {
      this.logger.warn(`[Intent] classifier failed, using fallback: ${error instanceof Error ? error.message : String(error)}`);
      return fallback;
    }
  }

  private systemPrompt(input: RouteInput, active: string): string {
    const pieces = input.pieces.map((piece) =>
      `- ${piece.id} (${piece.label}): ${piece.designed ? `已有设计；${(piece.summary || '').slice(0, 300)}` : '还没有设计'}`,
    );
    const recent = (input.history || []).slice(-4).map((item) => `${item.role === 'user' ? '顾客' : '设计师'}: ${item.content.replace(/\s+/g, ' ').slice(0, 160)}`);
    return [
      'You route one message of a customer chatting with a sportswear design assistant. Output ONLY a JSON object, no prose:',
      '{"intent": "edit" | "design" | "concept" | "chat", "pieces": ["jersey" | "pant" ...], "reason": "<short>"}',
      '',
      'intent:',
      '- edit: a targeted change to the existing design — add / remove / recolor / move / resize / swap ONE or a few elements (logo, text, stripes, sash, a color). Changing only colors (底色 / 某部分换成X色) is ALWAYS edit, also when it covers several pieces. Examples: 上衣加一个兔子logo, 删掉胸口的号码, 斜带换成银色, 再密一点, 裤子换个图标, 袖子改成白色, 上衣和裤子底色都换成红色.',
      '- design: a NEW overall look, replacing the current design — design from a description, or change the whole style/theme (风格 / 主题 / 重新设计). Examples: 设计一款像篮网那样的球服, 整件改成复古湖人紫金风格, 重新设计, 换一个完全不同的风格.',
      '- concept: the customer wants preview / reference images to choose from before building (给我几张参考图, 先出个效果图看看).',
      '- chat: a question or advice request with no change requested (这个配色合适吗, 什么颜色显瘦, 你能做什么).',
      '',
      `pieces: which garment pieces the message is about. Available: ${input.pieces.map((p) => p.id).join(', ')}. If the message names none: edit -> ["${active}"] (the piece the customer is looking at); design on a set -> all pieces.`,
      '',
      'Pieces:',
      ...pieces,
      ...(recent.length ? ['', 'Recent conversation:', ...recent] : []),
    ].join('\n');
  }
}
