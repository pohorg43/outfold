/**
 * Category: budgets (5 context budget, middle-fold, blob & array-RLE rules). Pure zero-IO.
 */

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
      const label = l.trim().slice(0, 56);
      sections.push(`${label} (L${startLineOffset + i + 1})`);
    }
  }
  if (sections.length >= 2) {
    return [`  [omitted sections: ${sections.join(', ')}]`];
  }
  return [];
}

// Broad multi-ecosystem diagnostic patterns (Kotlin `e:`/`w:`, Rust `error[E...]`, TS/CS/MSB/Clang/GCC,
// Gradle/Xcode/Swift, pytest/jest/vitest/nextest/go/node:test, JVM/Python/Node/C++ crashes, logcat E/F/A).
const OMITTED_ERROR_RE =
  /^\s*(?:e:\s|(?:ERROR|FATAL|CRITICAL|SEVERE|PANIC)\b|(?:FAIL|FAILED|✖|✗|✘|--- FAIL:|not ok \d+)\b|(?:(?:\d{2}-\d{2}\s+)?(?:\d{2}:\d{2}:)?\d{2}\.\d{3}\s+(?:\d+\s+){0,2}[EFA](?:\/|\s)))|(?:^|\s)(?:error(?:\[[A-Z0-9]+\])?:|error\s+(?:TS|CS|MSB|LNK|C)\d+:|fatal error:|BUILD FAILED|FAILURE:)|\b(?:Traceback \(most recent call last\)|FATAL EXCEPTION|Unhandled(?:Promise)?Rejection|panicked at|Out of memory:|Segmentation fault|SIGSEGV|SIGABRT|(?:Assertion|Type|Reference|Syntax|ModuleNotFound|Import|Runtime|NullPointer|IllegalState|IllegalArgument)E(?:rror|xception))\b/;

const OMITTED_WARN_RE =
  /^\s*w:\s|(?:^|\s)(?:warning(?:\[[A-Z0-9]+\])?:|warning\s+(?:TS|CS|MSB)\d+:|WARN(?:ING)?\b)/;

const ENCLOSING_HDR_RE =
  /^(?:> Task \S+|={3,}\s*\S|#{1,4}\s+\S|──+\s*\S|diff --git |Running\s+\S|FAIL\s+\S)/;

function appendOmittedSummaryNote(marker, note) {
  if (!note) return marker;
  return marker.endsWith(')') ? `${marker.slice(0, -1)}; ${note})` : `${marker} (${note})`;
}

/**
 * Scans omitted middle lines for diagnostic errors/warnings.
 * - If errors are found, surfaces up to 3 compact error windows (nearest enclosing header + ±1 context line)
 *   within a strict character cap so buried failures survive even >400-line / >24KB middle folds.
 * - If none match, annotates honestly (`no error/warning patterns matched`) so models avoid blind raw-cache reads
 *   without making false guarantees on exotic custom formats.
 */
function summarizeAndSurfaceOmitted(midLines, startLineOffset, { isTable = false, maxSurfaceChars = 900 } = {}) {
  if (isTable || !midLines || midLines.length < 4) return { note: '', surfaced: [] };

  const errIdxs = [];
  let warnCount = 0;
  for (let i = 0; i < midLines.length; i++) {
    const l = midLines[i];
    if (!l || l.length < 4) continue;
    if (OMITTED_ERROR_RE.test(l)) {
      errIdxs.push(i);
    } else if (OMITTED_WARN_RE.test(l)) {
      warnCount++;
    }
  }

  if (errIdxs.length === 0) {
    const note =
      warnCount > 0
        ? `pattern scan: 0 error hits, ${warnCount} warn hit${warnCount === 1 ? '' : 's'}`
        : 'pattern scan: 0 error/warn hits';
    return { note, surfaced: [] };
  }

  const surfaced = [];
  let usedChars = 0;
  let surfacedBlocks = 0;
  const emitted = new Set();

  const pushLine = (idx, prefix = '  │ ') => {
    if (emitted.has(idx) || idx < 0 || idx >= midLines.length) return false;
    const raw = midLines[idx].trim();
    if (!raw) return false;
    const clipped = raw.length > 220 ? `${raw.slice(0, 208)}…(+${raw.length - 208}B)` : raw;
    const line = `${prefix}L${startLineOffset + idx + 1}: ${clipped}`;
    if (usedChars + line.length + 1 > maxSurfaceChars) return false;
    emitted.add(idx);
    surfaced.push(line);
    usedChars += line.length + 1;
    return true;
  };

  // Pick up to 3 distinct error clusters (skip lines already covered within 4 lines of previous cluster)
  let lastClusterIdx = -10;
  for (const idx of errIdxs) {
    if (idx - lastClusterIdx <= 4) continue;
    if (surfacedBlocks >= 3 || usedChars >= maxSurfaceChars - 60) break;
    lastClusterIdx = idx;

    // Nearest enclosing section/task header within 40 lines above
    for (let h = idx - 1; h >= Math.max(0, idx - 40); h--) {
      if (ENCLOSING_HDR_RE.test(midLines[h])) {
        pushLine(h, '  ┌ ');
        break;
      }
    }
    if (idx > 0 && midLines[idx - 1].trim() && midLines[idx - 1].length <= 160) {
      pushLine(idx - 1, '  │ ');
    }
    if (pushLine(idx, '  ! ')) {
      surfacedBlocks++;
      if (idx + 1 < midLines.length && midLines[idx + 1].trim() && midLines[idx + 1].length <= 180) {
        pushLine(idx + 1, '  │ ');
      }
    }
  }

  const errPart = `${errIdxs.length} error hit${errIdxs.length === 1 ? '' : 's'}`;
  const surfPart = surfacedBlocks > 0 ? ` (surfaced ${surfacedBlocks})` : '';
  const warnPart = warnCount > 0 ? `, ${warnCount} warn hit${warnCount === 1 ? '' : 's'}` : '';
  return { note: `pattern scan: ${errPart}${surfPart}${warnPart}`, surfaced };
}

export function foldMiddleToBudget(effLines, rules, { maxLines = 220, maxChars = 9200, makeMarker, isTable = false }) {
  let totalChars = 0;
  for (let i = 0; i < effLines.length; i++) totalChars += effLines[i].length + 1;

  const overLines = effLines.length > maxLines;
  const overChars = totalChars > maxChars && effLines.length >= 6;
  if (!overLines && !overChars) return null;

  const stdHeadCount = Number.isFinite(maxLines) ? Math.max(40, Math.round(maxLines * 0.41)) : 90;
  const stdTailCount = Number.isFinite(maxLines) ? Math.max(30, Math.round(maxLines * 0.32)) : 70;

  // Fast path: standard head + tail fits comfortably inside character budget
  if (overLines && effLines.length > stdHeadCount + stdTailCount) {
    const stdHead = effLines.slice(0, stdHeadCount);
    const stdTail = effLines.slice(-stdTailCount);
    const stdMid = effLines.slice(stdHeadCount, effLines.length - stdTailCount);
    const stdIdx = buildOmittedMiddleIndex(stdMid, effLines, stdHeadCount);
    const sig = stdIdx.length === 0 ? summarizeAndSurfaceOmitted(stdMid, stdHeadCount, { isTable }) : { note: '', surfaced: [] };
    const stdMarker = appendOmittedSummaryNote(
      appendRtkRecallNote(makeMarker(effLines.length - stdHeadCount - stdTailCount), stdMid),
      sig.note
    );
    const extra = [...stdIdx, ...sig.surfaced];
    let stdLen = stdMarker.length + 1;
    for (const l of extra) stdLen += l.length + 1;
    for (const l of stdHead) stdLen += l.length + 1;
    for (const l of stdTail) stdLen += l.length + 1;
    if (stdLen <= maxChars) {
      rules.add('head-tail-fold');
      return [...stdHead, stdMarker, ...extra, ...stdTail];
    }
  }

  // Adaptive character-budget fit: pack maximum complete head (~55%) + tail (~45%) lines within maxChars
  // Reserve room for omitted-middle index / surfaced error windows
  const approxIdxReserve = isTable ? 0 : effLines.length >= 40 ? 960 : 320;
  const innerBudget = Math.max(1200, maxChars - 220 - approxIdxReserve);
  const tailBudgetTarget = Math.floor(innerBudget * 0.44);
  const maxHeadCap = Math.min(stdHeadCount, Math.ceil(effLines.length * 0.55));
  const maxTailCap = Math.min(stdTailCount, effLines.length - 2);

  let tailCount = 0;
  let tailChars = 0;
  for (let idx = effLines.length - 1; idx >= 0 && tailCount < maxTailCap; idx--) {
    const cost = effLines[idx].length + 1;
    if (tailCount >= 2 && tailChars + cost > tailBudgetTarget) break;
    tailChars += cost;
    tailCount++;
  }

  const headBudget = Math.max(600, innerBudget - tailChars);
  const maxAllowedHead = Math.min(maxHeadCap, effLines.length - tailCount - 1);
  let headCount = 0;
  let headChars = 0;
  for (let idx = 0; idx < maxAllowedHead; idx++) {
    const cost = effLines[idx].length + 1;
    if (headCount >= 2 && headChars + cost > headBudget) break;
    headChars += cost;
    headCount++;
  }

  // Top up tail if head left spare budget
  const spareForTail = innerBudget - headChars - tailChars;
  if (spareForTail > 80) {
    while (tailCount < maxTailCap && headCount + tailCount < effLines.length - 1) {
      const nextIdx = effLines.length - 1 - tailCount;
      const cost = effLines[nextIdx].length + 1;
      if (tailChars + cost > innerBudget - headChars) break;
      tailChars += cost;
      tailCount++;
    }
  }

  if (headCount + tailCount >= effLines.length) return null;

  rules.add('head-tail-fold');
  rules.add('char-budget');
  const omitted = effLines.length - headCount - tailCount;
  const midSlice = effLines.slice(headCount, effLines.length - tailCount);
  const idxLines = buildOmittedMiddleIndex(midSlice, effLines, headCount);
  const sig = idxLines.length === 0 ? summarizeAndSurfaceOmitted(midSlice, headCount, { isTable }) : { note: '', surfaced: [] };
  return [
    ...effLines.slice(0, headCount),
    appendOmittedSummaryNote(appendRtkRecallNote(makeMarker(omitted), midSlice), sig.note),
    ...idxLines,
    ...sig.surfaced,
    ...effLines.slice(effLines.length - tailCount)
  ];
}

/**
 * SMART: Compacts oversized unified diffs (`git log -p`, `git diff`) to `maxChars`
 * by emitting a per-file +/- stat summary, preamble, and sequential diff lines up to budget
 * (stopping on clean line boundaries), instead of letting the host blindly truncate mid-output.
 */
export function foldDiffToBudget(lines, rules, { maxChars = 9200, recallNote = '' } = {}) {
  if (!lines || lines.length < 10) return null;
  if (lines[0]?.startsWith('[diff-budget:')) return null;
  let rawChars = 0;
  for (const l of lines) rawChars += l.length + 1;
  if (rawChars <= maxChars) return null;

  const sections = [];
  let preamble = [];
  let cur = null;

  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const isDiffGit = l.startsWith('diff --git ');
    const isStandaloneMinus =
      !isDiffGit &&
      l.startsWith('--- ') &&
      (i === 0 || !cur || cur.hasHunk);
    if (isDiffGit || (isStandaloneMinus && (!cur || !cur.startedByDiffGit || cur.hasHunk))) {
      let file = '';
      if (isDiffGit) {
        const m = l.match(/^diff --git a\/(.+?) b\/(.+)$/);
        file = m ? m[2] : l.slice(11).trim();
      } else {
        file = l.slice(4).replace(/^[ab]\//, '').trim();
      }
      cur = { file, startedByDiffGit: isDiffGit, hasHunk: false, add: 0, del: 0, lines: [l] };
      sections.push(cur);
      continue;
    }
    if (!cur) {
      preamble.push(l);
      continue;
    }
    if (l.startsWith('@@ ')) cur.hasHunk = true;
    else if (cur.hasHunk && l.startsWith('+') && !l.startsWith('+++ ')) cur.add++;
    else if (cur.hasHunk && l.startsWith('-') && !l.startsWith('--- ')) cur.del++;
    if (l.startsWith('+++ ') && cur.file === '/dev/null') {
      cur.file = l.slice(4).replace(/^[ab]\//, '').trim();
    }
    cur.lines.push(l);
  }

  if (!sections.length) return null;

  const totalAdd = sections.reduce((s, x) => s + x.add, 0);
  const totalDel = sections.reduce((s, x) => s + x.del, 0);
  const recallSuffix = recallNote ? ` — ${recallNote}` : '';
  const out = [`[diff-budget: ${sections.length} file(s), +${totalAdd}/-${totalDel}${recallSuffix}]`];

  const maxStats = 16;
  for (const sec of sections.slice(0, maxStats)) {
    out.push(`  ${sec.file} (+${sec.add}/-${sec.del})`);
  }
  if (sections.length > maxStats) {
    out.push(`  ... (+${sections.length - maxStats} more files)`);
  }

  const keptPreamble = preamble.slice(0, 18);
  if (keptPreamble.length) {
    out.push(...keptPreamble);
    if (preamble.length > keptPreamble.length) {
      out.push(`  ... (${preamble.length - keptPreamble.length} preamble lines omitted)`);
    }
  }

  let curChars = out.reduce((s, l) => s + l.length + 1, 0);
  const budget = Math.max(400, maxChars - 160);
  let totalDiffLines = 0;
  let keptDiffLines = 0;
  let touchedFiles = 0;
  let stopped = false;

  for (const sec of sections) {
    totalDiffLines += sec.lines.length;
    if (stopped) continue;
    let fileStarted = false;
    for (const l of sec.lines) {
      if (curChars + l.length + 1 > budget) {
        stopped = true;
        break;
      }
      if (!fileStarted) {
        fileStarted = true;
        touchedFiles++;
      }
      out.push(l);
      curChars += l.length + 1;
      keptDiffLines++;
    }
  }

  const omittedLines = totalDiffLines - keptDiffLines;
  const remainingFiles = Math.max(0, sections.length - touchedFiles);
  if (omittedLines > 0) {
    out.push(`  ... (${omittedLines} diff lines across ${remainingFiles} remaining file(s) omitted${recallSuffix})`);
  }

  const finalChars = out.reduce((s, l) => s + l.length + 1, 0);
  if (finalChars >= rawChars) return null;
  rules.add('diff-budget');
  return out;
}
