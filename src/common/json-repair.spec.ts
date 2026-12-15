import { repairJsonBrackets } from './json-repair';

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
