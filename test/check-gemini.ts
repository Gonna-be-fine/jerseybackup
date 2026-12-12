/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * Network check for Gemini on this machine (same env files as the app).
 *
 *   npx ts-node --transpile-only test/check-gemini.ts
 *
 * Prints which env file/proxy is used, whether the proxy port accepts
 * connections, and whether Gemini answers through it. The API key is masked.
 */
import * as net from 'net';
import { existsSync } from 'fs';

const envFiles = [`.env.${process.env.NODE_ENV || 'development'}`, '.env'];
for (const file of envFiles) {
  console.log(`[check] env file ${file}: ${existsSync(file) ? 'found' : 'MISSING'}`);
  // Same precedence as ConfigModule: earlier files win, real env vars win over both.
  require('dotenv').config({ path: file });
}

const { fetch: undiciFetch } = require('undici');
const { getOutboundDispatcher, getOutboundProxyUrl } = require('../src/common/network');

async function checkPort(proxyUrl: string) {
  const { hostname, port } = new URL(proxyUrl);
  return new Promise<string>((resolve) => {
    const socket = net.connect({ host: hostname, port: Number(port) || 80, timeout: 3000 });
    socket.once('connect', () => { socket.destroy(); resolve('open'); });
    socket.once('timeout', () => { socket.destroy(); resolve('timeout'); });
    socket.once('error', (e: NodeJS.ErrnoException) => resolve(`error ${e.code}`));
  });
}

async function main() {
  console.log(`[check] node ${process.version}`);
  console.log(`[check] VISION_PROVIDER=${process.env.VISION_PROVIDER || '(unset -> gemini)'} GEMINI_VISION_MODEL=${process.env.GEMINI_VISION_MODEL || '(default)'}`);
  const key = process.env.GEMINI_API_KEY?.trim();
  console.log(`[check] GEMINI_API_KEY ${key ? `set (${key.slice(0, 4)}…${key.slice(-2)})` : 'MISSING'}`);
  const proxyUrl = getOutboundProxyUrl();
  console.log(`[check] proxy ${proxyUrl || 'NONE (will connect directly)'}`);
  if (proxyUrl) console.log(`[check] proxy port ${await checkPort(proxyUrl)}`);
  if (!key) return;

  const base = process.env.GEMINI_API_BASE || 'https://generativelanguage.googleapis.com/v1beta';
  const startedAt = Date.now();
  try {
    const res = await undiciFetch(`${base}/models?key=${key}`, {
      dispatcher: getOutboundDispatcher(),
      signal: AbortSignal.timeout(30_000),
    });
    const body: any = await res.json().catch(() => ({}));
    console.log(`[check] Gemini HTTP ${res.status} in ${Date.now() - startedAt}ms ${res.ok ? '' : body?.error?.message || ''}`);
    if (res.ok) {
      const names: string[] = (body?.models || []).map((m: any) => String(m.name).replace(/^models\//, ''));
      const visionModel = process.env.GEMINI_VISION_MODEL || 'gemini-3.6-flash';
      console.log(`[check] vision model ${visionModel}: ${names.includes(visionModel) ? 'available' : 'NOT in model list'}`);
    }
  } catch (error: any) {
    console.log(`[check] Gemini FAILED in ${Date.now() - startedAt}ms: ${error?.cause?.code || ''} ${error?.cause?.message || error?.message}`);
  } finally {
    await getOutboundDispatcher().close();
  }
}

main();
