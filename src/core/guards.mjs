/**
 * Phase 4: Post-transformation invariant guards.
 * Enforces non-expansion, JSON token integrity (when required), and diff hunk preservation.
 */

import { stripJsonWhitespace } from './json-tokens.mjs';

export const DIFF_PREVIEW_RE = /^\[diff-budget: \d+ file\(s\), \+\d+\/-\d+; non-applicable preview;/;

export function extractDiffHunks(text) {
  const hunks = [];
  let inHunk = false;
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    if (line.startsWith('@@ ')) {
      inHunk = true;
      hunks.push(line);
    } else if (inHunk) {
      if (line.startsWith('diff --git ') || line.startsWith('--- ') || line.startsWith('+++ ')) {
        inHunk = false;
      } else if (line.startsWith('+') || line.startsWith('-') || line.startsWith(' ') || line === '\\ No newline at end of file') {
        hunks.push(line);
      } else {
        inHunk = false;
      }
    }
  }
  return hunks.join('\n');
}

// Text rules must leave embedded blocks on their own lines in source order,
// including repeated occurrences. Check before intentional budget omissions.
export function keepsJsonBlocks(candidate, blocks) {
  const framed = '\n' + candidate + '\n';
  let cursor = 0;
  for (const block of blocks) {
    const index = framed.indexOf('\n' + block + '\n', cursor);
    if (index < 0) return false;
    cursor = index + block.length + 1;
  }
  return true;
}

export function enforcePostGuards(rawText, candidateText, { isDiff = false, mustStayValidJson = false, hadRules = false, allowDiffBudget = false, allowExpansion = false, allowJsonValueRedaction = false, allowDiffRedaction = false } = {}) {
  if (!hadRules || candidateText === rawText) {
    return { ok: false, text: rawText, reason: 'unchanged' };
  }
  // Never expand output beyond original length (unless Privacy Shield explicitly redacted/warned)
  if (!allowExpansion && candidateText.length >= rawText.length) {
    return { ok: false, text: rawText, reason: 'non-shrinking' };
  }
  // json-compact in either mode must preserve every token, including duplicate keys.
  if (mustStayValidJson) {
    try {
      JSON.parse(candidateText);
    } catch {
      return { ok: false, text: rawText, reason: 'json-broken' };
    }
    if (!allowJsonValueRedaction && stripJsonWhitespace(rawText) !== stripJsonWhitespace(candidateText)) {
      return { ok: false, text: rawText, reason: 'json-mutated' };
    }
  }
  // Unified diff hunks must remain byte-identical (unless diff-budget explicitly folded an oversized diff or Privacy Shield redacted a secret)
  if (isDiff && !allowDiffRedaction && !(allowDiffBudget && DIFF_PREVIEW_RE.test(candidateText))) {
    const rawHunks = extractDiffHunks(rawText);
    if (rawHunks && extractDiffHunks(candidateText) !== rawHunks) {
      return { ok: false, text: rawText, reason: 'diff-hunk-mutated' };
    }
  }
  return { ok: true, text: candidateText, reason: '' };
}
