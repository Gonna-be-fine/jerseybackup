import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import * as path from 'path';

export type GeneratedImageFolder = 'concepts' | 'panel-images' | 'panel-overlays' | 'decals' | 'references';

/**
 * Persist a generated data-URL image under RESOURCE_BASE_DIR/ai-generated
 * and return its public URL. Same layout as AiService.persistConceptImage.
 */
export async function persistGeneratedImage(dataUrl: string, folder: GeneratedImageFolder): Promise<string> {
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!match) throw new Error('Image provider returned an unsupported image format.');
  const mimeType = match[1];
  const extension = mimeType === 'image/jpeg' ? 'jpg' : mimeType === 'image/webp' ? 'webp' : 'png';

  const rootDir = path.resolve(process.env.RESOURCE_BASE_DIR || 'E:\\兼职\\svgs-download\\py');
  const outputDir = path.resolve(rootDir, 'ai-generated', folder);
  if (!outputDir.startsWith(rootDir + path.sep)) throw new Error('Invalid generated image output directory.');

  await fs.mkdir(outputDir, { recursive: true });
  const fileName = `${randomUUID()}.${extension}`;
  await fs.writeFile(path.join(outputDir, fileName), Buffer.from(match[2], 'base64'));

  const publicBaseUrl = (process.env.RESOURCE_BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
  return `${publicBaseUrl}/resources/ai-generated/${folder}/${fileName}`;
}
