/**
 * Pure, zero-IO structural line normalizer & 64-bit FNV-1a template hasher.
 * Preserves semantic status keywords and punctuation while collapsing variable
 * tokens (timestamps, UUIDs, URLs, paths, hex/hashes, versions, numbers, long IDs).
 */

const PREFIX_GROUP_HDR_RE = /^\[prefix \((\d+) lines\) \| (.+)\]$/;
const DIVIDER_ONLY_RE = /^\s*[-=_*─═]{4,}\s*$/;
const OUTFOLD_SYNTHETIC_LINE_RE =
  /^(?:\s*\.\.\.\s*\(|\[(?:records |NDJSON|JSON|XML|prefix|csv-dict|tsv-dict|git-log|logcat|iso-log|syslog|access-log|numeric-template|ls:|diff-budget|full output|full raw|partial raw|raw cache|\$[PUSVC]))/;
const TSV_HDR_MARKER_RE = /^\[(?:NDJSON|JSON[^\n\]]*|XML[^\n\]]*) -> TSV:/;

const LEADING_TS_RE =
  /^(?:\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?|\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d{3}|\d{2}:\d{2}:\d{2}(?:[.,]\d+)?|[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2})\s+/;

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const URL_RE = /\bhttps?:\/\/[^\s"'<>)\]]+/gi;
const WIN_PATH_RE = /(?:[A-Za-z]:\\|\\\\[^\s\\]+\\)(?:[^\s"'<>|:;,)\]]+\\)*[^\s"'<>|:;,)\]]*/g;
const POSIX_PATH_RE = /(?:^|(?<=[\s(\["'=,]))(?:\.{0,2}\/|~\/|[A-Za-z0-9_@.-]+\/)(?:[A-Za-z0-9_@.+$-]+\/)+[A-Za-z0-9_@.+$-]+|(?:^|(?<=[\s(\["'=,]))(?:[A-Za-z0-9_@.-]+\/)[A-Za-z0-9_@.-]+\.[A-Za-z0-9]{1,8}\b/g;
const IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g;
const VER_RE = /\bv?\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?\b/g;
const HEX_PREFIX_RE = /\b0[xX][0-9a-fA-F]{2,}\b/g;
const LONG_HEX_RE = /\b(?=[0-9a-f]*\d)[0-9a-f]{7,}\b/gi;
const QUOTED_VAR_RE = /(["'])([^"'\n]{16,}|[^"'\n]*(?:[\\/]|(?:\d{2,}))[^"'\n]*)\1/g;
const SCOPED_SYM_RE = /\b[A-Za-z_][A-Za-z0-9_-]*(?:::[A-Za-z0-9_<>-]+)+|\b(?:[a-z][a-z0-9_-]*\.){2,}[A-Za-z0-9_$<>-]+\b|@[a-z0-9_-]+\/[a-z0-9_.-]+/g;
const FILE_BASENAME_RE = /\b[A-Za-z0-9_.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|kt|cs|cpp|cc|cxx|c|h|hpp|rb|php|swift|dart|vue|svelte|json|yaml|yml|toml|xml|html|css|scss|md|sql|sh|ps1|bat|cmd|log|txt|lock|jar|whl|tgz|gz|zip|exe|dll|so|dylib)\b/gi;
const LONG_ID_RE = /\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{12,}\b/g;
const STATUS_CODE_KEEP_RE = /\b(status|code|rc|exit|http)(\s*[:=]\s*|\s+)([1-5]\d{2}|0|[1-9]\d?)\b/gi;
const NUM_UNIT_RE = /\d+(?:\.\d+)?(?:ns|us|µs|ms|s|m|h|b|kb|mb|gb|tb|kib|mib|gib|%)?/gi;

/**
 * Normalizes a log/CLI line into a compact structural template.
 * Returns empty string for synthetic markers, dividers, or lines too short to classify.
 */
export function normalizeLineTemplate(raw) {
  if (typeof raw !== 'string' || raw.length < 6) return '';
  if (DIVIDER_ONLY_RE.test(raw) || OUTFOLD_SYNTHETIC_LINE_RE.test(raw)) return '';

  let s = raw.trim();
  if (s.length < 6) return '';
  if (s.length > 240) s = s.slice(0, 240);

  s = s.replace(LEADING_TS_RE, '');
  s = s.replace(UUID_RE, '<UUID>');
  s = s.replace(URL_RE, '<URL>');
  s = s.replace(WIN_PATH_RE, '<PATH>');
  s = s.replace(POSIX_PATH_RE, '<PATH>');
  s = s.replace(IPV4_RE, '<IP>');
  s = s.replace(VER_RE, '<VER>');
  s = s.replace(HEX_PREFIX_RE, '<HEX>');
  s = s.replace(LONG_HEX_RE, '<HEX>');
  s = s.replace(QUOTED_VAR_RE, '$1<STR>$1');
  s = s.replace(SCOPED_SYM_RE, '<SYM>');
  s = s.replace(FILE_BASENAME_RE, '<FILE>');
  s = s.replace(LONG_ID_RE, '<ID>');

  // Preserve semantic status/exit codes (e.g. status=200 vs status=503) across number collapsing.
  const keptCodes = [];
  s = s.replace(STATUS_CODE_KEEP_RE, (m, k, sep, val) => {
    const idx = keptCodes.length;
    keptCodes.push(`${k}${sep}${val}`);
    return `\x01C${idx}\x02`;
  });
  s = s.replace(NUM_UNIT_RE, '#');
  if (keptCodes.length) {
    s = s.replace(/\x01C#\x02/g, () => keptCodes.shift() || '#');
  }
  s = s.toLowerCase().replace(/\s+/g, ' ').trim();

  // Collapse trivial identifier-only noise after common build verbs (`Compiling foo <VER>`).
  s = s.replace(/^(compiling|checking|building|downloading|unpacking|installing|removing|fetching|running|testing|linking|packaging|verifying|publishing|creating|updating|deleting)\s+[a-z0-9_@.-]+(?=\s|$)/, '$1 <PKG>');

  return s.length >= 6 ? s : '';
}

/**
 * Fast, deterministic 64-bit hash (two independent 32-bit FNV-1a lanes, zero BigInt alloc).
 * Returns a 16-char lowercase hex string.
 */
export function hashTemplate64(template) {
  let h1 = 0x811c9dc5;
  let h2 = 0x050c5d1f;
  for (let i = 0; i < template.length; i++) {
    const c = template.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c ^ (i & 0xff);
    h2 = Math.imul(h2, 0x01000193);
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

/**
 * Computes active `[prefix (N lines) | ...]` state entering `allLines[start]`,
 * so middle slices that split an ongoing prefix-group still reconstruct full lines.
 */
export function resolvePrefixStateAt(allLines, start) {
  let prefix = '';
  let remain = 0;
  const end = Math.min(Array.isArray(allLines) ? allLines.length : 0, Math.max(0, start));
  for (let i = 0; i < end; i++) {
    const raw = allLines[i];
    if (!raw) continue;
    const pm = raw.match(PREFIX_GROUP_HDR_RE);
    if (pm) {
      remain = Number(pm[1]) || 0;
      prefix = pm[2];
    } else if (remain > 0) {
      remain--;
    }
  }
  return { initialPrefix: prefix, initialRemain: remain };
}

/**
 * Extracts normalized templates, 64-bit hashes, and reconstructed full lines for a slice,
 * restoring `[prefix (N lines) | ...]` headers even when the group began before the slice.
 */
export function extractLineTemplates(lines, { initialPrefix = '', initialRemain = 0 } = {}) {
  const n = Array.isArray(lines) ? lines.length : 0;
  const templates = new Array(n).fill('');
  const hashes = new Array(n).fill('');
  const reconstructed = new Array(n).fill('');
  let prefixRemain = initialRemain;
  let activePrefix = initialPrefix;

  for (let i = 0; i < n; i++) {
    const raw = lines[i];
    if (!raw) continue;
    const pm = raw.match(PREFIX_GROUP_HDR_RE);
    if (pm) {
      prefixRemain = Number(pm[1]) || 0;
      activePrefix = pm[2];
      reconstructed[i] = raw;
      continue;
    }
    let effective = raw;
    if (prefixRemain > 0) {
      prefixRemain--;
      if (raw.startsWith('  ')) effective = activePrefix + raw.slice(2);
    }
    reconstructed[i] = effective;
    if (i > 0 && TSV_HDR_MARKER_RE.test(lines[i - 1])) continue;
    const tmpl = normalizeLineTemplate(effective);
    if (!tmpl) continue;
    templates[i] = tmpl;
    hashes[i] = hashTemplate64(tmpl);
  }

  return { templates, hashes, reconstructed };
}
