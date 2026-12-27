import { normalizeHexColor } from './reference-compiler';

/**
 * Reference lettering -> add_text arguments.
 *
 * The vision model reads the team name, player name and numbers printed on
 * each view of the reference photo (`lettering`, see analyzeConceptImagePart).
 * These helpers turn them into the text calls the realization Agents make:
 * jersey text goes to the template text paths, shorts text to a leg region.
 * Brand / league logos and sponsor marks are never part of it.
 */

type AnyRecord = Record<string, any>;

export type LetteringRole = 'team-name' | 'player-name' | 'number' | 'other';
export type LetteringStyle = 'block' | 'script' | 'serif';

export interface ReferenceLettering {
  text: string;
  role: LetteringRole;
  fill: string;
  stroke?: string;
  style?: LetteringStyle;
  /** Tilt from horizontal in degrees, positive rises to the right. */
  angle?: number;
  /** Letters follow an arc / curve instead of a straight baseline. */
  curved?: boolean;
  /** Text is split across stacked lines. */
  stacked?: boolean;
  /** Custom / distorted / artistic lettering a fixed font cannot reproduce. */
  stylized?: boolean;
  /** [x0, y0, x1, y1], 0-1 of the whole image. */
  box?: [number, number, number, number];
}

export interface JerseyTextCall {
  targetPathId: 'TEAM_NAME' | 'NUMBER_FRONT' | 'PLAYER_NAME' | 'NUMBER_BACK';
  targetRegion: 'FRONT_BODY' | 'BACK_BODY';
  text: string;
  fill: string;
  stroke?: string;
  strokeWidth?: number;
  style?: LetteringStyle;
}

/**
 * Stylized / tilted reference lettering that the backend reproduces from the
 * reference photo as an image overlay instead of a fixed add_text font.
 */
export interface JerseyLetteringImagePlan {
  id: string;
  /** Reference view whose photo crop is used. */
  side: 'front' | 'back';
  /** Panels that receive the same generated lettering image. */
  regionIds: Array<'FRONT_BODY' | 'BACK_BODY'>;
  /** Text layers replaced by the image overlay (front-only number also covers back). */
  targetPathIds: Array<JerseyTextCall['targetPathId']>;
  text: string;
  fill: string;
  stroke?: string;
  style?: LetteringStyle;
  role: LetteringRole;
  /** Tight whole-image box around the lettering, 0-1. */
  box: [number, number, number, number];
  angle: number;
  curved: boolean;
  stacked: boolean;
  stylized: boolean;
}

export interface JerseyLetteringPlan {
  /** Every jersey lettering call in template order (used as add_text fallback). */
  calls: JerseyTextCall[];
  /** Calls that still need add_text (excludes image-covered lettering). */
  textCalls: JerseyTextCall[];
  /** Stylized lettering to reproduce as image overlays. */
  imageCalls: JerseyLetteringImagePlan[];
}

export interface LegTextCall {
  targetRegion: string;
  text: string;
  fill: string;
  stroke?: string;
  strokeWidth?: number;
  style?: LetteringStyle;
  /** Vertical centre inside the leg region (0 = waist, 1 = hem). */
  y: number;
}

const ROLES: LetteringRole[] = ['team-name', 'player-name', 'number', 'other'];
const STYLES: LetteringStyle[] = ['block', 'script', 'serif'];
const OUTLINE_WIDTH = 3;
/** Tilt above which block lettering no longer matches a plain horizontal text layer. */
export const LETTERING_IMAGE_MIN_ANGLE = 8;

function cleanText(value: unknown): string {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return String(value)
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40);
}

function readBox(value: unknown): [number, number, number, number] | undefined {
  if (!Array.isArray(value) || value.length !== 4) return undefined;
  const box = value.map(Number);
  if (!box.every((v) => Number.isFinite(v) && v >= 0 && v <= 1)) return undefined;
  if (box[2] <= box[0] || box[3] <= box[1]) return undefined;
  return box as [number, number, number, number];
}

/** Normalize a reported tilt into -90..90 (0 = horizontal, positive rises to the right). */
function readAngle(value: unknown): number | undefined {
  const n = typeof value === 'string' && value.trim() ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) return undefined;
  const wrapped = ((((n + 90) % 180) + 180) % 180) - 90;
  return Math.round(wrapped * 10) / 10;
}

function readFlag(value: unknown): boolean {
  return value === true || value === 1 || value === 'true';
}

/** Lettering the vision model read on one view (or the shorts); invalid entries are dropped. */
export function readLettering(view: unknown): ReferenceLettering[] {
  const list = view && typeof view === 'object' ? (view as Record<string, unknown>).lettering : undefined;
  if (!Array.isArray(list)) return [];
  const out: ReferenceLettering[] = [];
  for (const item of list.slice(0, 12) as unknown[]) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as Record<string, unknown>;
    const text = cleanText(raw.text);
    const fill = normalizeHexColor(raw.color ?? raw.fill);
    if (!text || !fill) continue;
    let role: LetteringRole = ROLES.find((r) => r === raw.role) ?? 'other';
    // A "number" must be 1-3 digits; anything else is read as words.
    if (role === 'number' && !/^\d{1,3}$/.test(text)) role = 'other';
    if (role !== 'number' && /^\d{1,3}$/.test(text)) role = 'number';
    const stroke = normalizeHexColor(raw.outlineColor ?? raw.stroke);
    const angle = readAngle(raw.angle);
    const curved = readFlag(raw.curved);
    const stacked = readFlag(raw.stacked ?? raw.multiline);
    const stylized = readFlag(raw.stylized ?? raw.stylizedLettering ?? raw.image);
    out.push({
      text,
      role,
      fill,
      stroke: stroke && stroke !== fill ? stroke : undefined,
      style: STYLES.find((s) => s === raw.style),
      ...(angle !== undefined && Math.abs(angle) >= 0.1 ? { angle } : {}),
      ...(curved ? { curved: true } : {}),
      ...(stacked ? { stacked: true } : {}),
      ...(stylized ? { stylized: true } : {}),
      box: readBox(raw.box),
    });
  }
  return out;
}

/**
 * Whether this lettering should be reproduced from the reference photo as an
 * image layer. Fixed add_text fonts cannot tilt, curve or match a custom
 * wordmark; without a crop box we have to fall back to add_text.
 */
export function needsLetteringImage(l: ReferenceLettering): boolean {
  if (!l.box) return false;
  if (l.stylized || l.curved || l.stacked) return true;
  return typeof l.angle === 'number' && Math.abs(l.angle) >= LETTERING_IMAGE_MIN_ANGLE;
}

const isWords = (l: ReferenceLettering) => l.role !== 'number' && /[A-Za-z\u00c0-\u024f\u4e00-\u9fff]/.test(l.text);

function toCall(
  lettering: ReferenceLettering,
  targetPathId: JerseyTextCall['targetPathId'],
  targetRegion: JerseyTextCall['targetRegion'],
): JerseyTextCall {
  return {
    targetPathId,
    targetRegion,
    text: lettering.text,
    fill: lettering.fill,
    ...(lettering.stroke ? { stroke: lettering.stroke, strokeWidth: OUTLINE_WIDTH } : {}),
    ...(lettering.style ? { style: lettering.style } : {}),
  };
}

interface LetteringPick {
  call: JerseyTextCall;
  source: ReferenceLettering;
  side: 'front' | 'back';
  /** Copy of the front number onto the hidden back panel. */
  copiedNumber?: boolean;
}

function jerseyLetteringPicks(analysis: unknown): LetteringPick[] {
  const a = (analysis && typeof analysis === 'object' ? analysis : {}) as AnyRecord;
  const front = readLettering(a.front);
  const back = a.backVisible === false ? [] : readLettering(a.back);
  const picks: LetteringPick[] = [];

  const teamName = front.find((l) => l.role === 'team-name') || front.find(isWords);
  if (teamName) picks.push({ call: toCall(teamName, 'TEAM_NAME', 'FRONT_BODY'), source: teamName, side: 'front' });
  const frontNumber = front.find((l) => l.role === 'number');
  if (frontNumber) picks.push({ call: toCall(frontNumber, 'NUMBER_FRONT', 'FRONT_BODY'), source: frontNumber, side: 'front' });

  // The words above the back number are the player name, whatever the model called them.
  const playerName = back.find((l) => l.role === 'player-name') || back.find(isWords);
  if (playerName) picks.push({ call: toCall(playerName, 'PLAYER_NAME', 'BACK_BODY'), source: playerName, side: 'back' });
  const backNumber = back.find((l) => l.role === 'number');
  if (backNumber) picks.push({ call: toCall(backNumber, 'NUMBER_BACK', 'BACK_BODY'), source: backNumber, side: 'back' });
  else if (a.backVisible === false && frontNumber) {
    picks.push({ call: toCall(frontNumber, 'NUMBER_BACK', 'BACK_BODY'), source: frontNumber, side: 'front', copiedNumber: true });
  }
  return picks;
}

/**
 * Split reference jersey lettering into plain add_text calls and stylized
 * lettering that must be reproduced from the photo as an image overlay.
 */
export function planJerseyLettering(analysis: unknown): JerseyLetteringPlan {
  const picks = jerseyLetteringPicks(analysis);
  const calls = picks.map((p) => p.call);
  const imageCalls: JerseyLetteringImagePlan[] = [];
  const covered = new Set<string>();

  for (const pick of picks) {
    if (!needsLetteringImage(pick.source)) continue;
    if (pick.copiedNumber) {
      const existing = imageCalls.find((plan) => plan.side === 'front' && plan.targetPathIds.includes('NUMBER_FRONT'));
      if (existing) {
        if (!existing.regionIds.includes(pick.call.targetRegion)) existing.regionIds.push(pick.call.targetRegion);
        if (!existing.targetPathIds.includes(pick.call.targetPathId)) existing.targetPathIds.push(pick.call.targetPathId);
        covered.add(pick.call.targetPathId);
        continue;
      }
    }
    imageCalls.push({
      id: `ref-letter-${pick.side}-${pick.call.targetPathId.toLowerCase().replace(/_/g, '-')}`,
      side: pick.side,
      regionIds: [pick.call.targetRegion],
      targetPathIds: [pick.call.targetPathId],
      text: pick.call.text,
      fill: pick.call.fill,
      ...(pick.call.stroke ? { stroke: pick.call.stroke } : {}),
      ...(pick.call.style ? { style: pick.call.style } : {}),
      role: pick.source.role,
      box: pick.source.box!,
      angle: pick.source.angle ?? 0,
      curved: Boolean(pick.source.curved),
      stacked: Boolean(pick.source.stacked),
      stylized: Boolean(pick.source.stylized),
    });
    covered.add(pick.call.targetPathId);
  }

  return {
    calls,
    textCalls: calls.filter((call) => !covered.has(call.targetPathId)),
    imageCalls,
  };
}

/** Jersey lettering -> one add_text call per template text path (at most four). */
export function compileJerseyLettering(analysis: unknown): JerseyTextCall[] {
  return planJerseyLettering(analysis).calls;
}

/**
 * Shorts lettering -> add_text on a leg. Most references are flat layouts
 * drawn like the template (left piece on the left), so the leg follows the
 * image position. A box outside the shorts is a misread: default placement.
 * Only numbers and team words are kept (at most two), never logos.
 */
export function compileShortsLettering(
  shorts: unknown,
  legRegionIds: [string, string] = ['LEFT_PANT', 'RIGHT_PANT'],
): LegTextCall[] {
  const s = (shorts && typeof shorts === 'object' ? shorts : {}) as AnyRecord;
  if (s.present !== true) return [];
  const box = readBox(s.box);
  const [leftLeg, rightLeg] = legRegionIds;
  const calls: LegTextCall[] = [];
  for (const l of readLettering(s)) {
    if (calls.length >= 2) break;
    if (l.role !== 'number' && l.role !== 'team-name') continue;
    let leg = leftLeg;
    let y = 0.75;
    if (box && l.box) {
      const cx = ((l.box[0] + l.box[2]) / 2 - box[0]) / (box[2] - box[0]);
      const cy = ((l.box[1] + l.box[3]) / 2 - box[1]) / (box[3] - box[1]);
      if (cx >= 0 && cx <= 1 && cy >= 0 && cy <= 1) {
        leg = cx < 0.5 ? leftLeg : rightLeg;
        y = Math.round(Math.min(0.9, Math.max(0.15, cy)) * 100) / 100;
      }
    }
    calls.push({
      targetRegion: leg,
      text: l.text,
      fill: l.fill,
      ...(l.stroke ? { stroke: l.stroke, strokeWidth: OUTLINE_WIDTH } : {}),
      ...(l.style ? { style: l.style } : {}),
      y,
    });
  }
  return calls;
}

/** One prompt line telling a realization Agent to recreate the lettering. */
export function describeTextCalls(calls: Array<JerseyTextCall | LegTextCall>, garment: 'jersey' | 'shorts'): string {
  const style = 'style = letter style to match with fontFamily (block = bold athletic block letters, script = brush/script lettering, serif = classic varsity serif)';
  return garment === 'jersey'
    ? 'Text: recreate the reference lettering with add_text, one call per entry, using exactly this text, targetPathId, targetRegion, fill and stroke: '
      + JSON.stringify(calls)
      + '. Choose fontSize (and fontFamily from ' + style + ') so it reads like the reference. Do not add any other text.'
    : 'Text: recreate the reference shorts lettering with add_text, one call per entry, using exactly this text, targetRegion, fill and stroke, and y as the vertical centre inside the leg: '
      + JSON.stringify(calls)
      + '. Pick x on the front half of that leg, clear of the side seam graphics; keep it small (leg-number size). Choose fontFamily from ' + style + '. Do not add any other text or decal.';
}
