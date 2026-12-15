import { compileJerseyLettering, compileShortsLettering, describeTextCalls, readLettering } from './reference-lettering';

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
});
