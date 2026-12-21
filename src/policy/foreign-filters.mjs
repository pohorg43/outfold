/**
 * Detects outputs that were already filtered/spilled by `outfold` or foreign plugins
 * (e.g. `tokf`, MCP `Full output saved:`) so we preserve idempotency and never double-fold.
 */

const OUTFOLD_MARKER_RE =
  /(?:\[full output: [^\]]+\]|\[full raw JSON: [^\]]+\]|\[partial raw \([^\]]+\): [^\]]+\]|\[(?:JSON[^\n\]]*|NDJSON) -> (?:TSV|summary):|repeated from recent shell output\)|\.\.\. \(\d+ middle (?:lines|table rows) omitted)/;

const FOREIGN_SPILL_RE =
  /(?:^|\n)(?:Full output saved:|Output truncated; full output:|full output saved to |\s*\[\d+ lines? omitted by tokf\]|\[(?:token-saver|context-mode|headroom|CCR)[:\s]|\[delta:\s*\+\d+\s+-\d+\])/im;

export function detectAlreadyFiltered(text) {
  if (!text || text.length < 24) return null;
  if (OUTFOLD_MARKER_RE.test(text)) return 'outfold';
  if (FOREIGN_SPILL_RE.test(text)) return 'foreign-spill';
  return null;
}

export function isAlreadyWrappedCommand(cmd) {
  if (!cmd) return false;
  return /(?:^|[\s|&;("'])(?:outfold\b|outfold[\\/]runtime|tokf\s+run\b|token-saver\s+run\b|claude-codex-token-saver\b)/i.test(cmd);
}
