/**
 * Phase 2: Protected spans helper — shields quoted strings, inline code backticks,
 * and diff hunks from accidental whitespace or padding mutations.
 */

export function collapseUnquotedPadding(line) {
  if (!line || !/ {3,}/.test(line)) return line;
  const mIndent = line.match(/^([ \t]*)(.*)$/);
  const indent = mIndent[1];
  const rest = mIndent[2];
  if (!rest || !/ {3,}/.test(rest)) return line;

  // Preserve leading indentation; inside rest, skip single/double quotes and inline backticks.
  let out = '';
  let quote = '';
  let i = 0;
  while (i < rest.length) {
    const ch = rest[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && quote !== '`' && i + 1 < rest.length) {
        out += rest[++i];
      } else if (ch === quote) {
        quote = '';
      }
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === ' ' && rest[i + 1] === ' ' && rest[i + 2] === ' ') {
      while (i < rest.length && rest[i] === ' ') i++;
      out += '  ';
      continue;
    }
    out += ch;
    i++;
  }
  return indent + out;
}

export function isDiffHunkLine(line) {
  return line.startsWith('@@ ') || line.startsWith('+') || line.startsWith('-') || line.startsWith(' ');
}
