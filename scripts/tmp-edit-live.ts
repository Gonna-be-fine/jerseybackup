// Temporary live check (delete after use): real Zhipu model through DesignEditService.edit().
// No DB, no points. Logo images are stubbed (LIVE_IMAGES=1 uses the real provider).
import { existsSync, readFileSync, promises as fs } from 'fs';
import * as path from 'path';
import { Logger } from '@nestjs/common';

for (const file of ['.env.development', '.env']) {
  if (!existsSync(file)) continue;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/\s+#.*$/, '').trim().replace(/^["']|["']$/g, '');
  }
}
const OUT_DIR = path.resolve('tmp-edit-live');
process.env.RESOURCE_BASE_DIR = OUT_DIR;

type Captured = { round: number; calls: string[]; errors: string[]; tools: string };
let captured: Captured = { round: 0, calls: [], errors: [], tools: '' };
const sink = (level: string) => (message: unknown) => {
  const text = String(message);
  if (text.includes('TOOL CALL normalized=')) {
    try {
      const calls = JSON.parse(text.slice(text.indexOf('normalized=') + 'normalized='.length));
      for (const call of calls) captured.calls.push(`${call.name} ${JSON.stringify(call.args).slice(0, 260)}`);
    } catch { captured.calls.push(text.slice(0, 300)); }
  } else if (/DONE Agent v2 model round=/.test(text)) {
    captured.round += 1;
  } else if (/FAIL v2 tool|FAIL Agent v2/.test(text)) {
    captured.errors.push(text.slice(text.indexOf('FAIL'), text.indexOf('FAIL') + 400));
  } else if (text.includes('outgoing tool names=')) {
    captured.tools = text.slice(text.indexOf('=') + 1);
  } else if (level === 'error') {
    captured.errors.push(text.slice(0, 400));
  }
};
Logger.overrideLogger({ log: sink('log'), warn: sink('warn'), error: sink('error'), debug: () => undefined, verbose: () => undefined });

(async () => {
  const { BoundaryService } = await import('../src/boundary/boundary.service');
  const { SvgBoundaryParser } = await import('../src/boundary/svg-boundary.parser');
  const { PlacementValidator } = await import('../src/boundary/placement-validator.service');
  const { JerseyBoundaryTools } = await import('../src/ai/tools/jersey-boundary.tools');
  const { JerseyDesignStateService } = await import('../src/agent/jersey-design-state.service');
  const { GarmentGraphicsService } = await import('../src/agent/graphics/garment-graphics.service');
  const { GarmentSetService } = await import('../src/agent/garment-set/garment-set.service');
  const { JerseyDesignStateTools } = await import('../src/agent/tools/jersey-design-state.tools');
  const { JerseyDesignTools } = await import('../src/agent/tools/jersey-design.tools');
  const { ZhipuChatModelProvider } = await import('../src/agent/providers/zhipu-chat-model.provider');
  const { JerseyDesignAgent } = await import('../src/agent/jersey-design-agent.service');
  const { DesignEditService } = await import('../src/conversation/design-edit.service');

  const boundary = new BoundaryService(new SvgBoundaryParser(), new PlacementValidator());
  const boundaryTools = new JerseyBoundaryTools(boundary);
  const state = new JerseyDesignStateService(boundaryTools);
  const graphics = new GarmentGraphicsService(boundary);
  const garmentSet = new GarmentSetService(state, graphics, boundary, boundaryTools);
  const imagePrompts: string[] = [];
  const imageGeneration: any = {
    isEnabled: () => true,
    beginDesignRequest: () => undefined,
    endDesignRequest: async () => undefined,
    generateImage: async (prompt: string) => {
      imagePrompts.push(prompt);
      // 1x1 transparent PNG
      return 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
    },
  };
  if (process.env.LIVE_IMAGES === '1') {
    throw new Error('LIVE_IMAGES not wired in this script.');
  }
  const designTools = new JerseyDesignTools({ searchResources: async () => ({ total: 0, items: [] }) } as any);
  const stateTools = new JerseyDesignStateTools(state, { isEnabled: () => false } as any, graphics);
  const provider = new ZhipuChatModelProvider();
  const agent = new JerseyDesignAgent(provider, boundaryTools, designTools, stateTools, state);
  const service = new DesignEditService(agent, state, garmentSet, imageGeneration, {} as any, {} as any);

  // ---- baseline documents (what the editor holds after a first AI design) ----
  const text = (targetPathId: string, value: string, targetRegion: string, y: number, fontSize: number) => ({
    text: value, targetPathId, targetRegion, x: 0.5, y, fill: '#FFFFFF', fontSize, isCurved: false, curveValue: 0,
  });
  const vds = {
    styleDirection: 'Brooklyn street black & white',
    designIntent: 'Monochrome city edition with a bold grey sash and clean side panels.',
    palette: [{ color: '#111111', role: 'dominant black' }, { color: '#FFFFFF', role: 'contrast white' }, { color: '#8A8D8F', role: 'accent grey' }],
    visualMotifs: [{ id: 'sash', description: 'diagonal grey sash', colors: ['#8A8D8F'], frontExpression: 'bold sash across chest', backExpression: 'mirrored thinner sash' }],
    frontBackRelationship: 'Back mirrors the front sash at the same angle, quieter.',
    typographyDirection: 'white block letters',
    notes: [],
  };
  let jersey: any = state.parseDocumentV2({
    ...(await state.createEmptyDocumentV2('basketball')),
    visualDesignSystem: vds,
    layers: {
      colorControls: { FRONT_BODY: '#111111', BACK_BODY: '#111111', COLLAR: '#FFFFFF', LEFT_SLEEVE: '#FFFFFF', RIGHT_SLEEVE: '#FFFFFF' },
      overlays: [], graphics: [], patterns: [],
      texts: [
        text('TEAM_NAME', 'BROOKLYN', 'FRONT_BODY', 0.3, 56),
        text('NUMBER_FRONT', '7', 'FRONT_BODY', 0.55, 120),
        text('PLAYER_NAME', 'CHEN', 'BACK_BODY', 0.25, 50),
        text('NUMBER_BACK', '7', 'BACK_BODY', 0.5, 160),
      ],
      decals: [{ id: 'crest', role: 'team crest', targetSlotId: 'LOGO_TEAM', designIdea: 'black and white shield crest', imagenPrompt: 'a black and white shield crest emblem', scale: 0.3, assetUrl: 'http://x/crest.png', mimeType: 'image/png', status: 'completed' }],
    },
  });
  for (const spec of [
    { id: 'sash', primitive: 'sash', regionId: 'FRONT_BODY', color: '#8A8D8F', width: 0.16, opacity: 1, counterpart: 'mirror' },
    { id: 'side', primitive: 'side-panel', regionId: 'FRONT_BODY', color: '#FFFFFF', width: 0.1, opacity: 1, counterpart: 'same' },
  ] as any[]) {
    const rendered = await graphics.render('basketball', spec);
    jersey = state.upsertGraphicV2(jersey, spec, rendered.overlays);
  }
  let pant: any = state.parseDocumentV2({
    ...(await state.createEmptyDocumentV2('basketball-pant')),
    visualDesignSystem: vds,
    layers: {
      colorControls: { LEFT_PANT: '#111111', RIGHT_PANT: '#111111' },
      overlays: [], graphics: [], patterns: [], texts: [],
      decals: [{ id: 'leg-logo', role: 'leg logo', targetRegion: 'LEFT_PANT', x: 0.3, y: 0.8, designIdea: 'small white star', imagenPrompt: 'a small white star emblem', scale: 0.3, assetUrl: 'http://x/star.png', mimeType: 'image/png', status: 'completed' }],
    },
  });
  {
    const spec: any = { id: 'leg-stripes', primitive: 'seam-stripes', regionId: 'LEFT_PANT', color: '#FFFFFF', count: 2, opacity: 1, counterpart: 'mirror' };
    pant = state.upsertGraphicV2(pant, spec, (await graphics.render('basketball-pant', spec)).overlays);
  }

  // ---- the chat, carried over turn by turn like the frontend panel ----
  const docs: Record<string, any> = { jersey, pant };
  const focus: Record<string, string[]> = { jersey: [], pant: [] };
  const history: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  const allTurns: Array<[string, string]> = [
    ['jersey', '上衣添加一个可爱的小兔子logo'],
    ['jersey', '上衣删除胸口的文字'],
    ['jersey', '__ANSWER__'],
    ['jersey', '斜带换成银色'],
    ['jersey', '再细一点'],
    ['jersey', '前面加竖纹'],
    ['pant', '裤子换个图标'],
  ];
  const turns: Array<[string, string]> = process.env.TURNS ? JSON.parse(process.env.TURNS) : allTurns;
  const report: unknown[] = [];
  let lastOptions: string[] = [];
  for (const [pieceId, raw] of turns) {
    const message = raw === '__ANSWER__' ? (lastOptions.find((o) => /队名/.test(o)) || lastOptions[0] || '删队名') : raw;
    captured = { round: 0, calls: [], errors: [], tools: '' };
    imagePrompts.length = 0;
    const startedAt = Date.now();
    let entry: Record<string, unknown>;
    try {
      const result = await service.edit({ message, productType: 'suit', pieceId, document: docs[pieceId], focusLayerIds: focus[pieceId], history: history.slice(-6) });
      if (result.status === 'done') docs[pieceId] = result.designDocumentV2;
      focus[pieceId] = result.focusLayerIds;
      lastOptions = result.question?.options || [];
      history.push({ role: 'user', content: message }, { role: 'assistant', content: result.reply });
      entry = {
        piece: pieceId, message, ms: Date.now() - startedAt, rounds: captured.round,
        status: result.status, reply: result.reply, question: result.question, changes: result.changes,
        focus: result.focusLayerIds, images: result.images, ruleScore: result.ruleReport.score,
        calls: captured.calls, errors: captured.errors,
        imagePromptBrief: imagePrompts.map((p) => p.slice(p.indexOf('Decal-specific design brief:'), p.indexOf('Decal-specific design brief:') + 160)),
      };
    } catch (error) {
      entry = { piece: pieceId, message, ms: Date.now() - startedAt, rounds: captured.round, status: 'THROWN', error: error instanceof Error ? error.message : String(error), calls: captured.calls, errors: captured.errors };
    }
    report.push(entry);
    console.log('\n=== ' + JSON.stringify(entry, null, 1).slice(0, 4000));
  }
  await fs.mkdir(OUT_DIR, { recursive: true });
  await fs.writeFile(path.join(OUT_DIR, 'report.json'), JSON.stringify({ tools: captured.tools, report, finalJersey: docs.jersey, finalPant: docs.pant }, null, 2));
  console.log('\nREPORT_WRITTEN');
  await provider.onModuleDestroy();
})().catch((error) => {
  console.error('FATAL', error);
  process.exit(1);
});
