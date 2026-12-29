/**
 * Category: terminal (7 default + 1 opt-in hidden-unicode). Pure zero-IO rules.
 */

export const ANSI_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

export const DIVIDER_RE = /^([ \t]*(?:\d+[:|][ \t]*)?[|+]?[ \t]*)([-=_*─═~]{12,})([|+]?)$/;

// A two-unit lookahead sees one whole code point, or the low surrogate of a split pair.
const CONTINUATION_RE = /^[\udc00-\udfff\p{M}\p{Grapheme_Extend}\p{Emoji_Modifier}\u200d]/u;

function continuesCharacter(line, index) {
  if (line.charCodeAt(index) < 0xa0) return false; // ASCII and C1 controls always start a new unit.
  return line[index - 1] === '\u200d' || CONTINUATION_RE.test(line.slice(index, index + 2));
}

function safeCuts(line, head, right) {
  // Shrink the retained ends. Back up before checking CSI, advance after it, so
  // even a combining mark following an escape cannot move a cut inside it.
  while (head > 0 && continuesCharacter(line, head)) head--;

  // ANSI stripping may be disabled. Only complete 7/8-bit CSI is unambiguous.
  // Stop previews before unknown controls (e.g. OSC) and never guess a tail.
  for (const match of line.matchAll(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|[\x1b\x80-\x9f]/g)) {
    if (match[0].length === 1) {
      if (right < line.length) return null;
      head = Math.min(head, match.index);
      break;
    }
    const end = match.index + match[0].length;
    if (match.index < head && head < end) head = match.index;
    if (match.index < right && right < end) right = end;
  }

  while (right < line.length && continuesCharacter(line, right)) right++;
  return { head, right };
}

export function safePrefixEnd(text, end) {
  return text.length <= end ? text.length : safeCuts(text, end, text.length).head;
}

// Keep both identifiers and the match in long diagnostic windows. Retain whole
// characters/control sequences and mark gaps, not pseudo byte counts.
export function diagnosticPreview(line, focus = 0) {
  if (line.length <= 220) return line;
  const start = Math.min(Math.max(56, focus - 16), line.length - 152);
  const left = safeCuts(line, 56, start);
  const right = safeCuts(line, start + 108, line.length - 44);
  if (!left || !right) return line.slice(0, safePrefixEnd(line, 208)) + '…';
  const middle = line.slice(left.right, right.head);
  return line.slice(0, left.head) + (left.head < left.right ? '…' : '') + middle +
    (right.head < right.right ? '…' : '') + line.slice(right.right);
}

export function foldLongLine(line, headLength, tailLength) {
  const cuts = safeCuts(line, headLength, line.length - tailLength);
  if (!cuts) return null;
  const { head, right } = cuts;
  return `${line.slice(0, head)} ... [${right - head} chars omitted] ... ${line.slice(right)}`;
}

// Only discard earlier frames of one monotonically advancing percentage.
// A different task, a reset or an unrecognised frame may carry diagnostics.
const PROGRESS_FRAME_RE = /^[ \t]*(?:(progress|downloading|uploading|updating files|checking out files|filtering content|(?:remote: )?(?:counting|compressing|receiving|writing|enumerating) objects|(?:remote: )?(?:resolving deltas|finding sources)):?[ \t]+)?(\d{1,2}|100)%(?:[ \t]+\((\d+)\/(\d+)\))?(,.*|[ \t]*)$/i;
const GIT_REBASE_FRAME_RE = /^[ \t]*Rebasing \((\d+)\/(\d+)\)[ \t]*$/;

const CSI_ERASE_LINE_RE = /\x1b\[[012]?K/;

/**
 * Semantically resolves terminal redraw controls (`ESC[K` / `ESC[0K` / `ESC[1K` / `ESC[2K`,
 * `\b` backspace, and `\r` combined with erase-in-line) BEFORE ANSI stripping so spinners
 * and progress bars render their final visible text instead of concatenating frames.
 */
export function collapseTerminalRedraws(text) {
  if (!text || (!text.includes('\b') && !CSI_ERASE_LINE_RE.test(text))) return text;
  const normalized = text.replace(/\r\n/g, '\n');
  let changed = false;
  const lines = normalized.split('\n').map((line) => {
    if (!line.includes('\b') && !CSI_ERASE_LINE_RE.test(line)) return line;
    const buf = [];
    let pos = 0;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '\x1b') {
        ANSI_RE.lastIndex = i;
        const m = ANSI_RE.exec(line);
        if (m && m.index === i) {
          const seq = m[0];
          i += seq.length - 1;
          if (seq === '\x1b[K' || seq === '\x1b[0K') {
            buf.length = pos;
            changed = true;
          } else if (seq === '\x1b[2K') {
            buf.length = 0;
            pos = 0;
            changed = true;
          } else if (seq === '\x1b[1K') {
            buf.splice(0, pos);
            pos = 0;
            changed = true;
          }
          continue;
        }
      }
      if (ch === '\r') {
        pos = 0;
        changed = true;
        continue;
      }
      if (ch === '\b') {
        if (pos > 0) {
          if (pos === buf.length) buf.pop();
          pos--;
        }
        changed = true;
        continue;
      }
      buf[pos++] = ch;
    }
    return buf.join('');
  });
  return changed ? lines.join('\n') : text;
}

export function foldCarriageReturns(text) {
  const normalized = text.replace(/\r\n/g, '\n');
  if (!normalized.includes('\r')) return normalized;
  return normalized.split('\n').map((line) => {
    if (!line.includes('\r')) return line;
    const frames = line.replace(/^\r|\r$/g, '').split('\r');
    if (frames.length === 1) {
      return (PROGRESS_FRAME_RE.test(frames[0]) || GIT_REBASE_FRAME_RE.test(frames[0])) ? frames[0] : line;
    }
    let prev;
    let ok = true;
    for (let i = 0; i < frames.length; i++) {
      const frame = PROGRESS_FRAME_RE.exec(frames[i]);
      if (!frame) { ok = false; break; }
      // Git may append throughput or a completion message. Keep it, but never
      // discard a suffix or interpret an incomplete transfer as a final count.
      if (frame[5].startsWith(',') && (i !== frames.length - 1 || frame[2] !== '100' || !frame[4] || frame[3] !== frame[4])) { ok = false; break; }
      if (prev && (frame[1] !== prev[1] || +frame[2] < +prev[2] || +frame[3] < +prev[3] || frame[4] !== prev[4])) { ok = false; break; }
      prev = frame;
    }
    if (ok) return frames[frames.length - 1];

    // Fallback for git rebase redraws: `Rebasing (1/2)\rRebasing (2/2)\rAuto-merging ...`
    let prevK = 0;
    let prevTotal = 0;
    for (let i = 0; i < frames.length - 1; i++) {
      const m = GIT_REBASE_FRAME_RE.exec(frames[i]);
      if (!m) return line;
      const k = +m[1];
      const total = +m[2];
      if (total < 1 || k < 1 || k > total) return line;
      if (prevTotal && (total !== prevTotal || k < prevK)) return line;
      prevK = k;
      prevTotal = total;
    }
    const last = frames[frames.length - 1];
    const lastM = GIT_REBASE_FRAME_RE.exec(last);
    if (lastM) {
      const k = +lastM[1];
      const total = +lastM[2];
      if (total !== prevTotal || k < prevK || k > total) return line;
      return last;
    }
    return last.trim() ? last : line;
  }).join('\n');
}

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
export function collapsePaddingOutsideQuotes(line, mode = 'lossless') {
  let out = '';
  let quote = null;
  let seenNonWs = false;
  let i = 0;

  const linePrefix = line.match(/^([ \t]*>?[ \t]*\d+[:-])/);
  if (linePrefix) {
    out = linePrefix[1];
    i = out.length;
  }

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
        out += mode === 'smart' ? ' ' : '  ';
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
 * LOSSLESS / SMART: Hoists dominant `owner` and `group` columns across contiguous
 * `ls -l` / `ls -la` / `find -ls` blocks (>=5 entries) into `[ls: owner=X group=Y]`.
 * Outlier rows keep their own `owner group`. In `smart` mode with >=20 entries,
 * also converts POSIX mode to compact `type+octal`, drops link count, and humanizes sizes.
 */
const LS_LONG_RE =
  /^([ \t]*(?:[0-9]+\s+[0-9]+\s+)?)([bcdlsp-][rwxstST-]{9}[.+@]?)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\d+,\s*\d+|\d+(?:\.\d+)?[KMGTP]?)\s+((?:[A-Z][a-z]{2}\s+\d{1,2}\s+(?:\d{2}:\d{2}|\d{4})|\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+.+)$/;

function modeToCompactOctal(modeStr) {
  const type = modeStr[0];
  const r = (c) => (c === 'r' ? 4 : 0);
  const w = (c) => (c === 'w' ? 2 : 0);
  const uExec = modeStr[3];
  const gExec = modeStr[6];
  const oExec = modeStr[9];
  const special =
    (uExec === 's' || uExec === 'S' ? 4 : 0) +
    (gExec === 's' || gExec === 'S' ? 2 : 0) +
    (oExec === 't' || oExec === 'T' ? 1 : 0);
  const u = r(modeStr[1]) + w(modeStr[2]) + (uExec === 'x' || uExec === 's' ? 1 : 0);
  const g = r(modeStr[4]) + w(modeStr[5]) + (gExec === 'x' || gExec === 's' ? 1 : 0);
  const o = r(modeStr[7]) + w(modeStr[8]) + (oExec === 'x' || oExec === 't' ? 1 : 0);
  return `${type}${special ? special : ''}${u}${g}${o}`;
}

function humanizeLsSize(sizeStr) {
  if (!/^\d+$/.test(sizeStr)) return sizeStr;
  const n = Number(sizeStr);
  if (n < 1024) return sizeStr;
  if (n < 10240) return `${(n / 1024).toFixed(1)}K`;
  if (n < 1048576) return `${Math.round(n / 1024)}K`;
  if (n < 1073741824) return `${(n / 1048576).toFixed(1)}M`;
  return `${(n / 1073741824).toFixed(1)}G`;
}

export function foldLsLongListings(lines, rules, mode = 'lossless') {
  const out = [];
  let folded = false;
  let usedSmart = false;
  for (let i = 0; i < lines.length; ) {
    const m0 = lines[i].match(LS_LONG_RE);
    if (m0) {
      let j = i + 1;
      const parsed = [m0];
      while (j < lines.length) {
        const mj = lines[j].match(LS_LONG_RE);
        if (!mj) break;
        parsed.push(mj);
        j++;
      }
      if (parsed.length >= 5) {
        const freq = new Map();
        for (const p of parsed) {
          const key = `${p[4]}\0${p[5]}`;
          freq.set(key, (freq.get(key) || 0) + 1);
        }
        let domKey = '';
        let domCount = 0;
        for (const [k, c] of freq.entries()) {
          if (c > domCount) {
            domKey = k;
            domCount = c;
          }
        }
        const [domOwner, domGroup] = domKey.split('\0');
        const header = `[ls: owner=${domOwner} group=${domGroup}]`;
        const savedPerLine = domOwner.length + domGroup.length + 2;
        if (domCount >= 5 && domCount > parsed.length / 2 && savedPerLine * domCount > header.length + 20) {
          const useSmart = mode === 'smart' && parsed.length >= 20;
          rules.add('ls-long');
          folded = true;
          if (useSmart) usedSmart = true;
          out.push(header);
          for (const p of parsed) {
            const lead = p[1];
            const perm = p[2];
            const links = p[3];
            const owner = p[4];
            const group = p[5];
            const size = p[6];
            const rest = p[7];
            const isDom = owner === domOwner && group === domGroup;
            if (useSmart) {
              const oct = modeToCompactOctal(perm);
              const hSize = humanizeLsSize(size);
              const og = isDom ? '' : ` ${owner} ${group}`;
              out.push(`${lead}${oct}${og} ${hSize} ${rest}`);
            } else {
              const og = isDom ? '' : ` ${owner} ${group}`;
              out.push(`${lead}${perm} ${links}${og} ${size} ${rest}`);
            }
          }
          i = j;
          continue;
        }
      }
      for (const p of parsed) out.push(p[0]);
      i = j;
      continue;
    }
    out.push(lines[i++]);
  }
  return { lines: folded ? out : lines, folded, usedSmart };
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
