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
    out.push({
      text,
      role,
      fill,
      stroke: stroke && stroke !== fill ? stroke : undefined,
      style: STYLES.find((s) => s === raw.style),
      box: readBox(raw.box),
    });
  }
  return out;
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

/** Jersey lettering -> one add_text call per template text path (at most four). */
export function compileJerseyLettering(analysis: unknown): JerseyTextCall[] {
  const a = (analysis && typeof analysis === 'object' ? analysis : {}) as AnyRecord;
  const front = readLettering(a.front);
  const back = a.backVisible === false ? [] : readLettering(a.back);
  const calls: JerseyTextCall[] = [];

  const teamName = front.find((l) => l.role === 'team-name') || front.find(isWords);
  if (teamName) calls.push(toCall(teamName, 'TEAM_NAME', 'FRONT_BODY'));
  const frontNumber = front.find((l) => l.role === 'number');
  if (frontNumber) calls.push(toCall(frontNumber, 'NUMBER_FRONT', 'FRONT_BODY'));

  // The words above the back number are the player name, whatever the model called them.
  const playerName = back.find((l) => l.role === 'player-name') || back.find(isWords);
  if (playerName) calls.push(toCall(playerName, 'PLAYER_NAME', 'BACK_BODY'));
  const backNumber = back.find((l) => l.role === 'number');
  if (backNumber) calls.push(toCall(backNumber, 'NUMBER_BACK', 'BACK_BODY'));
  else if (a.backVisible === false && frontNumber) calls.push(toCall(frontNumber, 'NUMBER_BACK', 'BACK_BODY'));

  return calls;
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
