/**
 * Check the configured text model: plain reply, JSON mode and tool calling.
 *   npx ts-node --transpile-only scripts/tmp-llm-ping.ts
 * Reads .env.development / .env like the app (dotenv, first wins).
 */
import * as dotenv from 'dotenv';
dotenv.config({ path: '.env.development' });
dotenv.config({ path: '.env' });
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { resolveChatModelBackend, ZhipuChatModelProvider } from '../src/agent/providers/zhipu-chat-model.provider';

async function main() {
  const backend = resolveChatModelBackend();
  console.log(`provider=${backend.provider} baseURL=${backend.baseURL} model=${backend.model} key=${backend.apiKey ? 'set' : 'MISSING'}`);
  const provider = new ZhipuChatModelProvider();
  try {
    let t = Date.now();
    const hello = await provider.createChatModel().invoke([{ role: 'user', content: '用一句话回答：篮球球衣常见的条纹有哪些？' }]);
    console.log(`[plain ${Date.now() - t}ms]`, String(hello.content).slice(0, 200));

    t = Date.now();
    const json = await provider.createChatModel(undefined, { response_format: { type: 'json_object' } })
      .invoke([{ role: 'user', content: 'Return JSON {"color": hex of navy blue, "ok": true}. JSON only.' }]);
    console.log(`[json ${Date.now() - t}ms]`, String(json.content).slice(0, 200));

    t = Date.now();
    const setColor = tool(async ({ region, color }) => `ok ${region} ${color}`, {
      name: 'set_region_color',
      description: 'Set the base color of a garment region.',
      schema: z.object({ region: z.enum(['FRONT_BODY', 'BACK_BODY']), color: z.string().describe('hex color') }),
    });
    const withTools = provider.createChatModel().bindTools([setColor]);
    const call = await withTools.invoke([{ role: 'user', content: '把前片改成红色 #C8102E。必须调用工具。' }]);
    console.log(`[tools ${Date.now() - t}ms]`, JSON.stringify(call.tool_calls));
  } finally {
    await provider.onModuleDestroy();
  }
}

main().catch((e) => { console.error('FAILED', e?.status || '', e?.message || e); process.exit(1); });
