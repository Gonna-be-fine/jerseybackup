import {
  compileJerseyLettering,
  compileShortsLettering,
  describeTextCalls,
  LETTERING_IMAGE_MIN_ANGLE,
  needsLetteringImage,
  planJerseyLettering,
  readLettering,
} from './reference-lettering';

describe('reference lettering', () => {
  const analysis = {
    backVisible: true,
    front: {
      lettering: [
        { text: 'SAVVY BALLERS', role: 'team-name', color: '#ffffff', outlineColor: null, style: 'block', box: [0.1, 0.2, 0.3, 0.3] },
        { text: '30', role: 'number', color: '#FFFFFF', outlineColor: '#000000', box: [0.15, 0.32, 0.25, 0.45] },
        { text: 'NIKE', role: 'other', color: '#ffffff' }, // ignored: team name already found
      ],
    },
    back: {
      lettering: [
        { text: 'SURNAME', role: 'team-name', color: '#ffffff' },
        { text: '30', role: 'number', color: '#ffffff' },
      ],
    },
  };

  it('maps front and back lettering to the four jersey text paths', () => {
    expect(compileJerseyLettering(analysis)).toEqual([
      { targetPathId: 'TEAM_NAME', targetRegion: 'FRONT_BODY', text: 'SAVVY BALLERS', fill: '#FFFFFF', style: 'block' },
      { targetPathId: 'NUMBER_FRONT', targetRegion: 'FRONT_BODY', text: '30', fill: '#FFFFFF', stroke: '#000000', strokeWidth: 3 },
      { targetPathId: 'PLAYER_NAME', targetRegion: 'BACK_BODY', text: 'SURNAME', fill: '#FFFFFF' },
      { targetPathId: 'NUMBER_BACK', targetRegion: 'BACK_BODY', text: '30', fill: '#FFFFFF' },
    ]);
  });

  it('copies the front number to the back when the back is not visible', () => {
    const calls = compileJerseyLettering({ ...analysis, backVisible: false });
    expect(calls.map((c) => c.targetPathId)).toEqual(['TEAM_NAME', 'NUMBER_FRONT', 'NUMBER_BACK']);
  });

  it('drops entries without text or color and fixes wrong number roles', () => {
    const list = readLettering({ lettering: [
      { text: '', color: '#fff' },
      { text: 'ABC', color: 'red' },
      { text: 'TEAM 7', role: 'number', color: '#112233' },
      { text: '23', role: 'team-name', color: '#112233' },
    ] });
    expect(list.map((l) => [l.text, l.role])).toEqual([['TEAM 7', 'other'], ['23', 'number']]);
    expect(compileJerseyLettering({})).toEqual([]);
  });

  it('puts shorts lettering on the leg piece it sits on, defaulting misread boxes', () => {
    const shorts = {
      present: true,
      box: [0.2, 0.6, 0.8, 0.95],
      lettering: [
        { text: '30', role: 'number', color: '#ffffff', box: [0.25, 0.85, 0.32, 0.92] },
        { text: 'LOGO', role: 'other', color: '#ffffff', box: [0.7, 0.7, 0.75, 0.75] },
      ],
    };
    expect(compileShortsLettering(shorts)).toEqual([{ targetRegion: 'LEFT_PANT', text: '30', fill: '#FFFFFF', y: 0.81 }]);
    const right = { ...shorts, lettering: [{ text: '7', role: 'number', color: '#ffffff', box: [0.7, 0.8, 0.75, 0.85] }] };
    expect(compileShortsLettering(right)[0]).toMatchObject({ targetRegion: 'RIGHT_PANT', y: 0.64 });
    const outside = { ...shorts, lettering: [{ text: '24', role: 'number', color: '#ffffff', box: [0.75, 0.37, 0.8, 0.43] }] };
    expect(compileShortsLettering(outside)[0]).toMatchObject({ targetRegion: 'LEFT_PANT', y: 0.75 });
    expect(compileShortsLettering({ present: false, lettering: shorts.lettering })).toEqual([]);
  });

  it('describes the calls for the Agent', () => {
    const line = describeTextCalls(compileJerseyLettering(analysis), 'jersey');
    expect(line).toContain('"targetPathId":"TEAM_NAME"');
    expect(line).toContain('Do not add any other text');
  });

  it('reads stylized lettering metadata and normalizes the tilt', () => {
    const [script, wrapped, plain] = readLettering({ lettering: [
      {
        text: 'BATANG ONIPIP',
        role: 'team-name',
        color: '#ffffff',
        outlineColor: '#000000',
        style: 'script',
        angle: '-18',
        curved: true,
        stacked: true,
        stylized: true,
        box: [0.1, 0.2, 0.5, 0.35],
      },
      { text: '7', role: 'number', color: '#ffffff', angle: 200, multiline: 'true', image: 'true', box: [0.2, 0.4, 0.3, 0.55] },
      { text: 'PLAIN', role: 'team-name', color: '#ffffff', angle: 0, box: [0.1, 0.6, 0.4, 0.7] },
    ] });
    expect(script).toMatchObject({
      angle: -18,
      curved: true,
      stacked: true,
      stylized: true,
      stroke: '#000000',
      style: 'script',
    });
    expect(wrapped).toMatchObject({ angle: 20, stacked: true, stylized: true });
    expect(plain.angle).toBeUndefined();
    expect(plain.curved).toBeUndefined();
    expect(plain.stacked).toBeUndefined();
    expect(plain.stylized).toBeUndefined();
  });

  it('only turns lettering into an image when it is stylized, curved, stacked or clearly tilted', () => {
    const base = { text: 'TEAM', role: 'team-name' as const, fill: '#FFFFFF', box: [0.1, 0.1, 0.4, 0.2] as [number, number, number, number] };
    expect(needsLetteringImage(base)).toBe(false);
    expect(needsLetteringImage({ ...base, angle: 5 })).toBe(false);
    expect(needsLetteringImage({ ...base, angle: LETTERING_IMAGE_MIN_ANGLE })).toBe(true);
    expect(needsLetteringImage({ ...base, angle: -LETTERING_IMAGE_MIN_ANGLE })).toBe(true);
    expect(needsLetteringImage({ ...base, stylized: true })).toBe(true);
    expect(needsLetteringImage({ ...base, curved: true })).toBe(true);
    expect(needsLetteringImage({ ...base, stacked: true })).toBe(true);
    // Without a crop box the photo cannot be isolated, so add_text stays the fallback.
    expect(needsLetteringImage({ text: 'TEAM', role: 'team-name', fill: '#FFFFFF', stylized: true, angle: -20 })).toBe(false);
  });

  it('splits plain add_text calls from stylized lettering image plans', () => {
    const plan = planJerseyLettering({
      backVisible: true,
      front: {
        lettering: [
          {
            text: 'BATANG ONIPIP',
            role: 'team-name',
            color: '#ffffff',
            outlineColor: '#111111',
            style: 'script',
            angle: -16,
            stylized: true,
            box: [0.12, 0.2, 0.46, 0.34],
          },
          { text: '38', role: 'number', color: '#ffffff', style: 'block', box: [0.18, 0.4, 0.34, 0.56] },
        ],
      },
      back: {
        lettering: [
          { text: 'SURNAME', role: 'player-name', color: '#ffffff', stacked: true, box: [0.6, 0.18, 0.84, 0.3] },
          { text: '38', role: 'number', color: '#ffffff', box: [0.64, 0.34, 0.8, 0.52] },
        ],
      },
    });
    expect(plan.calls.map((call) => call.targetPathId)).toEqual(['TEAM_NAME', 'NUMBER_FRONT', 'PLAYER_NAME', 'NUMBER_BACK']);
    expect(plan.textCalls.map((call) => call.targetPathId)).toEqual(['NUMBER_FRONT', 'NUMBER_BACK']);
    expect(plan.imageCalls).toHaveLength(2);
    expect(plan.imageCalls[0]).toMatchObject({
      id: 'ref-letter-front-team-name',
      side: 'front',
      regionIds: ['FRONT_BODY'],
      targetPathIds: ['TEAM_NAME'],
      text: 'BATANG ONIPIP',
      fill: '#FFFFFF',
      stroke: '#111111',
      style: 'script',
      role: 'team-name',
      box: [0.12, 0.2, 0.46, 0.34],
      angle: -16,
      curved: false,
      stacked: false,
      stylized: true,
    });
    expect(plan.imageCalls[1]).toMatchObject({
      id: 'ref-letter-back-player-name',
      side: 'back',
      regionIds: ['BACK_BODY'],
      targetPathIds: ['PLAYER_NAME'],
      text: 'SURNAME',
      angle: 0,
      stacked: true,
    });
  });

  it('covers the copied back number with the front number image when the back is hidden', () => {
    const plan = planJerseyLettering({
      backVisible: false,
      front: {
        lettering: [
          { text: 'TEAM', role: 'team-name', color: '#ffffff', box: [0.15, 0.2, 0.35, 0.28] },
          { text: '38', role: 'number', color: '#ffffff', angle: 20, box: [0.18, 0.42, 0.32, 0.58] },
        ],
      },
    });
    expect(plan.calls.map((call) => call.targetPathId)).toEqual(['TEAM_NAME', 'NUMBER_FRONT', 'NUMBER_BACK']);
    expect(plan.textCalls.map((call) => call.targetPathId)).toEqual(['TEAM_NAME']);
    expect(plan.imageCalls).toHaveLength(1);
    expect(plan.imageCalls[0]).toMatchObject({
      id: 'ref-letter-front-number-front',
      side: 'front',
      regionIds: ['FRONT_BODY', 'BACK_BODY'],
      targetPathIds: ['NUMBER_FRONT', 'NUMBER_BACK'],
      text: '38',
      angle: 20,
    });
  });

  it('keeps all calls in compileJerseyLettering even when some are image-covered', () => {
    const analysisWithStylized = {
      backVisible: false,
      front: {
        lettering: [
          { text: 'TEAM', role: 'team-name', color: '#ffffff', stylized: true, box: [0.15, 0.2, 0.35, 0.28] },
          { text: '38', role: 'number', color: '#ffffff', box: [0.18, 0.42, 0.32, 0.58] },
        ],
      },
    };
    expect(compileJerseyLettering(analysisWithStylized).map((call) => call.targetPathId))
      .toEqual(['TEAM_NAME', 'NUMBER_FRONT', 'NUMBER_BACK']);
  });
});
