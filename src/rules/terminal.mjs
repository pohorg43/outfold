/**
 * Category: terminal (7 default + 1 opt-in hidden-unicode). Pure zero-IO rules.
 */

export const ANSI_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

export const DIVIDER_RE = /^([ \t]*)([-=_*─═~]{12,})$/;

export function trimTrailingHorizWs(line) {
  let end = line.length;
  while (end > 0) {
    const code = line.charCodeAt(end - 1);
    if (code === 32 || code === 9) end--;
    else break;
  }
  return end === line.length ? line : line.slice(0, end);
}

/**
 * Collapses 3+ consecutive spaces between non-whitespace tokens ONLY outside quotes
 * ('...', "...", and balanced Markdown `...` code spans).
 * Preserves leading indentation and quoted literals byte-for-byte.
 */
export function collapsePaddingOutsideQuotes(line) {
  let out = '';
  let quote = null;
  let seenNonWs = false;
  let i = 0;

  while (i < line.length) {
    const ch = line[i];
    if (quote) {
      out += ch;
      if (quote !== '`' && ch === '\\' && i + 1 < line.length) {
        out += line[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }

    if (ch === '"' || ch === "'") {
      seenNonWs = true;
      quote = ch;
      out += ch;
      i++;
      continue;
    }

    if (ch === '`' && line.indexOf('`', i + 1) > i) {
      seenNonWs = true;
      quote = '`';
      out += ch;
      i++;
      continue;
    }

    if (ch === ' ' && seenNonWs) {
      let j = i;
      while (j < line.length && line[j] === ' ') j++;
      const run = j - i;
      if (run >= 2 && j < line.length && line[j] === '\t') {
        // Drop redundant spaces immediately preceding a tab column separator (e.g. llvm-objdump -d)
      } else if (run >= 3 && j < line.length) {
        out += '  ';
      } else {
        out += line.slice(i, j);
      }
      i = j;
      continue;
    }

    if (ch !== ' ' && ch !== '\t') seenNonWs = true;
    out += ch;
    i++;
  }
  return out;
}

/**
 * STRICT: Collapses dot-leader key/value alignment padding (`IPv4 Address. . . . . . : 1.2.3.4` -> `IPv4 Address: 1.2.3.4`)
 * commonly emitted by Windows `ipconfig /all`, `systeminfo`, and CLI status reports.
 */
export function collapseDotLeaders(line) {
  if (!line.includes('.:') && !line.includes('. :')) return line;
  if (line.includes('"') || line.includes("'") || line.includes('`')) return line;
  return line.replace(
    /^([ \t]*[A-Za-z0-9_()/#][A-Za-z0-9_()/# -]{1,64}?)[ \t]*(?:\.[ \t]*){4,}:(.*)$/,
    '$1:$2'
  );
}

/**
 * LOSSLESS (100% reversible): Hoists constant `owner` and `group` columns across contiguous
 * `ls -l` / `ls -la` / `find -ls` blocks (>=5 entries) into `[ls: owner=X group=Y]`.
 */
const LS_LONG_RE =
  /^([ \t]*(?:[0-9]+\s+[0-9]+\s+)?[bcdlsp-][rwxstST-]{9}[.+@]?\s+\d+\s+)(\S+)\s+(\S+)(\s+(?:\d+,\s*\d+|\d+(?:\.\d+)?[KMGTP]?)\s+(?:[A-Z][a-z]{2}\s+\d{1,2}\s+(?:\d{2}:\d{2}|\d{4})|\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+.+)$/;

export function foldLsLongListings(lines, rules) {
  const out = [];
  let changed = false;
  for (let i = 0; i < lines.length; ) {
    const m0 = lines[i].match(LS_LONG_RE);
    if (m0) {
      const owner = m0[2];
      const group = m0[3];
      let j = i + 1;
      const parsed = [m0];
      while (j < lines.length) {
        const mj = lines[j].match(LS_LONG_RE);
        if (!mj || mj[2] !== owner || mj[3] !== group) break;
        parsed.push(mj);
        j++;
      }
      const header = `[ls: owner=${owner} group=${group}]`;
      const savedPerLine = owner.length + group.length + 2;
      if (parsed.length >= 5 && savedPerLine * parsed.length > header.length + 20) {
        rules.add('ls-long');
        changed = true;
        out.push(header);
        for (const p of parsed) out.push(`${p[1].trimEnd()}${p[4]}`);
        i = j;
        continue;
      }
    }
    out.push(lines[i++]);
  }
  return changed ? out : lines;
}

const HIDDEN_UNI_RUN_RE = /(?:[\u00AD\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]|[\u{E0000}-\u{E007F}])+/gu;

const HIDDEN_UNI_TEST_RE = /[\u00AD\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]|[\u{E0000}-\u{E007F}]/u;

const EMOJI_LEFT_RE = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F]/u;

const EMOJI_RIGHT_RE = /\p{Extended_Pictographic}/u;

function codePointBefore(s, idx) {
  let k = idx - 1;
  if (k < 0) return '';
  const cu = s.charCodeAt(k);
  if (cu >= 0xdc00 && cu <= 0xdfff && k > 0) k--;
  return String.fromCodePoint(s.codePointAt(k));
}

/**
 * v2.18 opt-in `hidden-unicode`: makes invisible characters visible (security + fewer junk tokens).
 * - BOM (U+FEFF) at text/line start is removed (PowerShell / Windows tools emit it).
 * - Zero-width, bidi-override/isolate, soft hyphen, word-joiner runs -> `⟨U+202E⟩` / `⟨U+200B×5⟩`.
 * - Unicode tag characters (U+E0020..U+E007E, "ASCII smuggling") are decoded -> `⟨tag:"hidden text"⟩`.
 * - ZWJ inside emoji sequences is kept untouched.
 * Returns the new text, or null if nothing changed.
 */
export function revealHiddenUnicode(text) {
  if (!HIDDEN_UNI_TEST_RE.test(text)) return null;
  let changed = false;
  const out = text.replace(HIDDEN_UNI_RUN_RE, (run, offset, whole) => {
    if (run === '\u200D') {
      const prev = codePointBefore(whole, offset);
      const nextCp = whole.codePointAt(offset + run.length);
      const next = nextCp === undefined ? '' : String.fromCodePoint(nextCp);
      if (prev && next && EMOJI_LEFT_RE.test(prev) && EMOJI_RIGHT_RE.test(next)) return run;
    }
    changed = true;
    const chars = [...run];
    const atLineStart = offset === 0 || whole[offset - 1] === '\n';
    let i = 0;
    if (atLineStart) while (i < chars.length && chars[i] === '\uFEFF') i++;
    const parts = [];
    while (i < chars.length) {
      const c = chars[i];
      const cp = c.codePointAt(0);
      if (cp >= 0xe0000 && cp <= 0xe007f) {
        let decoded = '';
        while (i < chars.length) {
          const t = chars[i].codePointAt(0);
          if (t < 0xe0000 || t > 0xe007f) break;
          if (t >= 0xe0020 && t <= 0xe007e) decoded += String.fromCharCode(t - 0xe0000);
          i++;
        }
        parts.push(decoded ? `⟨tag:${JSON.stringify(decoded)}⟩` : '⟨tag⟩');
        continue;
      }
      let j = i;
      while (j < chars.length && chars[j] === c) j++;
      const n = j - i;
      parts.push(`⟨U+${cp.toString(16).toUpperCase().padStart(4, '0')}${n > 1 ? `×${n}` : ''}⟩`);
      i = j;
    }
    return parts.join('');
  });
  return changed ? out : null;
}
