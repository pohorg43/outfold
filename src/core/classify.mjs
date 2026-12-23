/**
 * Phase 1: Deterministic content classifier (runs once before mutations).
 */

import buffer from 'node:buffer';

const UNIFIED_DIFF_RE = /(?:^|\n)@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/;
const DIFF_HDR_RE = /(?:^|\n)(?:diff --git |--- [ab]\/|\+\+\+ [ab]\/)/;
const RTK_DIFF_RE = /(?:^|\n)(?:Changes:|Files changed:)\n[\s\S]*\n[+-]\S/;
const JSON_START_RE = /^[\s\uFEFF]*[\[{]/;
const HEXDUMP_LINE_RE = /^[ \t]*(?:0x)?[0-9a-fA-F]{4,16}[:\s]+(?:[0-9a-fA-F]{2}\s+){8,}/m;
const DISASM_LINE_RE = /^\s*(?:0x)?[0-9a-fA-F]{3,16}:?\s+(?:[0-9a-fA-F]{8}|(?:[0-9a-fA-F]{2}\s+){2,8})\s+[a-z][a-z0-9._-]{1,14}\b/m;

function isValidUtf8(buf) {
  if (buffer.isUtf8) return buffer.isUtf8(buf);
  // Early Node 18 (including builds without ICU): round-trip bounded chunks.
  // Start the next chunk at a leading byte, never inside a UTF-8 sequence.
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  for (let i = 0; i < buf.length;) {
    let end = Math.min(i + 64 * 1024, buf.length);
    if (end < buf.length) {
      while (end > i && (buf[end] & 0xc0) === 0x80) end--;
      if (end === i) return false;
    }
    const chunk = buf.subarray(i, end);
    if (!Buffer.from(chunk.toString('utf8')).equals(chunk)) return false;
    i = end;
  }
  return true;
}

export function isBinaryBuffer(buf) {
  if (!buf || !buf.length) return false;
  if (buf.includes(0)) return true;
  const sampleLen = Math.min(buf.length, 4096);
  let nonText = 0;
  for (let i = 0; i < sampleLen; i++) {
    const b = buf[i];
    if (b < 7 || (b > 14 && b < 27) || (b > 27 && b < 32)) nonText++;
  }
  return nonText / sampleLen > 0.15 || !isValidUtf8(buf);
}

export function classifyContent(text, ctx = {}) {
  const rawChars = text.length;
  const hasDiffMarkers = UNIFIED_DIFF_RE.test(text) || DIFF_HDR_RE.test(text) || RTK_DIFF_RE.test(text);
  const looksJson = !hasDiffMarkers && JSON_START_RE.test(text) && (text.trimEnd().endsWith('}') || text.trimEnd().endsWith(']'));
  const isHelpCmd = Boolean(ctx.cmd && /(?:^|\s)(?:--help|-h|--usage|help)(?:\s|$)/i.test(ctx.cmd));

  return {
    rawChars,
    hasDiffMarkers,
    isDiff: hasDiffMarkers,
    looksJson,
    isHelpCmd
  };
}

/**
 * Computes a per-line boolean mask marking lines that belong to unified diff headers/hunks,
 * allowing compound multi-section command outputs (`git diff ... && npm test && find .`)
 * to protect diff sections 100% while still compressing non-diff sections!
 */
export function computeDiffLineMask(lines) {
  const mask = new Uint8Array(lines.length);
  let inDiffHeader = false;
  let inHunk = false;
  let diffLineCount = 0;

  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.startsWith('diff --git ') || l.startsWith('--- a/') || l.startsWith('+++ b/') || /^index [0-9a-f]{6,}\.\.[0-9a-f]{6,}/.test(l)) {
      inDiffHeader = true;
      inHunk = false;
      mask[i] = 1;
      diffLineCount++;
      continue;
    }
    if (l.startsWith('@@ -')) {
      inDiffHeader = false;
      inHunk = true;
      mask[i] = 1;
      diffLineCount++;
      continue;
    }
    if (inDiffHeader) {
      if (/^(?:old mode|new mode|new file mode|deleted file mode|similarity index|rename from|rename to|Binary files |\+\+\+ |--- )/.test(l)) {
        mask[i] = 1;
        diffLineCount++;
        continue;
      }
      inDiffHeader = false;
    }
    if (inHunk) {
      if (l.startsWith('+') || l.startsWith('-') || l.startsWith(' ') || l === '\\ No newline at end of file') {
        mask[i] = 1;
        diffLineCount++;
        continue;
      }
      // Blank line inside hunk (some diff tools omit leading space on empty context lines)
      if (l === '' && i + 1 < lines.length && (lines[i + 1].startsWith('+') || lines[i + 1].startsWith('-') || lines[i + 1].startsWith(' '))) {
        mask[i] = 1;
        diffLineCount++;
        continue;
      }
      inHunk = false;
    }
  }
  return { mask, diffLineCount, isPureDiff: lines.length > 0 && diffLineCount / lines.length >= 0.65 };
}
