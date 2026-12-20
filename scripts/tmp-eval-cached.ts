/**
 * Suit reference evaluation in-process, reusing cached vision analyses
 * (debug-ai-images/vision-1216/<name>/analysis.json from tmp-vision-compile.ts):
 * compiler -> design Agent (configured LLM) -> reference artwork -> shorts.
 * The vision model is not called. Real points, user 1.
 *
 *   npx ts-node --transpile-only -r tsconfig-paths/register scripts/tmp-eval-cached.ts <analysis-dir> <out-dir> <sample ...>
 */
import { NestFactory } from '@nestjs/core';
import { existsSync, promises as fs } from 'fs';
import * as path from 'path';
import { AppModule } from '../src/app.module';
import { AiService } from '../src/ai/ai.service';
import { renderDocument } from './eval-suit-reference';

async function main() {
  const [analysisDir, outDir, ...samples] = process.argv.slice(2);
  const app = await NestFactory.createApplicationContext(AppModule, { logger: process.env.VERBOSE ? ['log', 'error', 'warn'] : ['error', 'warn'] });
  const ai = app.get(AiService);
  let current: any = null;
  (ai as any).analyzeConceptImagePart = async () => JSON.parse(JSON.stringify(current));
  await fs.mkdir(outDir, { recursive: true });
  const summary: any[] = [];
  for (const [index, sample] of samples.entries()) {
    const name = path.basename(sample, path.extname(sample)).slice(0, 8);
    const dir = path.join(outDir, `${String(index).padStart(2, '0')}-${name}`);
    await fs.mkdir(dir, { recursive: true });
    const entry: any = { index, sample, dir: path.basename(dir) };
    const started = Date.now();
    try {
      const cached = path.join(analysisDir, name, 'analysis.json');
      if (!existsSync(cached)) throw new Error('no cached analysis');
      current = JSON.parse(await fs.readFile(cached, 'utf8'));
      const buf = await fs.readFile(path.join('samples', ...sample.split('/')));
      const mime = /\.png$/i.test(sample) ? 'image/png' : 'image/jpeg';
      const data: any = await ai.realizeReferenceImage(1, { imageDataUrl: `data:${mime};base64,${buf.toString('base64')}`, productType: 'suit' } as any);
      await fs.writeFile(path.join(dir, 'result.json'), JSON.stringify(data, null, 1));
      const result = data?.result || {};
      const design = result.design || {};
      entry.costPoints = data?.costPoints;
      entry.designedPieces = design.designedPieces;
      entry.pieceErrors = design.pieceErrors;
      entry.routing = Object.fromEntries(Object.entries(current?.routing || {}).filter(([, v]: any) => v?.mode).map(([k, v]: any) => [k, v.mode]));
      entry.timings = result.timings;
      for (const [pieceId, piece] of Object.entries<any>(design.pieces || {})) {
        if (!piece?.designDocumentV2) continue;
        await fs.writeFile(path.join(dir, `${pieceId}.svg`), await renderDocument(piece.designDocumentV2));
        entry[`${pieceId}Graphics`] = (piece.designDocumentV2.layers.graphics || []).map((g: any) => g.primitive);
      }
      entry.seconds = Math.round((Date.now() - started) / 1000);
      console.log(`[${index + 1}/${samples.length}] ${name} ok ${entry.seconds}s J=${(entry.jerseyGraphics || []).join(',')} P=${(entry.pantGraphics || []).join(',')}`);
    } catch (e) {
      entry.seconds = Math.round((Date.now() - started) / 1000);
      entry.error = (e as Error).message.slice(0, 400);
      console.log(`[${index + 1}/${samples.length}] ${name} FAILED ${entry.seconds}s: ${entry.error}`);
    }
    summary.push(entry);
    await fs.writeFile(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 1));
  }
  await app.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
