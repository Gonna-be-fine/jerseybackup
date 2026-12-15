/**
 * Best-effort repair of model-written JSON with mismatched brackets.
 *
 * Vision models sometimes forget a closing brace and add one later (the
 * brackets balance, but in the wrong place), or leave trailing commas.
 * This walks the text outside strings with a bracket stack:
 * - a `]` while an object is open closes the missing `}` first;
 * - a `}` while an array is open closes the missing `]` first;
 * - a `}` that would close the root while more members follow (`, "key"`)
 *   is dropped, since it is the extra brace of an earlier mistake;
 * - closers with nothing to close are dropped, unclosed ones are appended;
 * - trailing commas before a closer are removed.
 * Returns the repaired text; the caller still parses it with JSON.parse.
 */
export function repairJsonBrackets(text: string): string {
  const out: string[] = [];
  const stack: Array<'{' | '['> = [];
  let inString = false;
  let escaped = false;

  const nextSignificant = (from: number): string => {
    for (let i = from; i < text.length; i += 1) {
      if (!/\s/.test(text[i])) return text[i];
    }
    return '';
  };
  const dropTrailingComma = () => {
    for (let i = out.length - 1; i >= 0; i -= 1) {
      if (/\s/.test(out[i])) continue;
      if (out[i] === ',') out.splice(i, 1);
      return;
    }
  };

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      out.push(char);
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      out.push(char);
      continue;
    }
    if (char === '{' || char === '[') {
      stack.push(char);
      out.push(char);
      continue;
    }
    if (char === '}') {
      if (!stack.includes('{')) continue; // nothing to close
      if (stack.length === 1 && nextSignificant(index + 1) === ',') continue; // extra brace before more root members
      while (stack[stack.length - 1] === '[') {
        dropTrailingComma();
        out.push(']');
        stack.pop();
      }
      dropTrailingComma();
      out.push('}');
      stack.pop();
      continue;
    }
    if (char === ']') {
      if (!stack.includes('[')) continue;
      while (stack[stack.length - 1] === '{') {
        dropTrailingComma();
        out.push('}');
        stack.pop();
      }
      dropTrailingComma();
      out.push(']');
      stack.pop();
      continue;
    }
    out.push(char);
  }
  if (inString) out.push('"');
  while (stack.length) {
    dropTrailingComma();
    out.push(stack.pop() === '{' ? '}' : ']');
  }
  return out.join('');
}
