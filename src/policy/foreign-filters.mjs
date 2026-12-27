/**
 * Detects outputs that were already filtered/spilled by `outfold` or foreign plugins
 * (e.g. `tokf`, MCP `Full output saved:`) so we preserve idempotency and never double-fold.
 */

const OUTFOLD_MARKER_RE =
  /(?:^\[diff-budget:|\[raw unavailable\]|\[full output: (?!rtk recall\b)[^\]]+\]|\[full raw JSON: [^\]]+\]|\[partial raw \([^\]]+\): [^\]]+\]|\[(?:JSON[^\n\]]*|NDJSON) -> (?:TSV|summary):|repeated from recent shell output\)|\.\.\. \(\d+ middle (?:lines|table rows) omitted)/;

// The agy-fast footer is a whole line, not a phrase in documentation. The path
// can contain spaces, brackets and Windows separators; don't span lines.
const AGY_SPILL_RE =
  /^\.\.\. \[Full output saved: (?:[a-z]:)?[\\/][^\r\n]+ \(\d+(?:\.\d+)? [KMGT]?B\); inspect with read_file\(StartLine, EndLine\) or batch_search\]$/im;
const SAVED_FILE_RE = /^Full output saved:[ \t]+(?:[^\s\\/]*[\\/]\S|\S+[ \t]*$)/im;
const RTK_RECALL_RE = /^\[full output:[ \t]+rtk recall [^\r\n\]]+\]$/im;

const FOREIGN_SPILL_RE =
  /^(?:Output truncated; full output:|full output saved to |[ \t]*\[\d+ lines? omitted by tokf\]|\[(?:token-saver|context-mode|headroom|CCR)[:\s]|\[delta:\s*\+\d+\s+-\d+\])/im;

export function detectAlreadyFiltered(text) {
  if (!text || text.length < 24) return null;
  if (OUTFOLD_MARKER_RE.test(text)) return 'outfold';
  if (AGY_SPILL_RE.test(text) || SAVED_FILE_RE.test(text) || RTK_RECALL_RE.test(text) || FOREIGN_SPILL_RE.test(text)) return 'foreign-spill';
  return null;
}

export function explainAlreadyFiltered(text) {
  if (!text || text.length < 24) return null;
  if (OUTFOLD_MARKER_RE.test(text)) return 'outfold';
  if (AGY_SPILL_RE.test(text) || SAVED_FILE_RE.test(text)) return 'agy-spill';
  if (RTK_RECALL_RE.test(text)) return 'rtk-recall';
  if (FOREIGN_SPILL_RE.test(text)) return 'foreign-spill';
  return null;
}

function splitTrailingFooter(text, lineRe, minLen) {
  if (!text || text.length < minLen) return null;
  const trailingNewline = text.endsWith('\r\n') ? '\r\n' : (text.endsWith('\n') ? '\n' : '');
  const trimmedEnd = text.replace(/(?:\r?\n)+$/, '');
  const lastNl = trimmedEnd.lastIndexOf('\n');
  if (lastNl < 0) return null;
  const footer = trimmedEnd.slice(lastNl + 1).replace(/\r$/, '');
  if (!lineRe.test(footer)) return null;
  const body = trimmedEnd.slice(0, lastNl + 1);
  if (!body.trim()) return null;
  return { body, footer, trailingNewline };
}

/**
 * Splits a trailing `agy-fast` spill footer (`... [Full output saved: <path> ...]`)
 * so `smart` mode can structurally compress the raw preview body above it while
 * preserving the footer path byte-for-byte and never creating a duplicate raw-cache file.
 */
export function splitAgySpillFooter(text) {
  return splitTrailingFooter(text, AGY_SPILL_RE, 64);
}

/**
 * Splits a trailing RTK recall footer (`[full output: rtk recall <id>]`)
 * so `smart` mode can compress the body above it while preserving the recall link verbatim.
 */
export function splitRtkRecallFooter(text) {
  return splitTrailingFooter(text, RTK_RECALL_RE, 48);
}

// Keep the existing import path. Only shell policy knows command positions.
export { isAlreadyWrappedCommand } from './shell-policy.mjs';
