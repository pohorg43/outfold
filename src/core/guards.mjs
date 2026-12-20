/**
 * Phase 4: Post-transformation invariant guards.
 * Enforces non-expansion, JSON validity (when required), and diff hunk preservation.
 */

export function extractDiffHunks(text) {
  const hunks = [];
  let inHunk = false;
  for (const line of text.split('\n')) {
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

export function enforcePostGuards(rawText, candidateText, { isDiff = false, mustStayValidJson = false, hadRules = false, allowDiffBudget = false } = {}) {
  if (!hadRules || candidateText === rawText) {
    return { ok: false, text: rawText, reason: 'unchanged' };
  }
  // Never expand output beyond original length
  if (candidateText.length >= rawText.length) {
    return { ok: false, text: rawText, reason: 'non-shrinking' };
  }
  // Pure JSON in lossless mode must stay valid JSON
  if (mustStayValidJson) {
    try {
      JSON.parse(candidateText);
    } catch {
      return { ok: false, text: rawText, reason: 'json-broken' };
    }
  }
  // Unified diff hunks must remain byte-identical (unless diff-budget explicitly folded an oversized diff)
  if (isDiff && !allowDiffBudget) {
    const rawHunks = extractDiffHunks(rawText);
    if (rawHunks && extractDiffHunks(candidateText) !== rawHunks) {
      return { ok: false, text: rawText, reason: 'diff-hunk-mutated' };
    }
  }
  return { ok: true, text: candidateText, reason: '' };
}
