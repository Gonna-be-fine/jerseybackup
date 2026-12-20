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

/**
 * Best-effort repair of model-written JSON with an unquoted property name
 * (e.g. `{ description: "x" }` instead of `{ "description": "x" }`).
 *
 * Vision models occasionally drop the opening quote on a key while keeping
 * everything else valid. This walks the text outside strings and, right
 * after a `{` or `,`, checks whether an identifier is immediately followed
 * by a `:` (skipping whitespace on both sides) — if so, it is a bare key
 * and gets wrapped in quotes. Already-quoted keys are left untouched since
 * the scan only fires when the next significant character is NOT a `"`.
 * Returns the repaired text; the caller still parses it with JSON.parse.
 */
export function repairJsonUnquotedKeys(text: string): string {
  const out: string[] = [];
  let inString = false;
  let escaped = false;
  let i = 0;
  while (i < text.length) {
    const char = text[i];
    if (inString) {
      out.push(char);
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      i += 1;
      continue;
    }
    if (char === '"') {
      inString = true;
      out.push(char);
      i += 1;
      continue;
    }
    if (char === '{' || char === ',') {
      out.push(char);
      i += 1;
      let j = i;
      while (j < text.length && /\s/.test(text[j])) j += 1;
      const idMatch = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(text.slice(j));
      if (idMatch) {
        let k = j + idMatch[0].length;
        while (k < text.length && /\s/.test(text[k])) k += 1;
        if (text[k] === ':') {
          out.push(text.slice(i, j));
          out.push(`"${idMatch[0]}"`);
          i = j + idMatch[0].length;
          continue;
        }
      }
      continue;
    }
    out.push(char);
    i += 1;
  }
  if (inString) out.push('"');
  return out.join('');
}
