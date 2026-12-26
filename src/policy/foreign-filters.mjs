/**
 * Detects outputs that were already filtered/spilled by `outfold` or foreign plugins
 * (e.g. `tokf`, MCP `Full output saved:`) so we preserve idempotency and never double-fold.
 */

const OUTFOLD_MARKER_RE =
  /(?:^\[diff-budget:|\[raw unavailable\]|\[full output: [^\]]+\]|\[full raw JSON: [^\]]+\]|\[partial raw \([^\]]+\): [^\]]+\]|\[(?:JSON[^\n\]]*|NDJSON) -> (?:TSV|summary):|repeated from recent shell output\)|\.\.\. \(\d+ middle (?:lines|table rows) omitted)/;

// The agy-fast footer is a whole line, not a phrase in documentation. The path
// can contain spaces, brackets and Windows separators; don't span lines.
const AGY_SPILL_RE =
  /^\.\.\. \[Full output saved: (?:[a-z]:)?[\\/][^\r\n]+ \(\d+(?:\.\d+)? [KMGT]?B\); inspect with read_file\(StartLine, EndLine\) or batch_search\]$/im;
const SAVED_FILE_RE = /^Full output saved:[ \t]+(?:[^\s\\/]*[\\/]\S|\S+[ \t]*$)/im;

const FOREIGN_SPILL_RE =
  /^(?:Output truncated; full output:|full output saved to |[ \t]*\[\d+ lines? omitted by tokf\]|\[(?:token-saver|context-mode|headroom|CCR)[:\s]|\[delta:\s*\+\d+\s+-\d+\])/im;

export function detectAlreadyFiltered(text) {
  if (!text || text.length < 24) return null;
  if (OUTFOLD_MARKER_RE.test(text)) return 'outfold';
  if (AGY_SPILL_RE.test(text) || SAVED_FILE_RE.test(text) || FOREIGN_SPILL_RE.test(text)) return 'foreign-spill';
  return null;
}

export function explainAlreadyFiltered(text) {
  if (!text || text.length < 24) return null;
  if (OUTFOLD_MARKER_RE.test(text)) return 'outfold';
  if (AGY_SPILL_RE.test(text) || SAVED_FILE_RE.test(text)) return 'agy-spill';
  if (FOREIGN_SPILL_RE.test(text)) return 'foreign-spill';
  return null;
}

// Keep the existing import path. Only shell policy knows command positions.
export { isAlreadyWrappedCommand } from './shell-policy.mjs';
