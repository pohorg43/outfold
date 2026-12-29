/**
 * Category: budgets (5 context budget, middle-fold, blob & array-RLE rules). Pure zero-IO.
 */

import { diagnosticPreview, safePrefixEnd } from './terminal.mjs';
import { foldDiffHeaders } from './paths-dicts.mjs';
import { extractLineTemplates, resolvePrefixStateAt } from './line-template.mjs';
import { tableErrorRows } from './table-diagnostics.mjs';

export function rleRepeatedArrayLiterals(lines, rules) {
  // Compresses runs of >=12 identical primitive literals (e.g. "0, 0, 0, ..." / "None, None, ...")
  // AND >=8 repeated JVM/Kotlin/TS parameter type tokens (e.g. `javap` Kotlin data-class `copy(long, long, ...)`).
  const VAL_RUN_RE = /\b(0x[0-9a-fA-F]+|-?\d+|None|null|True|False|true|false)(?:,\s*\1){11,}\b/g;
  const TYPE_RUN_RE = /\b(long|int|short|byte|boolean|float|double|char|string|any|unknown|java\.lang\.Object|java\.lang\.String)(?:,\s*\1){7,}\b/g;
  return lines.map((line) => {
    if (line.length < 32 || !line.includes(',') || /"[^"]+"\s*:/.test(line)) return line;
    let next = line.replace(VAL_RUN_RE, (match, token) => {
      const count = match.split(',').length;
      rules.add('array-rle');
      return `${token} ×${count}`;
    });
    next = next.replace(TYPE_RUN_RE, (match, token) => {
      const count = match.split(',').length;
      rules.add('array-rle');
      return `${token} ×${count}`;
    });
    return next;
  });
}

/**
 * SMART: Enforces both line-count (>220 lines -> 90 head + 70 tail) AND character-budget
 * (default <=9200 chars, safely below Antigravity's ~10KB tool truncation cliff) while keeping
 * both head context and critical tail summary lines intact.
 */
function extractRtkRecalls(linesSlice) {
  const hashes = [];
  const seen = new Set();
  for (const l of linesSlice) {
    if (!l.includes('rtk recall')) continue;
    for (const m of l.matchAll(/\brtk\s+recall\s+([0-9a-f]{8,})\b/gi)) {
      const h = m[1];
      if (!seen.has(h)) {
        seen.add(h);
        hashes.push(h);
        if (hashes.length >= 6) return hashes;
      }
    }
  }
  return hashes;
}

function appendRtkRecallNote(marker, middleSlice) {
  const hashes = extractRtkRecalls(middleSlice);
  if (!hashes.length) return marker;
  const note = ` | rtk recall: ${hashes.join(', ')}`;
  return marker.endsWith(')') ? `${marker.slice(0, -1)}${note})` : `${marker}${note}`;
}

function extractLogcatAliasLabels(effLines) {
  const map = new Map();
  const limit = Math.min(5, effLines.length);
  for (let i = 0; i < limit; i++) {
    const l = effLines[i];
    if (!l || (!l.startsWith('[logcat @:') && !l.startsWith('[iso-log @:'))) continue;
    const prefix = l.startsWith('[logcat @:') ? '[logcat @:' : '[iso-log @:';
    const body = l.slice(prefix.length, l.endsWith(']') ? -1 : undefined).trim();
    const parts = body.split(/\s+/);
    for (const p of parts) {
      const eq = p.indexOf('=');
      if (eq <= 1) continue;
      const alias = p.slice(0, eq);
      let val = p.slice(eq + 1);
      // Extract human-readable tag from `pid/tid/Tag`, `tid/Tag`, or `Tag(pid)`
      const slash = val.lastIndexOf('/');
      if (slash !== -1) val = val.slice(slash + 1);
      const paren = val.indexOf('(');
      if (paren > 0) val = val.slice(0, paren);
      if (val) map.set(alias, val);
    }
    break;
  }
  return map;
}

/**
 * Builds a compact, strictly neutral table-of-contents (1–2 lines) for omitted middle lines
 * when `foldMiddleToBudget` collapses large Android `logcat` or `dumpsys` outputs.
 * Never filters or hides V/D/I vs W/E/F — reports objective level counts & top tags/sections
 * so the model knows what exists in the omitted range and can query the raw recall file accurately.
 */
function buildOmittedMiddleIndex(midLines, effLines, startLineOffset = 0) {
  if (!midLines || midLines.length < 30) return [];

  const LOGCAT_IDX_RE =
    /^\s*(?:(?:\d+[:-]\s*)?)(?:(?:(?:\d{2}-\d{2}\s+)?((?:\d{2}:\d{2}:)?\d{2}\.\d{3})\s+(?:(?:\d+\s+){0,2})?)?([VDIWEFA])(?:\/|\s+)(@\d+|[^:(\n]{1,48})(?:\(\s*\d+\))?:)/;

  // Quick check on 30 sampled lines across midLines
  const sampleStep = Math.max(1, Math.floor(midLines.length / 30));
  let logcatSampleHits = 0;
  let sampleTotal = 0;
  for (let i = 0; i < midLines.length && sampleTotal < 30; i += sampleStep) {
    const l = midLines[i];
    if (!l || l.startsWith('--------- ')) continue;
    sampleTotal++;
    if (LOGCAT_IDX_RE.test(l)) logcatSampleHits++;
  }

  if (sampleTotal >= 8 && logcatSampleHits >= sampleTotal * 0.4) {
    const aliasLabels = extractLogcatAliasLabels(effLines);
    const lvlCounts = { V: 0, D: 0, I: 0, W: 0, E: 0, F: 0, A: 0 };
    const tagCounts = new Map();
    const efTagCounts = new Map();
    let firstTs = '';
    let lastTs = '';
    let matched = 0;

    for (let i = 0; i < midLines.length; i++) {
      const m = midLines[i].match(LOGCAT_IDX_RE);
      if (!m) continue;
      matched++;
      const tsStr = m[1] || '';
      if (tsStr) {
        if (!firstTs) firstTs = tsStr;
        lastTs = tsStr;
      }
      const lvl = m[2];
      if (lvl in lvlCounts) lvlCounts[lvl]++;
      const rawTag = m[3].trim();
      const tag = rawTag.startsWith('@') ? aliasLabels.get(rawTag) || rawTag : rawTag;
      tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);
      if (lvl === 'E' || lvl === 'F' || lvl === 'A') {
        efTagCounts.set(tag, (efTagCounts.get(tag) || 0) + 1);
      }
    }

    if (matched >= 20) {
      const lvlSummary = ['V', 'D', 'I', 'W', 'E', 'F', 'A']
        .filter((k) => lvlCounts[k] > 0)
        .map((k) => `${k}:${lvlCounts[k]}`)
        .join(' ');
      const tsSpan = firstTs && lastTs && firstTs !== lastTs ? `${firstTs}..${lastTs} | ` : '';
      const sortedTags = [...tagCounts.entries()].sort((a, b) => b[1] - a[1]);
      const topTags = sortedTags
        .slice(0, 8)
        .map(([t, c]) => `${t}(${c})`)
        .join(', ');
      const topTagSet = new Set(sortedTags.slice(0, 8).map(([t]) => t));
      const efExtra = [...efTagCounts.entries()]
        .sort((a, b) => b[1] - a[1])
        .filter(([t]) => !topTagSet.has(t))
        .slice(0, 5)
        .map(([t, c]) => `${t}(${c})`)
        .join(', ');

      const line1 = `  [omitted logcat index: ${tsSpan}${lvlSummary}]`;
      const line2 = `  [omitted tags: ${topTags}${efExtra ? ` | E/F tags: ${efExtra}` : ''}]`;
      return [line1, line2];
    }
  }

  // Neutral ISO/loguru structured log index (same zero-bias TOC as logcat)
  const ISOLOG_IDX_RE =
    /^(?:(?:\d{4}-\d{2}-\d{2}[T ])?((?:\d{2}:\d{2}:)?\d{2}(?:[.,]\d{1,6})?)(?:\s*[+-]\d{2}:?\d{2}|Z)?\s+)(?:\|\s*)?([A-Z]{4,8})(?:\s*\|\s*|\s+)(@\d+|[^\s|]{3,128})(?:\s*[-:|])/;
  let isoHits = 0;
  let isoSampled = 0;
  for (let i = 0; i < midLines.length && isoSampled < 30; i += sampleStep) {
    const l = midLines[i];
    if (!l || l.length < 16) continue;
    isoSampled++;
    if (ISOLOG_IDX_RE.test(l)) isoHits++;
  }
  if (isoSampled >= 8 && isoHits >= isoSampled * 0.4) {
    const aliasLabels = extractLogcatAliasLabels(effLines);
    const lvlCounts = new Map();
    const srcCounts = new Map();
    let firstTs = '';
    let lastTs = '';
    let matched = 0;
    for (let i = 0; i < midLines.length; i++) {
      const m = midLines[i].match(ISOLOG_IDX_RE);
      if (!m) continue;
      matched++;
      const tsStr = m[1] || '';
      if (tsStr) {
        if (!firstTs) firstTs = tsStr;
        lastTs = tsStr;
      }
      lvlCounts.set(m[2], (lvlCounts.get(m[2]) || 0) + 1);
      const rawSrc = m[3].trim();
      const src = rawSrc.startsWith('@') ? aliasLabels.get(rawSrc) || rawSrc : rawSrc;
      srcCounts.set(src, (srcCounts.get(src) || 0) + 1);
    }
    if (matched >= 20) {
      const lvlSummary = [...lvlCounts.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => `${k}:${v}`)
        .join(' ');
      const tsSpan = firstTs && lastTs && firstTs !== lastTs ? `${firstTs}..${lastTs} | ` : '';
      const topSrc = [...srcCounts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 6)
        .map(([s, c]) => `${s}(${c})`)
        .join(', ');
      return [
        `  [omitted iso-log index: ${tsSpan}${lvlSummary}]`,
        `  [omitted sources: ${topSrc}]`
      ];
    }
  }

  // Neutral section index for sectioned diagnostics (`DUMP OF SERVICE`, `[records ...]`, `Section Header:`)
  const SEC_HDR_RE = /^(?:DUMP OF SERVICE [^\n]{1,48}|(?:  )?[A-Z][A-Za-z0-9 _.-]{2,42}:\s*$|\s*\[records [^\]]{1,160}\])$/;
  const sections = [];
  for (let i = 0; i < midLines.length && sections.length < 8; i++) {
    const l = midLines[i];
    if (l.length > 180 || l.length < 5) continue;
    const lastCh = l.charCodeAt(l.length - 1);
    if (lastCh !== 58 && lastCh !== 93 && !l.startsWith('DUMP ')) continue; // ':' | ']' | 'DUMP '
    if (SEC_HDR_RE.test(l)) {
      const trimmed = l.trim();
      const label = trimmed.slice(0, safePrefixEnd(trimmed, 56));
      sections.push(`${label} (L${startLineOffset + i + 1})`);
    }
  }
  if (sections.length >= 2) {
    return [`  [omitted sections: ${sections.join(', ')}]`];
  }
  return [];
}

// Broad multi-ecosystem diagnostic patterns (Kotlin/CLI `e:`/`[E]`, Android logcat `E/Tag:`,
// npm/pnpm/yarn `ERR!`, ISO/JSON/kv levels, Rust/TS/CS/MSB/Clang/GCC/CMake/Make/Ninja,
// Gradle/JVM/Python/Node/C++ crashes & sanitizers, POSIX errno, network/K8s, non-zero exit codes).
const OMITTED_ERROR_PATTERNS = [
  /^\s*(?:[eE]:\s|[EF]\/[^\s:]{1,48}:|\[(?:E|e|ERR|ERROR|FATAL|CRIT|CRITICAL|FAIL|FAILED)\](?:\s|:|$)|\[\s*FAILED\s*\]|(?:npm|pnpm|yarn)?\s*ERR!|(?:ERROR|FATAL|CRITICAL|SEVERE|PANIC|QFATAL|FAIL!|FAIL|FAILED|✖|✗|✘|--- FAIL:|not ok \d+)\b|(?:(?:\d{2}-\d{2}\s+)?(?:\d{2}:\d{2}:)?\d{2}\.\d{3}\s+(?:\d+\s+){0,2}[EFA](?:\/|\s)))/,
  /(?:^|\s)(?:(?:\d{4}-\d{2}-\d{2}[T ])?(?:\d{2}:\d{2}:)?\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?\s+(?:\|\s*)?\[?(?:ERROR|FATAL|CRITICAL|SEVERE|PANIC|ERR)\]?(?:\s|:)|(?:ERROR|FATAL|CRITICAL|SEVERE|PANIC|QFATAL):\s|:\s+(?:ERROR|FATAL|CRITICAL|SEVERE|PANIC)\s|(?:ОШИБКА|ФАТАЛЬНО):\s|:\d+:\s+Failure\b)/,
  /(?:^|\s)(?:level|lvl|severity)=(?:"|')?(?:error|err|fatal|critical|panic)(?:"|')?(?:\s|$)|"(?:level|severity)"\s*:\s*"(?:error|err|fatal|critical|panic)"/i,
  /(?:^|\s)(?:error(?:\[[A-Z0-9]+\])?:|error\s+(?:TS|CS|MSB|LNK|C)\d+:|fatal(?:\s+error)?:|ld:\s+error:|CMake Error\b|make(?:\[\d+\])?:\s+\*\*\*|ninja:\s+build stopped|BUILD FAILED|FAILURE:|Caused by:)/,
  /\b(?:undefined reference to|multiple definition of|unresolved external symbol|Cannot find module|Module not found|Failed to compile|Compilation failed)\b/,
  /\b(?:Traceback \(most recent call last\)|FATAL EXCEPTION|Unhandled(?:Promise)?Rejection|panicked at|Out of memory:|OOMKilled|Segmentation fault|Bus error|Aborted \(core dumped\)|stack smashing detected|(?:Address|UndefinedBehavior|Thread)Sanitizer|SIGSEGV|SIGABRT|SIGBUS|SIGILL|SIGFPE|SIGKILL)\b/,
  /\b(?:Assertion|Type|Reference|Syntax|ModuleNotFound|Import|Runtime|NullPointer|IllegalState|IllegalArgument|IO|EOF|OS|FileNotFound|Permission|Timeout|Value|Key|Index|Attribute|ZeroDivision|Overflow|Memory|Security|ClassNotFound|NoClassDefFound|NoSuchMethod|UnsupportedOperation|ConcurrentModification|OutOfMemory|StackOverflow)E(?:rror|xception)\b/,
  /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EADDRINUSE|EACCES|EPERM|ENOSPC|ENOMEM|EMFILE|EPIPE|CrashLoopBackOff|ImagePullBackOff|ErrImagePull|CreateContainerConfigError)\b/,
  /(?:Permission denied|Operation not permitted|No such file or directory|Command not found|cannot open shared object|symbol lookup error|Exec format error|No space left on device|Read-only file system|Too many open files|connection refused|connection reset by peer|certificate verify failed|SSL handshake failed)/i,
  /(?:exited with code|exit status|exit code|returned non-zero exit status)\s+[1-9]\d*\b/i
];

const OMITTED_WARN_PATTERNS = [
  /^\s*(?:[wW]:\s|W\/[^\s:]{1,48}:|\[(?:W|w|WARN|WARNING)\](?:\s|:|$)|(?:npm|pnpm|yarn)?\s*WARN\b)/,
  /(?:^|\s)(?:warning(?:\[[A-Z0-9]+\])?:|warning\s+(?:TS|CS|MSB)\d+:|WARN(?:ING)?\b|DeprecationWarning\b)/,
  /(?:^|\s)(?:level|lvl|severity)=(?:"|')?(?:warn|warning)(?:"|')?(?:\s|$)|"(?:level|severity)"\s*:\s*"(?:warn|warning)"/i
];

function errorOffset(line) {
  for (const pattern of OMITTED_ERROR_PATTERNS) {
    const index = line.search(pattern);
    if (index >= 0) return index;
  }
  return -1;
}

function matchesOmittedWarn(line) {
  for (let i = 0; i < OMITTED_WARN_PATTERNS.length; i++) {
    if (OMITTED_WARN_PATTERNS[i].test(line)) return true;
  }
  return false;
}

const NESTED_QUANT_RE = /(?:\+|\*|\{\d+,?\d*\})\s*\)\s*(?:\+|\*|\{)/;

export function compileUserPatterns(list = []) {
  if (!Array.isArray(list) || !list.length) return [];
  const out = [];
  for (const raw of list) {
    if (out.length >= 32) break;
    const s = String(raw || '').trim();
    if (!s || s.length > 200) continue;
    const rm = s.match(/^\/(.+)\/([a-z]*)$/);
    if (rm) {
      const body = rm[1];
      if (NESTED_QUANT_RE.test(body)) continue;
      const flags = rm[2].replace(/[gy]/g, '');
      try {
        out.push({ type: 'regex', re: new RegExp(body, flags) });
      } catch {}
    } else {
      out.push({ type: 'literal', needle: s.toLowerCase() });
    }
  }
  return out;
}

function patternOffset(compiled, line, lowerLine) {
  for (const p of compiled) {
    const index = p.type === 'literal' ? lowerLine.indexOf(p.needle) : line.search(p.re);
    if (index >= 0) return index;
  }
  return -1;
}

// Don't let an earlier long-line fold remove the evidence before the budget scan.
export function isDiagnosticLine(line, patterns) {
  if (errorOffset(stripZeroJsonDiagFields(line)) >= 0 || matchesOmittedWarn(line)) return true;
  for (const list of [patterns?.error, patterns?.warn, patterns?.surface]) {
    if (list?.length && patternOffset(compileUserPatterns(list), line, line.toLowerCase()) >= 0) return true;
  }
  return false;
}

const ENCLOSING_HDR_RE =
  /^(?:> Task \S+|={3,}\s*\S|#{1,4}\s+\S|──+\s*\S|diff --git |Running\s+\S|FAIL\s+\S)/;

const ZERO_JSON_DIAG_RE =
  /"(?:errors?|exceptions?|warnings?|failed|failures?|timeout)"\s*:\s*(?:null|false|0|""|\[\]|\{\})/gi;

const PASSING_TEST_OK_RE =
  /^\s*(?:test[\w.-]*|runTest)(?:\s+\([^()]*\))?\s+\.\.\.\s+ok\s*$/;

const NUM_TOKEN_RE =
  /[+-]?(?:0[xX][0-9a-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;

const DIVIDER_ONLY_RE = /^\s*[-=_*─═]{4,}\s*$/;

const OUTFOLD_SYNTHETIC_LINE_RE =
  /^(?:\s*\.\.\.\s*\(|\[(?:records |NDJSON|JSON|XML|prefix|csv-dict|tsv-dict|git-log|logcat|iso-log|syslog|access-log|numeric-template|ls:|diff-budget|full output|full raw|partial raw|raw cache|\$[PUSVC]))/;

const PREFIX_GROUP_HDR_RE = /^\[prefix \((\d+) lines\) \| (.+)\]$/;

const LEADING_TS_RE =
  /^(?:\d{4}-\d{2}-\d{2}[T ])?\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?\s+/;

function stripZeroJsonDiagFields(line) {
  if (!line || !line.includes(':')) return line;
  return line.replace(ZERO_JSON_DIAG_RE, (m) => ' '.repeat(m.length));
}

function extractNumericShape(line, maxNums = 8) {
  if (!line || line.length > 512 || !/\d/.test(line)) return null;
  const nums = [];
  const parts = [];
  let prev = 0;
  NUM_TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = NUM_TOKEN_RE.exec(line)) !== null) {
    if (nums.length >= maxNums) return null;
    let start = m.index;
    const tok = m[0];
    if ((tok[0] === '+' || tok[0] === '-') && start > 0 && /[A-Za-z0-9._]/.test(line[start - 1])) {
      start += 1;
    }
    const val = line.slice(start, m.index + tok.length);
    if (val.startsWith('0x') || val.startsWith('0X') || val.startsWith('+0x') || val.startsWith('-0x')) return null;
    parts.push(line.slice(prev, start));
    nums.push(val);
    prev = m.index + tok.length;
  }
  if (nums.length === 0) return null;
  parts.push(line.slice(prev));
  return { shape: parts.join('#'), nums };
}

function findNumericOutliers(midLines) {
  if (!midLines || midLines.length < 16) return [];
  const groups = new Map();
  let prefixRemain = 0;
  let activePrefix = '';
  for (let i = 0; i < midLines.length; i++) {
    const raw = midLines[i];
    if (!raw) continue;
    const pm = raw.match(PREFIX_GROUP_HDR_RE);
    if (pm) {
      prefixRemain = Number(pm[1]) || 0;
      activePrefix = pm[2];
      continue;
    }
    let effective = raw;
    if (prefixRemain > 0) {
      prefixRemain--;
      if (raw.startsWith('  ')) effective = activePrefix + raw.slice(2);
    }
    if (OUTFOLD_SYNTHETIC_LINE_RE.test(effective)) continue;
    effective = effective.trimStart().replace(LEADING_TS_RE, '');
    const ext = extractNumericShape(effective, 8);
    if (!ext) continue;
    let g = groups.get(ext.shape);
    if (!g) {
      g = [];
      groups.set(ext.shape, g);
    }
    g.push({ i, nums: ext.nums });
  }
  const scores = new Map();
  for (const g of groups.values()) {
    const n = g.length;
    if (n < 12) continue;
    const cols = g[0].nums.length;
    for (let k = 0; k < cols; k++) {
      const vals = [];
      let valid = true;
      for (let r = 0; r < n; r++) {
        const v = Number(g[r].nums[k]);
        if (!Number.isFinite(v)) {
          valid = false;
          break;
        }
        vals.push(v);
      }
      if (!valid) continue;
      const sorted = [...vals].sort((a, b) => a - b);
      const q1 = sorted[Math.floor(n / 4)];
      const q3 = sorted[Math.floor((3 * n) / 4)];
      const iqr = q3 - q1;
      if (iqr === 0) {
        let devCount = 0;
        for (let r = 0; r < n; r++) {
          if (vals[r] !== q1) devCount++;
        }
        if (devCount === 0 || devCount > Math.max(2, Math.floor(n * 0.15))) continue;
        for (let r = 0; r < n; r++) {
          if (vals[r] !== q1) {
            const idx = g[r].i;
            const cur = scores.get(idx) || 0;
            if (4 > cur) scores.set(idx, 4);
          }
        }
      } else {
        for (let r = 0; r < n; r++) {
          const v = vals[r];
          const diff = Math.max(q1 - v, v - q3);
          if (diff > 3 * iqr) {
            const score = diff / iqr;
            const idx = g[r].i;
            const cur = scores.get(idx) || 0;
            if (score > cur) scores.set(idx, score);
          }
        }
      }
    }
  }
  return [...scores.entries()].sort((a, b) => b[1] - a[1]).map(([idx]) => idx);
}

const TSV_HDR_MARKER_RE = /^\[(?:NDJSON|JSON[^\n\]]*|XML[^\n\]]*) -> TSV:/;

function findRareLines(midLines) {
  if (!midLines || midLines.length < 16) return [];
  const shapes = new Array(midLines.length);
  const freqs = new Map();
  for (let i = 0; i < midLines.length; i++) {
    const raw = midLines[i];
    if (
      !raw ||
      raw.length < 6 ||
      DIVIDER_ONLY_RE.test(raw) ||
      OUTFOLD_SYNTHETIC_LINE_RE.test(raw) ||
      (i > 0 && TSV_HDR_MARKER_RE.test(midLines[i - 1]))
    ) {
      shapes[i] = '';
      continue;
    }
    const s = raw.slice(0, 120).toLowerCase().replace(/\d+/g, '#').trim();
    shapes[i] = s;
    if (s.length >= 6) freqs.set(s, (freqs.get(s) || 0) + 1);
  }
  if (freqs.size * 2 > midLines.length) return [];
  const rare = [];
  for (let i = 0; i < midLines.length; i++) {
    const s = shapes[i];
    if (s.length >= 6 && (freqs.get(s) || 0) <= 2) rare.push(i);
  }
  return rare;
}

const NOVEL_SIGNAL_RE =
  /(?:\b[A-Z]{3,}\b|\[[!*xX?]\]|0[xX][0-9a-fA-F]{4,}|\b5\d{2}\b|\b(?:status|code|rc|err|exit)\s*[:=]\s*[^\s,;]+|[^\x00-\x7F]{3,})/;

function findRareLinesV1(midLines, { extracted, baseline } = {}) {
  if (!midLines || midLines.length < 16) return [];
  const { templates, hashes } = extracted || extractLineTemplates(midLines);
  const freqs = new Map();
  let validCount = 0;
  for (let i = 0; i < midLines.length; i++) {
    const h = hashes[i];
    if (!h) continue;
    validCount++;
    freqs.set(h, (freqs.get(h) || 0) + 1);
  }
  if (validCount < 8 || freqs.size * 2 > validCount) return [];

  const suppressKnown = Boolean(baseline?.active && !baseline.highEntropy && baseline.knownCounts?.size);
  const candidates = [];
  for (let i = 0; i < midLines.length; i++) {
    const h = hashes[i];
    if (!h) continue;
    const freq = freqs.get(h) || 0;
    if (freq > 2) continue;
    if (suppressKnown && (baseline.knownCounts.get(h) || 0) >= 2) continue;
    const raw = (extracted?.reconstructed?.[i] || midLines[i] || '');
    const score = (NOVEL_SIGNAL_RE.test(raw) ? 2 : 0) + (freq === 1 ? 1 : 0);
    candidates.push({ idx: i, score, tmpl: templates[i] });
  }
  candidates.sort((a, b) => b.score - a.score || a.idx - b.idx);
  return candidates.map((c) => c.idx);
}

function hasKnownAnchorInEdges(allLines, head, tail, baseline) {
  if (!Array.isArray(allLines) || !baseline?.knownCounts?.size) return false;
  const n = allLines.length;
  const edgeSample = [...allLines.slice(0, Math.min(head, 40)), ...allLines.slice(Math.max(head, n - Math.min(tail, 40)))];
  if (!edgeSample.length) return false;
  const { hashes } = extractLineTemplates(edgeSample);
  for (const h of hashes) {
    if (h && baseline.knownCounts.has(h)) return true;
  }
  return false;
}

function findBaselineNovelLines(midLines, { extracted, baseline, ignored, alreadyShown, hasEdgeAnchor = false } = {}) {
  if (!midLines || midLines.length < 3) return [];
  if (!baseline?.active || baseline.highEntropy || !baseline.knownCounts?.size) return [];

  const { hashes } = extracted || extractLineTemplates(midLines);
  const uniqueAll = new Set();
  const novelGroups = new Map(); // hash -> { firstIdx, count }
  let knownLineCount = 0;

  for (let i = 0; i < midLines.length; i++) {
    const h = hashes[i];
    if (!h) continue;
    if (PASSING_TEST_OK_RE.test(midLines[i] || '')) continue;
    uniqueAll.add(h);
    if (baseline.knownCounts.has(h)) {
      knownLineCount++;
      continue;
    }
    let g = novelGroups.get(h);
    if (!g) {
      g = { firstIdx: i, count: 0 };
      novelGroups.set(h, g);
    }
    g.count++;
  }

  // Drift / argument-change guard:
  // - If ZERO lines match the historical baseline anywhere (neither in mid nor in head/tail), format changed completely.
  // - If many distinct novel templates (>=4) exceed 45% of unique templates, suppress drift noise.
  if (uniqueAll.size < 1 || novelGroups.size === 0) return [];
  if (knownLineCount === 0 && !hasEdgeAnchor) return [];
  if (novelGroups.size >= 4 && novelGroups.size / uniqueAll.size > 0.45) return [];

  const ranked = [];
  for (const g of novelGroups.values()) {
    const idx = g.firstIdx;
    if (ignored?.has(idx) || alreadyShown?.has(idx)) continue;
    const raw = extracted?.reconstructed?.[idx] || midLines[idx] || '';
    if (!raw || OUTFOLD_SYNTHETIC_LINE_RE.test(midLines[idx] || '')) continue;
    const score =
      (g.count >= 3 ? 3 : g.count === 2 ? 1 : 0) +
      (NOVEL_SIGNAL_RE.test(raw) ? 2 : 0) +
      (raw.length >= 12 && raw.length <= 200 ? 1 : 0);
    ranked.push({ idx, count: g.count, score });
  }
  ranked.sort((a, b) => b.score - a.score || a.idx - b.idx);
  return ranked;
}

function appendOmittedSummaryNote(marker, note) {
  if (!note) return marker;
  return marker.endsWith(')') ? `${marker.slice(0, -1)}; ${note})` : `${marker} (${note})`;
}

// Scan the actual gap, even for tables, small gaps or logs with a section index.
// A cluster describes proximity, not equivalence: nearby errors may be unrelated.
function summarizeAndSurfaceOmitted(mid, start, { isTable, tableRows, anomalies, patterns, room, anomalyMode = 'v0', baseline = null, prefixState = null, hasEdgeAnchor = false }) {
  const maxErrors = Math.max(0, Number(anomalies?.maxErrors ?? 5));
  const maxSpikes = Math.max(0, Number(anomalies?.maxSpikes ?? 3));
  const maxNovel = Math.max(0, Number(anomalies?.maxNovel ?? 3));
  const maxRare = Math.max(0, Number(anomalies?.maxRare ?? 3));
  const maxSurface = Math.max(0, Number(anomalies?.maxSurface ?? 5));
  const maxSurfaceChars = Math.max(0, Number(anomalies?.maxChars ?? 1600));
  const extracted = anomalyMode !== 'v0' && !isTable ? extractLineTemplates(mid, prefixState || undefined) : null;
  const displayLine = (idx) => (extracted?.reconstructed?.[idx] || mid[idx] || '');
  const userErrors = compileUserPatterns(patterns?.error);
  const userWarns = compileUserPatterns(patterns?.warn);
  const userSurface = compileUserPatterns(patterns?.surface);
  const userIgnore = compileUserPatterns(patterns?.ignore);
  const errors = new Map();
  const custom = new Map();
  const ignored = new Set();
  let warnCount = 0;
  let clusters = 0;
  let last = -Infinity;
  for (let i = 0; i < mid.length; i++) {
    const line = mid[i];
    const cell = tableRows.get(start + i);
    if (!line || (cell === undefined && PASSING_TEST_OK_RE.test(line))) continue;
    const lower = userIgnore.length || userErrors.length || userWarns.length || userSurface.length ? line.toLowerCase() : '';
    if (patternOffset(userIgnore, line, lower) >= 0) {
      ignored.add(i);
      continue;
    }
    // Only a typed status cell (or an explicit user pattern) can flag a TSV row.
    const plain = !isTable && cell === undefined;
    const scan = plain ? stripZeroJsonDiagFields(line) : '';
    let focus = plain ? errorOffset(scan) : (cell ?? -1);
    if (focus < 0) focus = patternOffset(userErrors, line, lower);
    if (focus >= 0) {
      if (i - last > 4) clusters++;
      last = i;
      errors.set(i, focus);
    } else {
      if ((plain && matchesOmittedWarn(scan)) || patternOffset(userWarns, line, lower) >= 0) warnCount++;
    }
    const requested = patternOffset(userSurface, line, lower);
    if (requested >= 0) custom.set(i, requested);
  }

  const shown = new Map();
  let used = 0;
  const push = (idx, symbol, focus = 0, priority = false, suffix = '') => {
    if (shown.has(idx) || ignored.has(idx) || !mid[idx] || used >= maxSurfaceChars) return false;
    const raw = displayLine(idx);
    const row = tableRows.has(start + idx);
    const body = row ? raw : raw.trim();
    if (!body) return false;
    const offset = row ? focus : Math.max(0, focus - (raw.length - raw.trimStart().length));
    const line = `  ${symbol} L${start + idx + 1}: ${diagnosticPreview(body, offset)}${suffix}`;
    const cost = line.length + 1;
    if (used + cost > maxSurfaceChars) return false;
    if (!priority && (used + cost > room.chars || shown.size >= room.lines)) return false;
    shown.set(idx, line);
    used += cost;
    return true;
  };

  // First and last, then distinct causes before further occurrences. Only after
  // choosing the actual errors may their headers and neighboring clues use space.
  const selected = [];
  if (maxErrors && errors.size && maxSurfaceChars) {
    const seen = new Set();
    const repeats = [];
    const first = errors.keys().next().value;
    const choose = i => {
      if (selected.length < maxErrors && push(i, '!', errors.get(i), true)) selected.push(i);
    };
    choose(first);
    if (last !== first) choose(last);
    for (const i of errors.keys()) {
      if (selected.length >= maxErrors || used >= maxSurfaceChars) break;
      const cause = mid[i].slice(errors.get(i)).trim();
      if (!shown.has(i)) {
        if (seen.has(cause)) repeats.push(i);
        else choose(i);
      }
      seen.add(cause);
    }
    for (const i of repeats) {
      if (selected.length >= maxErrors) break;
      choose(i);
    }
  }

  let surfacedCustom = 0;
  for (const [i, focus] of custom) {
    if (surfacedCustom >= maxSurface || used >= maxSurfaceChars) break;
    if (push(i, '>', focus, true)) surfacedCustom++;
  }
  const parts = [];
  if (errors.size) {
    const visible = [...shown.keys()].filter(i => errors.has(i)).length;
    const hidden = errors.size - visible;
    parts.push(`${errors.size} error hit${errors.size === 1 ? '' : 's'} (${clusters} cluster${clusters === 1 ? '' : 's'}, surfaced ${visible}, ${hidden} not shown)`);
  } else if (warnCount) parts.push('0 error hits');
  else if (!isTable) parts.push('0 error/warn hits');
  if (warnCount) parts.push(`${warnCount} warn hit${warnCount === 1 ? '' : 's'}`);
  if (surfacedCustom) parts.push(`${surfacedCustom} custom`);
  // Charge the summary before optional context, not after packing the edges.
  if (parts.length) room.chars -= appendOmittedSummaryNote('', 'pattern scan: ' + parts.join(', ')).length;

  const context = (i, symbol, suffix = '') => {
    if (!mid[i] || errors.has(i) || custom.has(i) || tableRows.has(start + i) || OUTFOLD_SYNTHETIC_LINE_RE.test(mid[i])) return false;
    return push(i, symbol, 0, false, suffix);
  };
  for (const i of selected) {
    if (tableRows.has(start + i)) continue;
    for (let h = i - 1; h >= Math.max(0, i - 40); h--) {
      if (ENCLOSING_HDR_RE.test(mid[h])) {
        context(h, '┌');
        break;
      }
    }
    // GoogleTest prints failure details 1-2 lines BEFORE `[  FAILED  ]`.
    if (/\[\s*FAILED\s*\]/.test(mid[i] || '') && mid[i - 2]?.length <= 180) context(i - 2, '│');
    context(i - 1, '│');
    if (mid[i + 1]?.length <= 180) context(i + 1, '│');
    if (mid[i + 2]?.length <= 180) context(i + 2, '│');
  }
  const secondary = (find, max, symbol, label) => {
    if (isTable || !max || used >= Math.min(room.chars, maxSurfaceChars) || shown.size >= room.lines) return;
    const reserve = `, ${max} ${label}`.length;
    room.chars -= reserve;
    let n = 0;
    for (const item of find(mid)) {
      if (n >= max || shown.size >= room.lines) break;
      const idx = typeof item === 'number' ? item : item.idx;
      const suffix = typeof item === 'object' && item.count >= 3 ? ` (×${item.count})` : '';
      if (context(idx, symbol, suffix)) n++;
    }
    if (n) parts.push(`${n} ${label}`);
    else room.chars += reserve;
  };
  secondary(findNumericOutliers, maxSpikes, '~', 'spike');
  if (anomalyMode === 'v2') {
    secondary(
      (m) => findBaselineNovelLines(m, { extracted, baseline, ignored, alreadyShown: shown, hasEdgeAnchor }),
      maxNovel,
      '+',
      'novel'
    );
  }
  const rareFinder = anomalyMode === 'v0'
    ? findRareLines
    : (m) => findRareLinesV1(m, { extracted, baseline: anomalyMode === 'v2' ? baseline : null });
  secondary(rareFinder, maxRare, '*', 'rare');
  const surfaced = [...shown.keys()].sort((a, b) => a - b).map(i => shown.get(i));
  return { note: parts.length ? `pattern scan: ${parts.join(', ')}` : '', surfaced };
}

// Reserve whole edge lines rather than slicing the result. The standard layout
// keeps its previous proportions; minima never force 70 lines into a 20-line view.
export function foldMiddleToBudget(lines, rules, {
  maxLines = 220, maxChars = 9200, makeMarker, isTable = false, anomalies, patterns,
  hadTrailingNewline = true, recallChars = 0, anomalyMode = 'v0', baseline = null
}) {
  const n = lines.length;
  if (n < 3) return null;
  const cost = list => list.reduce((sum, line) => sum + line.length + 1, 0);
  // Account one separator per line, crediting the absent final newline exactly once.
  const capacity = maxChars + (hadTrailingNewline ? 0 : 1);
  const overLines = n + (recallChars ? 1 : 0) > maxLines;
  if (!overLines && cost(lines) + recallChars <= capacity) return null;
  const tableRows = tableErrorRows(lines);
  const headCap = Number.isFinite(maxLines) ? Math.max(maxLines > 70 ? 40 : 1, Math.round(maxLines * 0.41)) : 90;
  const tailCap = Number.isFinite(maxLines) ? Math.max(maxLines > 70 ? 30 : 1, Math.round(maxLines * 0.32)) : 70;
  let head = headCap;
  let tail = tailCap;
  let adaptive = false;

  // The first and last complete records are soft minima, as is a TSV header.
  const minHead = isTable ? Math.min(n - 2, lines.findIndex(l => TSV_HDR_MARKER_RE.test(l)) + 2) : 1;
  const pack = (chars, slots) => {
    head = minHead;
    tail = 1;
    let headChars = cost(lines.slice(0, head));
    let tailChars = lines[n - 1].length + 1;
    const canAdd = () => head + tail < Math.min(n - 1, slots);
    const addTail = target => {
      while (canAdd() && tail < tailCap) {
        const next = lines[n - 1 - tail].length + 1;
        if (tailChars + next > target || tailChars + headChars + next > chars) break;
        tailChars += next;
        tail++;
      }
    };
    addTail(Math.floor(chars * 0.44));
    while (canAdd() && head < Math.min(headCap, Math.ceil(n * 0.55))) {
      const next = lines[head].length + 1;
      if (headChars + tailChars + next > chars) break;
      headChars += next;
      head++;
    }
    addTail(chars - headChars);
  };

  const edgeCost = () => cost(lines.slice(0, head)) + cost(lines.slice(n - tail));
  if (!overLines || head + tail >= n || head + tail >= maxLines || edgeCost() + makeMarker(n - head - tail).length + 1 > capacity) {
    adaptive = Number.isFinite(maxChars);
    const surface = Math.max(0, Number(anomalies?.maxChars ?? 1600));
    const reserve = n < 40 ? Math.min(320, surface) : Math.min(surface + 80, Math.floor(maxChars * 0.25));
    pack(capacity - Math.max(220, makeMarker(n).length + 1) - (isTable || !surface ? 0 : reserve), maxLines - 1);
  }

  // Re-scan the actual enlarged gap when metadata or causes displace context.
  // Never run a scan per removed line or append the index at the expense of errors.
  for (let pass = 0; ; pass++) {
    const mid = lines.slice(head, n - tail);
    const bare = appendRtkRecallNote(makeMarker(mid.length), mid);
    const room = { chars: capacity - edgeCost() - bare.length - 1, lines: maxLines - head - tail - 1 };
    const prefixState = anomalyMode !== 'v0' && !isTable ? resolvePrefixStateAt(lines, head) : null;
    const hasEdgeAnchor = anomalyMode === 'v2' && !isTable && baseline?.active && !baseline.highEntropy
      ? hasKnownAnchorInEdges(lines, head, tail, baseline)
      : false;
    const sig = summarizeAndSurfaceOmitted(mid, head, { isTable, tableRows, anomalies, patterns, room: { ...room }, anomalyMode, baseline, prefixState, hasEdgeAnchor });
    const marker = appendOmittedSummaryNote(bare, sig.note);
    const extra = cost(sig.surfaced) + marker.length - bare.length;
    const tooWide = extra > room.chars;
    if ((tooWide || sig.surfaced.length > room.lines) && (head > minHead || tail > 1)) {
      if (tooWide) adaptive = true;
      if (pass === 0) pack(capacity - marker.length - 1 - cost(sig.surfaced), maxLines - 1 - sig.surfaced.length);
      else { head = minHead; tail = 1; }
      continue;
    }
    const index = buildOmittedMiddleIndex(mid, lines, head);
    if (cost(index) + extra > room.chars || index.length + sig.surfaced.length > room.lines) index.length = 0;
    if (Number.isFinite(maxLines)) rules.add('head-tail-fold');
    if (adaptive) rules.add('char-budget');
    return [...lines.slice(0, head), marker, ...sig.surfaced, ...index, ...lines.slice(n - tail)];
  }
}

/**
 * SMART: Compacts oversized unified diffs (`git log -p`, `git diff`) into a
 * non-applicable preview. Only verified, whole hunks keep their @@ headers.
 * Charge every line including its LF, just as the engine does for effLines.
 */
export function foldDiffToBudget(lines, rules, { maxChars = 9200, maxLines = Infinity, recallNote = '', allow } = {}) {
  if (!lines || lines.length < 10 || lines[0]?.startsWith('[diff-budget:')) return null;
  const rawChars = lines.reduce((n, line) => n + line.length + 1, 0);
  if (rawChars <= maxChars && lines.length <= maxLines) return null;

  const files = parseDiffFiles(lines);
  if (!files.length) return null;
  const add = files.reduce((n, f) => n + f.add, 0);
  const del = files.reduce((n, f) => n + f.del, 0);
  const marker = omitted => `[diff-budget: ${files.length} file(s), +${add}/-${del}; non-applicable preview; ${omitted} lines omitted — ${recallNote || 'raw unavailable'}]`;
  // Reserve the widest possible omission count and the single, intact recall label.
  let chars = Math.min(maxChars, rawChars - 1) - marker(lines.length).length - 1;
  let rows = maxLines - 1;
  if (chars < 0 || rows < 0 || /[\r\n]/.test(recallNote)) return null;
  // Derive the dictionary only from headers. Hunk offsets, counts and all
  // emitted changes refer to the source, never to rewritten filenames.
  const preamble = [];
  let prefix;
  if (allow?.('diff-hdr')) {
    const headers = files.flatMap(f => lines.slice(f.start, f.headerEnd + 1));
    const [first] = foldDiffHeaders(headers, rules, allow);
    prefix = first.match(/^\[\$P = (?:[ab]\/)?(.+)\]$/)?.[1];
    if (prefix) {
      const legend = `[$P = ${prefix}]`;
      if (chars < legend.length + 1 || rows < 1) return null;
      preamble.push(legend);
      chars -= legend.length + 1;
      rows--;
    }
  }
  for (const f of files) {
    const path = prefix && f.name.startsWith(prefix + '/') ? '$P' + f.name.substring(prefix.length) : f.name;
    f.title = `[file: ${path} (+${f.add}/-${f.del})]`;
  }

  // First offer each file an equal share. Retry files with expensive minimum
  // costs against the pooled remainder, alternating between both ends.
  const shareChars = Math.floor(chars / files.length);
  const shareRows = Math.floor(rows / files.length);
  const rounds = [[]];
  for (const fair of [true, false]) {
    for (const file of diffEndsFirst(files)) {
      if (file.shown) continue;
      const room = (fair ? shareChars : chars) - file.title.length - 1;
      const height = (fair ? shareRows : rows) - 1;
      const first = reserveDiffHunk(lines, file.hunks, room, height);
      if (!first) continue;
      const reserved = first.fragment || first;
      file.shown = true;
      chars -= file.title.length + 1 + reserved.chars;
      rows -= 1 + reserved.rows;
      rounds[0].push(first);
      let turn = 1;
      for (const h of diffEndsFirst(file.hunks)) {
        if (h !== first) (rounds[turn++] ??= []).push(h);
      }
    }
  }

  // Upgrade reservations and pack further whole hunks round-robin from both
  // ends. Selection order never changes the source order of the preview.
  for (const round of rounds) {
    for (const h of round) {
      if (!h.complete || h.whole) continue;
      const cost = h.chars - (h.fragment?.chars ?? 0);
      const height = h.rows - (h.fragment?.rows ?? 0);
      if (cost > chars || height > rows) continue;
      chars -= cost;
      rows -= height;
      h.whole = true;
      h.fragment = null;
    }
  }

  // Share spare space between files, then between their unrepresented hunks.
  // Carry unused space forward (e.g. past a single unprintably long line).
  const pending = files.filter(f => f.shown).map(f => f.hunks.filter(h => !h.whole)).filter(group => group.length);
  for (const [i, group] of pending.entries()) {
    let freeChars = Math.floor(chars / (pending.length - i));
    let freeRows = Math.floor(rows / (pending.length - i));
    for (const [j, h] of group.entries()) {
      const heldChars = h.fragment?.chars ?? 0;
      const heldRows = h.fragment?.rows ?? 0;
      const part = diffFragment(lines, h, heldChars + Math.floor(freeChars / (group.length - j)),
        heldRows + Math.floor(freeRows / (group.length - j)));
      if (!part) continue;
      chars -= part.chars - heldChars;
      rows -= part.rows - heldRows;
      freeChars -= part.chars - heldChars;
      freeRows -= part.rows - heldRows;
      h.fragment = part;
    }
  }

  for (const file of files) {
    if (!file.shown && file.title.length + 1 <= chars && rows >= 1) {
      file.shown = true;
      chars -= file.title.length + 1;
      rows--;
    }
  }
  let omitted = lines.length;
  for (let i = 0; i < files[0].start && rows >= 1; i++) {
    if (lines[i].length + 1 > chars) break;
    preamble.push(lines[i]);
    omitted--;
    chars -= lines[i].length + 1;
    rows--;
  }
  const out = ['', ...preamble];
  for (const file of files) {
    if (!file.shown) continue;
    out.push(file.title);
    for (const h of file.hunks) {
      if (h.whole) {
        for (let i = h.start; i < h.end; i++) out.push(lines[i]);
        omitted -= h.rows;
      } else if (h.fragment) {
        for (const line of h.fragment.lines) out.push(line);
        omitted -= h.fragment.kept;
      }
    }
  }
  out[0] = marker(omitted);
  rules.add('diff-budget');
  return out;
}

// Reserve the smallest useful change, measured against both limits. When
// a complete hunk costs more than its last row and range, hold just the
// latter until other files have received their share.
function reserveDiffHunk(lines, hunks, chars, rows) {
  if (chars <= 0 || rows < 2) return null;
  const weight = block => Math.max(block.chars / chars, block.rows / rows);
  let first, reserved;
  for (const h of hunks) {
    if (first && (!h.complete || (first.complete && weight(first) <= weight(h)))) continue;
    const tail = diffFragment(lines, h, chars, 2);
    const fits = h.complete && h.rows <= rows && h.chars <= chars;
    const unit = fits && (!tail || weight(h) <= weight(tail)) ? h : tail;
    if (unit) {
      first = h;
      reserved = unit;
    }
  }
  if (!first) return null;
  if (first === reserved) first.whole = true;
  else first.fragment = reserved;
  return first;
}

function* diffEndsFirst(items) {
  let left = 0, right = items.length - 1;
  while (left <= right) {
    yield items[left++];
    if (left <= right) yield items[right--];
  }
}

function parseDiffFiles(lines) {
  const files = [];
  const headerPair = i => lines[i].startsWith('--- ') && lines[i + 1]?.startsWith('+++ ');
  let file;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const git = line.startsWith('diff --git ');
    if (git || headerPair(i)) {
      if (git || !file || file.hunks.length || file.paired) {
        file = { start: i, name: '', hunks: [], add: 0, del: 0 };
        files.push(file);
      }
      if (git) {
        file.name = line.match(/^diff --git a\/.+? b\/(.+)$/)?.[1] ?? line.substring(11);
      } else {
        const plus = lines[++i].substring(4).split('\t', 1)[0];
        const path = plus === '/dev/null' ? line.substring(4).split('\t', 1)[0] : plus;
        file.name = path.replace(/^[ab]\//, '');
        file.paired = true;
      }
      file.headerEnd = i;
      continue;
    }
    const match = file && line.match(/^@@ (-\d+(?:,(\d+))? \+\d+(?:,(\d+))?) @@/);
    if (!match) continue;
    let before = Number(match[2] ?? 1);
    let after = Number(match[3] ?? 1);
    let chars = line.length + 1;
    const start = i;
    while (i + 1 < lines.length) {
      const body = lines[i + 1];
      // A removed '-- ...' followed by an added '++ ...' is also a legal
      // header-looking pair *inside* a hunk. Respect the declared counts.
      if (headerPair(i + 1) && (before <= 0 || after <= 0 ||
          (lines[i + 3]?.startsWith('@@ ') && (before !== 1 || after !== 1)))) break;
      if (body.startsWith('+')) { file.add++; after--; }
      else if (body.startsWith('-')) { file.del++; before--; }
      else if (body.startsWith(' ')) { before--; after--; }
      else if (!body.startsWith('\\ ')) break;
      chars += body.length + 1;
      i++;
    }
    if (i > start) file.hunks.push({
      start, end: i + 1, range: match[1], chars, rows: i - start + 1, complete: before === 0 && after === 0
    });
  }

  return files;
}

// Body-relative, 1-based ranges remain meaningful even after diff-hdr hoists
// paths or removes a duplicate file header. Never emit a partial @@ block.
function diffFragment(lines, h, chars, rows) {
  const label = (a, b) => `[non-applicable fragment: ${h.range}; body lines ${a - h.start}-${b - h.start}/${h.rows - 1}]`;
  const labelCost = label(h.end - 1, h.end - 1).length + 1;
  if (rows < 2 || chars < labelCost) return null;
  const head = [], tail = [];
  const append = (part, index) => {
    const cost = lines[index].length + 3 + (part.length ? 0 : labelCost);
    const height = part.length ? 1 : 2;
    if (cost > chars || height > rows) return false;
    chars -= cost;
    rows -= height;
    part.push(`| ${lines[index]}`);
    return true;
  };
  let left = h.start + 1, right = h.end - 1;
  while (right >= left && !append(tail, right)) right--;
  if (!tail.length) return null;
  const end = right--;
  while (left <= right) {
    const fromHead = left < right && append(head, left);
    if (fromHead) left++;
    const fromTail = left <= right && append(tail, right);
    if (fromTail) right--;
    if (!fromHead && !fromTail) break;
  }
  // Adjacent ranges (e.g. a short hunk with incorrect declared counts)
  // need a single fragment label, still never an applicable @@ header.
  const joined = head.length && left > right;
  const out = head.length ? [label(h.start + 1, joined ? end : left - 1), ...head] : [];
  if (!joined) out.push(label(right + 1, end));
  const quoted = out.concat(tail.reverse());
  return { lines: quoted, kept: head.length + tail.length, rows: quoted.length, chars: quoted.reduce((n, s) => n + s.length + 1, 0) };
}
