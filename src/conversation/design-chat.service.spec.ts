import { BoundaryService } from '../boundary/boundary.service';
import { PlacementValidator } from '../boundary/placement-validator.service';
import { SvgBoundaryParser } from '../boundary/svg-boundary.parser';
import { JerseyBoundaryTools } from '../ai/tools/jersey-boundary.tools';
import { GarmentSetService } from '../agent/garment-set/garment-set.service';
import { GraphicSpecSchema } from '../agent/graphics/garment-graphics';
import { GarmentGraphicsService } from '../agent/graphics/garment-graphics.service';
import { JerseyDesignStateService } from '../agent/jersey-design-state.service';
import type { JerseyDesignDocumentV2 } from '../agent/schemas/jersey-design-document-v2.schema';
import { DesignChatService } from './design-chat.service';
import { IntentRouter, conceptCountOf, detectPieces, routeByRules, type RouteInput } from './intent-router';
import { ProgressHub, type ProgressPayload } from './progress-hub';
import { reportProgress } from '../common/progress-context';

jest.mock('../common/generated-image-storage', () => ({
  persistGeneratedImage: jest.fn(async () => 'http://x/ref.png'),
}));

const boundary = new BoundaryService(new SvgBoundaryParser(), new PlacementValidator());
const boundaryTools = new JerseyBoundaryTools(boundary);
const state = new JerseyDesignStateService(boundaryTools);
const graphics = new GarmentGraphicsService(boundary);
const garmentSet = new GarmentSetService(state, graphics, boundary, boundaryTools);

const suitPieces = [{ id: 'jersey', label: '上衣', designed: true }, { id: 'pant', label: '球裤', designed: true }];
const input = (message: string, extra: Partial<RouteInput> = {}): RouteInput => ({
  message, pieces: suitPieces, activePieceId: 'jersey', hasImage: false, ...extra,
});

describe('intent rules', () => {
  it('detects pieces from words', () => {
    expect(detectPieces('裤子换个图标', ['jersey', 'pant'])).toEqual(['pant']);
    expect(detectPieces('胸口加个兔子', ['jersey', 'pant'])).toEqual(['jersey']);
    expect(detectPieces('整套换成红色', ['jersey', 'pant'])).toEqual(['jersey', 'pant']);
    expect(detectPieces('两个都删', ['jersey', 'pant'])).toEqual([]);
  });

  it('reads how many previews the customer wants', () => {
    expect(conceptCountOf('给我两张炫酷的参考图')).toBe(2);
    expect(conceptCountOf('出3套参考方案')).toBe(3);
    expect(conceptCountOf('给我几张参考图')).toBe(3);
    expect(conceptCountOf('给我一个炫酷的参考')).toBe(1);
    expect(conceptCountOf('先出个效果图看看')).toBe(1);
    expect(conceptCountOf('来十张参考图')).toBe(4);
  });

  it('routes only explicit control commands without a model', () => {
    expect(routeByRules(input('撤销'))?.intent).toBe('undo');
    expect(routeByRules(input('撤销刚才的修改'))?.intent).toBe('undo');
    expect(routeByRules(input('回到第2版'))).toMatchObject({ intent: 'revert', version: 2 });
    expect(routeByRules(input('恢复到第三版'))).toMatchObject({ intent: 'revert', version: 3 });
    expect(routeByRules(input('按这张图做', { hasImage: true }))?.intent).toBe('realize');
    expect(routeByRules(input('就按第2张做', { lastAssistant: { intent: 'concept', status: 'done', conceptCount: 3 } })))
      .toMatchObject({ intent: 'select_concept', conceptIndex: 1 });
    // Semantic decisions (concept / stored-reference follow-up / answers) go to the model.
    expect(routeByRules(input('给我几张炫酷的参考图'))).toBeNull();
    expect(routeByRules(input('可以将参考图上衣正面斜的文字图案识别出来吗', { hasReference: true }))).toBeNull();
    expect(routeByRules(input('删队名', { lastAssistant: { intent: 'edit', status: 'clarify', pieces: ['jersey'] } }))).toBeNull();
    expect(routeByRules(input('前面加竖纹'))).toBeNull();
  });

  it('lets the model understand concept vs stored-reference follow-ups vs chat', async () => {
    const prompts: string[] = [];
    const routerPicking = (pick: Record<string, unknown>) => new IntentRouter({
      createChatModel: () => ({
        invoke: async (messages: Array<{ content: unknown }>) => {
          prompts.push(String(messages[0].content));
          return { content: JSON.stringify(pick) };
        },
      }),
    } as never);

    const concept = await routerPicking({ intent: 'concept', pieces: [] }).route(input('给我几张炫酷的参考图'));
    expect(concept).toMatchObject({ intent: 'concept', pieces: ['jersey'], by: 'model' });

    const followUp = await routerPicking({ intent: 'realize', pieces: ['jersey'] }).route(input(
      '你能参考我的上传的参考图，把上衣衣领附近的紫色区域识别出来加进去吗',
      { hasReference: true, referencePrompt: '按这张图还原', referenceSummary: '{"front":{"baseColor":"#FFFFFF"}}' },
    ));
    expect(followUp).toMatchObject({ intent: 'realize', pieces: ['jersey'], by: 'model' });
    // The classifier sees the stored reference context and the explicit rule that mentions are not concept.
    expect(prompts.at(-1)).toContain('Reference image uploaded earlier in this conversation');
    expect(prompts.at(-1)).toContain('#FFFFFF');
    expect(prompts.at(-1)).toContain('never generate new preview images');

    const chat = await routerPicking({ intent: 'chat', pieces: [] }).route(input('参考图上正面是什么颜色？', { hasReference: true }));
    expect(chat).toMatchObject({ intent: 'chat', by: 'model' });

    const explicitConcepts = await routerPicking({ intent: 'concept', pieces: [] }).route(input('按参考图重新生成两张效果图', { hasReference: true }));
    expect(explicitConcepts).toMatchObject({ intent: 'concept', pieces: ['jersey'], by: 'model' });

    const empty = suitPieces.map((p) => ({ ...p, designed: false }));
    const design = await routerPicking({ intent: 'design', pieces: [] }).route(input('想要类似篮网的球服', { pieces: empty }));
    expect(design).toMatchObject({ intent: 'design', pieces: ['jersey', 'pant'], by: 'model' });
    const advice = await routerPicking({ intent: 'chat', pieces: [] }).route(input('黑金配色合适吗？', { pieces: empty }));
    expect(advice).toMatchObject({ intent: 'chat', by: 'model' });

    // A clarify follow-up is explained to the model so it can keep the edit intent.
    await routerPicking({ intent: 'edit', pieces: ['jersey'] }).route(input(
      '删队名',
      { lastAssistant: { intent: 'edit', status: 'clarify', pieces: ['jersey'] } },
    ));
    expect(prompts.at(-1)).toContain('clarifying question');
  });

  it('uses the model for the rest and falls back when it fails', async () => {
    const reply = (content: string) => ({ createChatModel: () => ({ invoke: async () => ({ content }) }) });
    const router = new IntentRouter(reply('好的 {"intent":"design","pieces":[],"reason":"whole style"}') as never);
    // A whole-style change on a set with no piece named covers the set (the pant follows).
    expect(await router.route(input('整件改成湖人紫金风格'))).toMatchObject({ intent: 'design', pieces: ['jersey', 'pant'], by: 'model' });
    expect(await router.route(input('上衣改成湖人紫金风格'))).toMatchObject({ intent: 'design', pieces: ['jersey'], by: 'model' });
    const broken = new IntentRouter(reply('not json') as never);
    expect(await broken.route(input('袖子改白色', { activePieceId: 'pant' }))).toMatchObject({ intent: 'edit', pieces: ['jersey'], by: 'fallback' });
    const empty = suitPieces.map((p) => ({ ...p, designed: false }));
    expect(await broken.route(input('想要类似篮网的球服', { pieces: empty }))).toMatchObject({ intent: 'design', pieces: ['jersey', 'pant'], by: 'fallback' });
    // The model may choose realize only when a stored reference image exists.
    const realizeReply = new IntentRouter(reply('{"intent":"realize","pieces":["jersey"]}') as never);
    expect(await realizeReply.route(input('把图里漏掉的图案补上', { hasReference: true }))).toMatchObject({ intent: 'realize', pieces: ['jersey'], by: 'model' });
    expect(await realizeReply.route(input('把图里漏掉的图案补上'))).toMatchObject({ intent: 'edit', pieces: ['jersey'], by: 'model' });
  });
});

/** In-memory ConversationStore with the same behaviour as the TypeORM one. */
class FakeStore {
  conversations: any[] = [];
  messages: any[] = [];
  versions: any[] = [];
  assets: any[] = [];
  private busy = new Set<string>();
  private seq = 0;
  async create(userId: number, productType: string, productKey: string, title: string) {
    const c = { id: `c${this.conversations.length + 1}`, userId, productType, productKey, title, currentVersion: 0, status: 'active', state: {} };
    this.conversations.push(c);
    return c;
  }
  async get(userId: number, id: string) {
    const c = this.conversations.find((x) => x.id === id && x.userId === userId);
    if (!c) throw new Error('not found');
    return c;
  }
  async latest(userId: number, productKey: string) {
    return [...this.conversations].reverse().find((c) => c.userId === userId && c.productKey === productKey && c.status === 'active') || null;
  }
  async archive(c: any) { c.status = 'archived'; }
  async saveConversation(c: any) { return c; }
  async listMessages(conversationId: string, limit = 200) { return this.messages.filter((m) => m.conversationId === conversationId).slice(-limit); }
  async findByClientMessageId(conversationId: string, clientMessageId: string) {
    const user = this.messages.find((m) => m.conversationId === conversationId && m.role === 'user' && m.clientMessageId === clientMessageId);
    if (!user) return null;
    return { user, reply: this.messages.find((m) => m.role === 'assistant' && m.payload?.replyTo === user.id) || null };
  }
  async addMessage(m: any) {
    const row = { status: 'done', costPoints: 0, intent: null, version: null, clientMessageId: null, payload: null, ...m, id: ++this.seq, createdAt: new Date() };
    this.messages.push(row);
    return row;
  }
  async saveMessage(m: any) { return m; }
  async getVersion(conversationId: string, version: number) { return this.versions.find((v) => v.conversationId === conversationId && v.version === version) || null; }
  async listVersions(conversationId: string) { return this.versions.filter((v) => v.conversationId === conversationId); }
  async addVersion(c: any, inp: any) {
    const v = { conversationId: c.id, version: c.currentVersion + 1, parentVersion: inp.parentVersion === undefined ? (c.currentVersion || null) : inp.parentVersion, source: inp.source, documents: JSON.parse(JSON.stringify(inp.documents)), changes: inp.changes ?? null, messageId: inp.messageId ?? null };
    this.versions.push(v);
    c.currentVersion = v.version;
    return v;
  }
  async addAsset(a: any) { this.assets.push(a); }
  async withLock<T>(id: string, action: () => Promise<T>) {
    if (this.busy.has(id)) throw Object.assign(new Error('busy'), { status: 409 });
    this.busy.add(id);
    try { return await action(); } finally { this.busy.delete(id); }
  }
}

async function jerseyDoc(color: string): Promise<JerseyDesignDocumentV2> {
  const empty = await state.createEmptyDocumentV2('basketball');
  return state.parseDocumentV2({ ...empty, layers: { ...empty.layers, colorControls: { FRONT_BODY: color } } });
}
async function pantDoc(color: string): Promise<JerseyDesignDocumentV2> {
  const empty = await state.createEmptyDocumentV2('basketball-pant');
  return state.parseDocumentV2({ ...empty, layers: { ...empty.layers, colorControls: { LEFT_PANT: color, RIGHT_PANT: color } } });
}
async function sashedJerseyDoc(color: string): Promise<JerseyDesignDocumentV2> {
  const empty = await jerseyDoc(color);
  const spec = GraphicSpecSchema.parse({
    id: 'ref-1', primitive: 'sash', regionId: 'FRONT_BODY', color: '#1B4D8E', counterpart: 'same',
  });
  const withGraphic = state.upsertGraphicV2(empty, spec, (await graphics.render('basketball', spec)).overlays);
  return state.parseDocumentV2({
    ...withGraphic,
    layers: {
      ...withGraphic.layers,
      texts: [{
        id: 'dolphlns_text', text: 'DOLPHLNS', targetPathId: 'CUSTOM', targetRegion: 'FRONT_BODY',
        x: 0.5, y: 0.16, fill: '#C5A059', fontSize: 60, isCurved: false, curveValue: 0,
      }],
    },
  });
}

function makeChat(routeAs: string | ((message: string, system: string) => string)) {
  const store = new FakeStore();
  let conceptSeq = 0;
  const model = {
    createChatModel: () => ({
      invoke: async (messages: Array<{ content: unknown }>) => {
        const system = String(messages[0]?.content ?? '');
        const human = String(messages[1]?.content ?? '');
        let intent: string;
        if (typeof routeAs === 'function') {
          intent = routeAs(human, system);
        } else if (system.includes(': 还没有设计') && system.includes('jersey (上衣): 还没有设计')) {
          // What the real classifier does when nothing is designed yet.
          intent = /[?？]|吗|你好|你能做什么/.test(human) ? 'chat' : 'design';
        } else {
          intent = routeAs;
        }
        return { content: JSON.stringify({ intent, pieces: [] }) };
      },
    }),
  };
  const designEdit = {
    runForUser: jest.fn(async (_userId: number, dto: any) => {
      reportProgress('上衣：调整图形 sash', 'agent'); // as the real Agent would, deep inside the call
      const next = state.cloneDocumentV2(dto.document);
      next.layers.colorControls = { ...next.layers.colorControls, FRONT_BODY: '#C0C0C0' };
      return {
        costPoints: 2,
        pointsBalance: 98,
        result: { status: 'done', reply: '斜带换成银色了。', designDocumentV2: next, changes: [{ op: 'update', kind: 'color', id: 'FRONT_BODY' }], focusLayerIds: ['sash'], keepOnTopRegionIds: [] },
      };
    }),
  };
  const aiService = {
    generateDesign: jest.fn(async (_userId: number, dto: any) => {
      if (dto.workflow === 'concept' && !dto.selectedConceptId) {
        // Like the real planner: exactly one concept per call.
        conceptSeq += 1;
        return { costPoints: 8, pointsBalance: 90, result: { status: 'concepts_ready', concepts: [{ id: `k${conceptSeq}`, name: conceptSeq === 1 ? '烈焰' : '极光', imageUrl: `http://x/k${conceptSeq}.png` }] } };
      }
      if (dto.selectedConceptId) {
        return { costPoints: 0, pointsBalance: 90, result: { status: 'design_ready', design: { designDocumentV2: await jerseyDoc('#FF4400'), explanation: '按烈焰方案还原。' } } };
      }
      return { costPoints: 8, pointsBalance: 92, result: { explanation: '黑白篮网风格。', designedPieces: ['jersey', 'pant'], pieces: { jersey: { designDocumentV2: await jerseyDoc('#111111') }, pant: { designDocumentV2: await pantDoc('#111111') } } } };
    }),
    realizeReferenceImage: jest.fn(),
  };
  const hub = new ProgressHub();
  const chat = new DesignChatService(store as never, new IntentRouter(model as never), designEdit as never, aiService as never, garmentSet, state, model as never, hub);
  const send = (message: string, extra: Record<string, unknown> = {}) => chat.chat(1, { productType: 'suit', productKey: 'p1', message, ...extra } as never);
  return { store, chat, send, designEdit, aiService, hub };
}

describe('DesignChatService', () => {
  it('streams the phases and the final result of a message with a clientMessageId', async () => {
    const { send, hub } = makeChat('edit');
    const first = await send('设计一款黑白球服');
    const frames: ProgressPayload[] = [];
    hub.subscribe(ProgressHub.keyOf(1, 'm-42'), (payload) => frames.push(payload)); // subscribed before posting
    const result = await send('斜带换成银色', { conversationId: first.conversationId, clientMessageId: 'm-42' });
    const texts = frames.filter((f) => f.type === 'progress').map((f) => (f as { text: string }).text);
    expect(texts[0]).toBe('正在理解你的需求…');
    expect(texts).toContain('明白了：局部修改上衣（约 10 秒）');
    expect(texts).toContain('上衣：调整图形 sash');
    expect(texts.at(-1)).toBe('正在保存新版本…');
    expect(frames.at(-1)).toEqual({ type: 'done', result });
    expect(result.userMessage!.clientMessageId).toBe('m-42');
    hub.onModuleDestroy();
  });

  it('a replayed reply tells the client to render every piece', async () => {
    const { send, hub } = makeChat('edit');
    const first = await send('设计一款黑白球服', { clientMessageId: 'm-1' });
    const replay = await send('设计一款黑白球服', { conversationId: first.conversationId, clientMessageId: 'm-1' });
    expect(replay).toMatchObject({ replayed: true, changedPieces: ['jersey', 'pant'] });
    hub.onModuleDestroy();
  });

  it('streams an error and still rethrows it', async () => {
    const { send, designEdit, hub } = makeChat('edit');
    const first = await send('设计一款黑白球服');
    designEdit.runForUser.mockRejectedValueOnce(new Error('AI 服务暂时不可用'));
    const frames: ProgressPayload[] = [];
    hub.subscribe(ProgressHub.keyOf(1, 'm-9'), (payload) => frames.push(payload));
    await expect(send('前面加竖纹', { conversationId: first.conversationId, clientMessageId: 'm-9' })).rejects.toThrow('AI 服务暂时不可用');
    expect(frames.at(-1)).toMatchObject({ type: 'error', message: 'AI 服务暂时不可用' });
    hub.onModuleDestroy();
  });

  it('design -> edit -> undo -> revert keeps a version chain and the message log', async () => {
    const { store, send, chat, designEdit } = makeChat('edit');
    const first = await send('想要类似 NBA 篮网的球服');
    expect(first.assistantMessage).toMatchObject({ intent: 'design', status: 'done', version: 1 });
    expect(first.changedPieces).toEqual(['jersey', 'pant']);
    expect(Object.keys(first.documents!)).toEqual(['jersey', 'pant']);

    const id = first.conversationId;
    const second = await send('斜带换成银色', { conversationId: id, baseVersion: 1 });
    expect(designEdit.runForUser).toHaveBeenCalledTimes(1);
    expect(designEdit.runForUser.mock.calls[0][1]).toMatchObject({ pieceId: 'jersey', productType: 'basketball-suit', conversationId: id });
    expect(second).toMatchObject({ version: 2, changedPieces: ['jersey'], costPoints: 2 });
    expect((second.documents as any).pant.layers.colorControls.LEFT_PANT).toBe('#111111'); // other piece kept
    expect(store.conversations[0].state.focusByPiece.jersey).toEqual(['sash']);

    const undo = await send('撤销', { conversationId: id, baseVersion: 2 });
    expect(undo).toMatchObject({ version: 3, costPoints: 0 });
    expect((undo.documents as any).jersey.layers.colorControls.FRONT_BODY).toBe('#111111');
    expect(store.versions[2]).toMatchObject({ source: 'revert', parentVersion: 2 });

    const back = await chat.revert(1, id, 2);
    expect((back.documents as any).jersey.layers.colorControls.FRONT_BODY).toBe('#C0C0C0');
    expect(back.version).toBe(4);

    const restored = await chat.latest(1, 'p1');
    expect(restored!.conversation.currentVersion).toBe(4);
    expect(restored!.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'assistant']);
  });

  it('rejects a stale baseVersion and replays a duplicate clientMessageId', async () => {
    const { send, aiService } = makeChat('edit');
    const first = await send('设计一款黑白球服', { clientMessageId: 'm-1' });
    await expect(send('前面加竖纹', { conversationId: first.conversationId, baseVersion: 0 })).rejects.toThrow(/第 1 版/);
    const again = await send('设计一款黑白球服', { conversationId: first.conversationId, clientMessageId: 'm-1' });
    expect(again).toMatchObject({ replayed: true, costPoints: 0 });
    expect(aiService.generateDesign).toHaveBeenCalledTimes(1);
  });

  it('stores editor documents the server has not seen as a client version first', async () => {
    const { send, store, designEdit } = makeChat('edit');
    const conversation = await send('你好呀，你能做什么？');
    expect(conversation.assistantMessage.intent).toBe('chat');
    const edited = await send('斜带换成银色', {
      conversationId: conversation.conversationId,
      clientDocuments: { jersey: await jerseyDoc('#123456'), pant: { broken: true } },
    });
    expect(store.versions[0]).toMatchObject({ version: 1, source: 'client' });
    expect(Object.keys(store.versions[0].documents)).toEqual(['jersey']); // invalid pant document ignored
    expect(designEdit.runForUser.mock.calls[0][1].document.layers.colorControls.FRONT_BODY).toBe('#123456');
    expect(edited.version).toBe(2);
  });

  it('does not save a client round-trip that dropped the shape overlays of retained graphics', async () => {
    const { send, store, designEdit } = makeChat('edit');
    const first = await send('设计一款黑白球服');
    const base = await sashedJerseyDoc('#123456');
    const shapeIds = base.layers.overlays.filter((overlay) => overlay.groupId === 'ref-1').map((overlay) => overlay.id);
    expect(shapeIds.length).toBeGreaterThan(0);
    // The server already holds the full design (graphic + its child overlays).
    store.versions[0].documents.jersey = base;

    // The client only moved the text and its document lost the shape overlays.
    const lossy = state.parseDocumentV2({
      ...base,
      layers: {
        ...base.layers,
        overlays: base.layers.overlays.filter((overlay) => overlay.groupId !== 'ref-1'),
        texts: base.layers.texts.map((text) => ({ ...text, y: 0.33 })),
      },
    });
    const edited = await send('上衣左右胸前放两个小logo', {
      conversationId: first.conversationId,
      clientDocuments: { jersey: lossy },
    });
    const clientVersion = store.versions.find((version) => version.source === 'client')!;
    expect(clientVersion.changes).toEqual({ jersey: [{ op: 'update', kind: 'text', id: 'dolphlns_text' }] });
    const stored = clientVersion.documents.jersey as JerseyDesignDocumentV2;
    expect(stored.layers.overlays.filter((overlay) => overlay.groupId === 'ref-1').map((overlay) => overlay.id).sort()).toEqual([...shapeIds].sort());
    expect(stored.layers.texts[0].y).toBe(0.33);
    expect(designEdit.runForUser.mock.calls.at(-1)![1].document.layers.overlays).toHaveLength(base.layers.overlays.length);
    expect(edited.version).toBe(3);
  });

  it('still accepts a client document that deletes a whole graphic and its child overlays', async () => {
    const { send, store } = makeChat('edit');
    const first = await send('设计一款黑白球服');
    const base = await sashedJerseyDoc('#123456');
    store.versions[0].documents.jersey = base;

    const deleted = state.parseDocumentV2({
      ...base,
      layers: {
        ...base.layers,
        graphics: base.layers.graphics.filter((graphic) => graphic.id !== 'ref-1'),
        overlays: base.layers.overlays.filter((overlay) => overlay.groupId !== 'ref-1'),
      },
    });
    await send('删掉斜向图案', { conversationId: first.conversationId, clientDocuments: { jersey: deleted } });
    const clientVersion = store.versions.find((version) => version.source === 'client')!;
    const stored = clientVersion.documents.jersey as JerseyDesignDocumentV2;
    expect(stored.layers.graphics.some((graphic) => graphic.id === 'ref-1')).toBe(false);
    expect(stored.layers.overlays.some((overlay) => overlay.groupId === 'ref-1')).toBe(false);
    expect(clientVersion.changes.jersey).toContainEqual({ op: 'remove', kind: 'graphic', id: 'ref-1' });
  });

  it('concept -> pick the second preview -> jersey document, pant untouched', async () => {
    const { send, aiService } = makeChat((message, system) => {
      if (system.includes('jersey (上衣): 还没有设计')) return 'design';
      return message.includes('参考图') ? 'concept' : 'edit';
    });
    const first = await send('设计一款黑白球服');
    const offer = await send('给我两张炫酷的参考图', { conversationId: first.conversationId });
    expect(offer.assistantMessage.payload).toMatchObject({ concepts: [{ id: 'k1' }, { id: 'k2' }] });
    expect(offer.costPoints).toBe(16);
    const conceptCalls = aiService.generateDesign.mock.calls.filter((call) => call[1].workflow === 'concept');
    expect(conceptCalls).toHaveLength(2);
    expect(conceptCalls[1][1].prompt).toContain('「烈焰」明显不同');
    expect(offer.documents).toBeNull();
    const pick = await send('就按第2张做', { conversationId: first.conversationId });
    const selectCall = aiService.generateDesign.mock.calls.find((call) => call[1].selectedConceptId)!;
    // The chosen preview's own session, and the original prompt (no "differ from" note).
    expect(selectCall[1]).toMatchObject({ selectedConceptId: 'k2', productType: 'basketball', conversationId: conceptCalls[1][1].conversationId, prompt: '给我两张炫酷的参考图' });
    expect(pick.changedPieces).toEqual(['jersey']);
    expect((pick.documents as any).pant.layers.colorControls.LEFT_PANT).toBe('#111111');
    expect(pick.assistantMessage.content).toContain('裤子还是原来的样子');
  });

  it('records a failed handler as a failed message and rethrows', async () => {
    const { send, designEdit, store } = makeChat('edit');
    const first = await send('设计一款黑白球服');
    designEdit.runForUser.mockRejectedValueOnce(new Error('AI 服务暂时不可用'));
    await expect(send('前面加竖纹', { conversationId: first.conversationId })).rejects.toThrow('AI 服务暂时不可用');
    expect(store.messages.at(-1)).toMatchObject({ role: 'assistant', status: 'failed' });
    expect(store.conversations[0].currentVersion).toBe(1);
  });

  it('re-realizes from the stored reference image on a follow-up instead of generating concepts', async () => {
    const { send, aiService, store } = makeChat('realize');
    const analysis = { front: { baseColor: '#FFFFFF' } };
    aiService.realizeReferenceImage
      .mockImplementationOnce(async (_userId: number, _dto: any, onAnalysisReady: any) => {
        await onAnalysisReady({ visualAnalysis: analysis, compiled: { graphics: [] }, shortsCompiled: { present: false }, referenceImageUrl: 'http://x/ref.png' });
        return {
          costPoints: 5,
          pointsBalance: 95,
          result: {
            message: '完成',
            design: {
              explanation: '按参考图还原。',
              pieces: {
                jersey: { designDocumentV2: await jerseyDoc('#FFFFFF') },
                pant: { designDocumentV2: await pantDoc('#FFFFFF') },
              },
            },
          },
        };
      })
      .mockImplementationOnce(async (_userId: number, dto: any, onAnalysisReady: any) => {
        expect(dto.imageDataUrl).toBeUndefined();
        expect(dto.referenceImageUrl).toBe('http://x/ref.png');
        expect(dto.pieces).toEqual(['jersey']);
        expect(dto.prompt).toContain('用户补充要求：可以将参考图上衣正面斜的文字图案识别出来吗');
        expect(dto.visualAnalysis).toBeUndefined(); // fresh vision pass focused on the follow-up
        expect(dto.analysisFocus).toBe('可以将参考图上衣正面斜的文字图案识别出来吗');
        expect(dto.currentDocuments?.pant).toBeDefined(); // the pant is kept, not rebuilt
        await onAnalysisReady({ visualAnalysis: { front: { baseColor: '#000000' } }, compiled: { graphics: [] }, shortsCompiled: { present: false }, referenceImageUrl: 'http://x/ref.png' });
        return {
          costPoints: 5,
          pointsBalance: 90,
          result: {
            message: '完成',
            design: { explanation: '重新识别了上衣正面图案。', pieces: { jersey: { designDocumentV2: await jerseyDoc('#000000') } } },
          },
        };
      });

    const first = await send('按这张参考图还原', { imageDataUrl: 'data:image/png;base64,AAAA' });
    expect(first.changedPieces).toEqual(['jersey', 'pant']);
    expect(store.conversations[0].state.referenceTask).toMatchObject({ status: 'completed', attempts: 1 });

    const followUp = await send('可以将参考图上衣正面斜的文字图案识别出来吗', { conversationId: first.conversationId, pieceId: 'jersey' });
    expect(followUp.assistantMessage.intent).toBe('realize');
    expect(followUp.changedPieces).toEqual(['jersey']);
    expect((followUp.documents as any).jersey.layers.colorControls.FRONT_BODY).toBe('#000000');
    expect((followUp.documents as any).pant.layers.colorControls.LEFT_PANT).toBe('#FFFFFF');
    expect(store.conversations[0].state.referenceTask).toMatchObject({ status: 'completed', attempts: 2 });
    expect(store.conversations[0].state.referenceTask.prompt).toContain('用户补充要求：可以将参考图上衣正面斜的文字图案识别出来吗');
    // No concept images were generated.
    expect(aiService.generateDesign).not.toHaveBeenCalled();
  });

  it('continues a failed reference task with the same image and cached visual analysis', async () => {
    const { send, aiService, store } = makeChat('edit');
    const checkpoint = {
      visualAnalysis: { front: { baseColor: '#FFFFFF' } },
      compiled: { graphics: [] },
      shortsCompiled: { present: false },
      referenceImageUrl: 'http://x/ref.png',
    };
    aiService.realizeReferenceImage
      .mockImplementationOnce(async (_userId: number, dto: any, onAnalysisReady: any) => {
        await onAnalysisReady(checkpoint);
        throw new Error('设计 Agent 第一次执行失败');
      })
      .mockImplementationOnce(async (_userId: number, dto: any, onAnalysisReady: any) => {
        expect(dto.imageDataUrl).toBeUndefined();
        expect(dto.referenceImageUrl).toBe('http://x/ref.png');
        expect(dto.visualAnalysis).toEqual(checkpoint.visualAnalysis);
        expect(dto.compiledAnalysis).toEqual(checkpoint.compiled);
        await onAnalysisReady(checkpoint);
        return {
          costPoints: 5,
          pointsBalance: 95,
          result: {
            message: '完成',
            design: {
              explanation: '按原参考图继续完成。',
              pieces: {
                jersey: { designDocumentV2: await jerseyDoc('#FFFFFF') },
                pant: { designDocumentV2: await pantDoc('#FFFFFF') },
              },
            },
          },
        };
      });

    const first = await send('请按这张参考图还原', { imageDataUrl: 'data:image/png;base64,AAAA' }).catch((error) => error);
    expect(first).toBeInstanceOf(Error);
    const taskAfterFailure = store.conversations[0].state.referenceTask;
    expect(taskAfterFailure).toMatchObject({
      referenceImageUrl: 'http://x/ref.png',
      status: 'failed',
      visualAnalysis: checkpoint.visualAnalysis,
    });

    const resumed = await send('继续', { conversationId: store.conversations[0].id });
    expect(resumed.assistantMessage.status).toBe('done');
    expect(resumed.changedPieces).toEqual(['jersey', 'pant']);
    expect(store.conversations[0].state.referenceTask).toMatchObject({ status: 'completed', attempts: 2 });
    expect(aiService.realizeReferenceImage).toHaveBeenCalledTimes(2);
  });
});
