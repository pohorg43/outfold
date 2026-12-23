/** Skip a quoted JSON token, treating an escaped character as part of the string. */
export function jsonStringEnd(text, start) {
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === '"') return i;
    if (text[i] === '\\') i++;
  }
  return text.length;
}

/** Callers validate syntax separately. Copy original lexemes, never interpreted JS values. */
export function stripJsonWhitespace(text) {
  const parts = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      i = jsonStringEnd(text, i);
    } else if (c === ' ' || c === '\t' || c === '\r' || c === '\n') {
      if (i > start) parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  if (start === 0) return text;
  if (start < text.length) parts.push(text.slice(start));
  return parts.join('');
}
