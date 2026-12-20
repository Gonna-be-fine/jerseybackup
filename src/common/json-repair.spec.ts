import { repairJsonBrackets, repairJsonUnquotedKeys } from './json-repair';

describe('repairJsonBrackets', () => {
  it('fixes a missing brace that the model added back later (the reference-106 output)', () => {
    const broken = '{"front":{"elements":[{"type":"side-panel","hints":{"colors":["#4A4A4A","#FFD700"]} ] } }, "back":{"baseColor":"#1E1E1E","elements":[]},"shorts":{"present":true}}';
    expect(() => JSON.parse(broken)).toThrow();
    const parsed = JSON.parse(repairJsonBrackets(broken));
    expect(parsed.front.elements[0].hints.colors).toEqual(['#4A4A4A', '#FFD700']);
    expect(parsed.back.baseColor).toBe('#1E1E1E');
    expect(parsed.shorts.present).toBe(true);
  });

  it('closes a missing ] before }, drops trailing commas and closes what is left open', () => {
    expect(JSON.parse(repairJsonBrackets('{"a":[1,2,}'))).toEqual({ a: [1, 2] });
    expect(JSON.parse(repairJsonBrackets('{"a":{"b":1,},"c":[3,'))).toEqual({ a: { b: 1 }, c: [3] });
  });

  it('leaves brackets inside strings alone and valid JSON unchanged', () => {
    const valid = '{"d":"a } ] { [ \\" text","n":[{"x":1}]}';
    expect(repairJsonBrackets(valid)).toBe(valid);
  });
});

describe('repairJsonUnquotedKeys', () => {
  it('fixes a bare key the model forgot to quote (the reference-268 output)', () => {
    const broken = '{ "artwork": { "present": true, description: "Sunflower graphic", "printKind": "placement" } }';
    expect(() => JSON.parse(broken)).toThrow();
    const parsed = JSON.parse(repairJsonUnquotedKeys(broken));
    expect(parsed.artwork.description).toBe('Sunflower graphic');
    expect(parsed.artwork.present).toBe(true);
    expect(parsed.artwork.printKind).toBe('placement');
  });

  it('fixes multiple bare keys, nested and nested-after-array', () => {
    const broken = '{a:1,"b":[{c:2,"d":3}],e:{f:4}}';
    expect(JSON.parse(repairJsonUnquotedKeys(broken))).toEqual({ a: 1, b: [{ c: 2, d: 3 }], e: { f: 4 } });
  });

  it('leaves already-quoted keys and string values containing colons alone', () => {
    const valid = '{"a":"x: y, z: w","b":1}';
    expect(repairJsonUnquotedKeys(valid)).toBe(valid);
  });

  it('combines with bracket repair when both problems occur together', () => {
    const broken = '{"a":{b:1,} ,"c":[2,';
    const repaired = JSON.parse(repairJsonBrackets(repairJsonUnquotedKeys(broken)));
    expect(repaired).toEqual({ a: { b: 1 }, c: [2] });
  });
});
