/**
 * Category: logs_errors (log header, repeat, block-dedup & error-flood rules). Pure zero-IO.
 */

import { safePrefixEnd } from './terminal.mjs';

/**
 * STRICT (100% reversible): Hoists repeated `Mon DD hostname` header in Linux `journalctl` / `syslog` blocks.
 */
export function foldSyslogHeaders(lines, rules) {
  const SYSLOG_RE =
    /^(\s*)((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2})\s+(\d{2}:\d{2}:\d{2}(?:\.\d+)?)\s+([A-Za-z0-9._-]+)\s+([A-Za-z0-9._/-]+(?:\[\d+\])?:\s+.*)$/;
  const parsed = lines.map((l) => l.match(SYSLOG_RE));
  const matched = parsed.filter(Boolean);
  if (matched.length < 5) return lines;

  const keyCounts = new Map();
  for (const m of matched) {
    const k = `${m[2]}|${m[4]}`;
    keyCounts.set(k, (keyCounts.get(k) || 0) + 1);
  }

  let bestKey = '';
  let bestCnt = 0;
  for (const [k, c] of keyCounts.entries()) {
    if (c > bestCnt) {
      bestKey = k;
      bestCnt = c;
    }
  }
  if (bestCnt < 5 || bestCnt < matched.length * 0.8) return lines;

  const [bestDate, bestHost] = bestKey.split('|');
  const legend = `[syslog date="${bestDate.replace(/\s+/g, ' ')}" host=${bestHost}]`;
  const out = lines.map((l, idx) => {
    const m = parsed[idx];
    if (!m || `${m[2]}|${m[4]}` !== bestKey) return l;
    return `${m[1]}${m[3]} ${m[5]}`;
  });

  rules.add('syslog-hdr');
  return [legend, ...out];
}

/**
 * STRICT (100% reversible): Compresses Android `logcat` headers across `-v threadtime`, `-v time`, and `-v brief`:
 *  - Hoists repeated `MM-DD` date (and uniform `HH:MM:` on single-minute blocks >=25 lines)
 *  - Hoists constant `PID/TID` (or constant `PID` with varying `TID`)
 *  - Builds a reversible `@1..@24` source dictionary for frequent `(PID/TID/Tag)` or `Tag(PID)` tuples (>=30 lines)
 *    while always keeping the exact severity level (`V/D/I/W/E/F`) inline on every line.
 */
export function foldLogcatHeaders(lines, rules) {
  if (lines.length < 5) return lines;
  // Already folded guard
  if (lines[0] && lines[0].startsWith('[logcat ')) return lines;

  const THREADTIME_RE = /^(\s*)((?:\d+[:-]\s*)?)(\d{2}-\d{2})\s+(\d{2}:\d{2}):(\d{2}\.\d{3})\s+(\d+)\s+(\d+)\s+([VDIWEFA])\s+([^:\n]{1,64}?)\s*:\s?(.*)$/;
  const TIME_RE = /^(\s*)((?:\d+[:-]\s*)?)(\d{2}-\d{2})\s+(\d{2}:\d{2}):(\d{2}\.\d{3})\s+([VDIWEFA])\/([^(\n]{1,64}?)\(\s*(\d+)\):\s?(.*)$/;
  const BRIEF_RE = /^(\s*)((?:\d+[:-]\s*)?)([VDIWEFA])\/([^(\n]{1,64}?)\(\s*(\d+)\):\s?(.*)$/;

  // Quick format detection on first 40 non-empty lines to avoid 3 regex passes over 50k lines
  let cThread = 0;
  let cTime = 0;
  let cBrief = 0;
  let sampled = 0;
  for (let i = 0; i < lines.length && sampled < 40; i++) {
    const l = lines[i];
    if (!l || l.startsWith('--------- ')) continue;
    sampled++;
    if (THREADTIME_RE.test(l)) cThread++;
    else if (TIME_RE.test(l)) cTime++;
    else if (BRIEF_RE.test(l)) cBrief++;
  }
  const fmt =
    cThread >= 3 && cThread >= cTime && cThread >= cBrief
      ? 'threadtime'
      : cTime >= 3 && cTime >= cBrief
        ? 'time'
        : cBrief >= 5
          ? 'brief'
          : '';
  if (!fmt) return lines;

  const RE = fmt === 'threadtime' ? THREADTIME_RE : fmt === 'time' ? TIME_RE : BRIEF_RE;
  const parsed = new Array(lines.length);
  let matchedCount = 0;
  const dateCounts = new Map();
  const hmSet = new Set();
  const pidSet = new Set();
  const pidTidSet = new Set();

  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(RE);
    parsed[i] = m;
    if (!m) continue;
    matchedCount++;
    if (fmt === 'threadtime') {
      dateCounts.set(m[3], (dateCounts.get(m[3]) || 0) + 1);
      hmSet.add(m[4]);
      pidSet.add(m[6]);
      pidTidSet.add(`${m[6]}/${m[7]}`);
    } else if (fmt === 'time') {
      dateCounts.set(m[3], (dateCounts.get(m[3]) || 0) + 1);
      hmSet.add(m[4]);
      pidSet.add(m[8]);
    } else {
      pidSet.add(m[5]);
    }
  }
  if (matchedCount < 5) return lines;

  // Determine dominant date (for threadtime/time)
  let bestDate = '';
  let bestDateCnt = 0;
  if (fmt !== 'brief') {
    for (const [d, c] of dateCounts.entries()) {
      if (c > bestDateCnt) {
        bestDate = d;
        bestDateCnt = c;
      }
    }
    if (bestDateCnt < 5 || bestDateCnt < matchedCount * 0.8) return lines;
  }

  const singleDate = fmt !== 'brief' && dateCounts.size === 1;
  const singleHm = singleDate && hmSet.size === 1 && matchedCount >= 25 ? [...hmSet][0] : '';
  const singlePidTid = fmt === 'threadtime' && singleDate && pidTidSet.size === 1 ? [...pidTidSet][0] : '';
  const singlePid =
    !singlePidTid && (fmt === 'brief' || singleDate) && pidSet.size === 1 ? [...pidSet][0] : '';

  // Optional reversible source dictionary (@1..@24) for larger logs (>=30 matched lines)
  const aliasMap = new Map();
  const legendEntries = [];
  if (matchedCount >= 30) {
    const srcCounts = new Map();
    for (let i = 0; i < lines.length; i++) {
      const m = parsed[i];
      if (!m) continue;
      if (fmt !== 'brief' && m[3] !== bestDate) continue;
      let key;
      if (fmt === 'threadtime') {
        const tag = m[9].trim();
        key = singlePidTid ? tag : singlePid ? `${m[7]}/${tag}` : `${m[6]}/${m[7]}/${tag}`;
      } else if (fmt === 'time') {
        const tag = m[7].trim();
        key = singlePid ? tag : `${tag}(${m[8]})`;
      } else {
        const tag = m[4].trim();
        key = singlePid ? tag : `${tag}(${m[5]})`;
      }
      srcCounts.set(key, (srcCounts.get(key) || 0) + 1);
    }

    const candidates = [...srcCounts.entries()]
      .filter(([k, c]) => c >= 6 && k.length >= 6)
      .map(([k, c]) => ({ k, c, gain: (k.length - 3) * c - (k.length + 5) }))
      .filter((x) => x.gain >= 80)
      .sort((a, b) => b.gain - a.gain)
      .slice(0, 24);

    for (let idx = 0; idx < candidates.length; idx++) {
      const alias = `@${idx + 1}`;
      aliasMap.set(candidates[idx].k, alias);
      legendEntries.push(`${alias}=${candidates[idx].k}`);
    }
  }

  // For `-v brief`, require either singlePid or aliasMap to produce actual savings
  if (fmt === 'brief' && !singlePid && aliasMap.size === 0) return lines;

  // Build concise reversible header legend(s)
  const hdrParts = [];
  if (fmt === 'threadtime') {
    if (singlePidTid) {
      hdrParts.push(singleHm ? `${bestDate} ${singleHm}: pid=${singlePidTid}` : `${bestDate} pid=${singlePidTid}`);
    } else if (singlePid) {
      hdrParts.push(singleHm ? `${bestDate} ${singleHm}: pid=${singlePid}` : `${bestDate} pid=${singlePid}`);
    } else {
      hdrParts.push(singleHm ? `date=${bestDate} ${singleHm}:` : `date=${bestDate}`);
    }
  } else if (fmt === 'time') {
    const base = singleHm ? `${bestDate} ${singleHm}:` : `date=${bestDate}`;
    hdrParts.push(singlePid ? `${base} pid=${singlePid}` : base);
  } else {
    hdrParts.push(singlePid ? `brief pid=${singlePid}` : 'brief');
  }
  const legends = [`[logcat ${hdrParts.join(' ')}]`];
  if (legendEntries.length) {
    legends.push(`[logcat @: ${legendEntries.join(' ')}]`);
  }

  const out = new Array(lines.length);
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const m = parsed[i];
    if (!m || (fmt !== 'brief' && m[3] !== bestDate)) {
      out[i] = l;
      continue;
    }
    if (fmt === 'threadtime') {
      const tsPart = singleHm ? m[5] : `${m[4]}:${m[5]}`;
      const tag = m[9].trim();
      const msg = m[10];
      const key = singlePidTid ? tag : singlePid ? `${m[7]}/${tag}` : `${m[6]}/${m[7]}/${tag}`;
      const alias = aliasMap.get(key);
      if (alias) {
        out[i] = `${m[1]}${m[2]}${tsPart} ${m[8]} ${alias}:${msg ? ` ${msg}` : ''}`;
      } else if (singlePidTid) {
        out[i] = `${m[1]}${m[2]}${tsPart} ${m[8]} ${tag}:${msg ? ` ${msg}` : ''}`;
      } else if (singlePid) {
        out[i] = `${m[1]}${m[2]}${tsPart} ${m[7]} ${m[8]} ${tag}:${msg ? ` ${msg}` : ''}`;
      } else {
        out[i] = `${m[1]}${m[2]}${tsPart} ${m[6]} ${m[7]} ${m[8]} ${tag}:${msg ? ` ${msg}` : ''}`;
      }
    } else if (fmt === 'time') {
      const tsPart = singleHm ? m[5] : `${m[4]}:${m[5]}`;
      const tag = m[7].trim();
      const msg = m[9];
      const key = singlePid ? tag : `${tag}(${m[8]})`;
      const alias = aliasMap.get(key);
      if (alias) {
        out[i] = `${m[1]}${m[2]}${tsPart} ${m[6]}/${alias}:${msg ? ` ${msg}` : ''}`;
      } else if (singlePid) {
        out[i] = `${m[1]}${m[2]}${tsPart} ${m[6]}/${tag}:${msg ? ` ${msg}` : ''}`;
      } else {
        out[i] = `${m[1]}${m[2]}${tsPart} ${m[6]}/${tag}(${m[8]}):${msg ? ` ${msg}` : ''}`;
      }
    } else {
      const tag = m[4].trim();
      const msg = m[6];
      const key = singlePid ? tag : `${tag}(${m[5]})`;
      const alias = aliasMap.get(key);
      if (alias) {
        out[i] = `${m[1]}${m[2]}${m[3]}/${alias}:${msg ? ` ${msg}` : ''}`;
      } else {
        out[i] = `${m[1]}${m[2]}${m[3]}/${tag}:${msg ? ` ${msg}` : ''}`;
      }
    }
  }

  rules.add('logcat-hdr');
  return [...legends, ...out];
}

/**
 * STRICT (100% reversible, zero level censoring): Hoists repeated date, timezone, uniform `HH:MM:`,
 * level padding, and builds a reversible `@1..@24` source dictionary for ISO-timestamped structured logs
 * (Python `loguru` / `androguard`, Rust `tracing`, Go `slog`, Java `logback`).
 */
export function foldIsoLogHeaders(lines, rules) {
  if (lines.length < 6) return lines;
  if (lines[0] && lines[0].startsWith('[iso-log ')) return lines;

  // Format A (pipe-delimited, e.g. loguru/androguard):
  //   `2026-12-11 23:58:21.662 +03:00 | DEBUG    | androguard.core.axml:_do_next:608 - NEXT HEADER ...`
  //   `2026-12-11T23:58:21.662Z | INFO | crate::mod - msg`
  const PIPE_RE =
    /^(\d{4}-\d{2}-\d{2})([T ])(\d{2}:\d{2}):(\d{2}(?:[.,]\d{1,6})?)(?:\s*([+-]\d{2}:?\d{2}|Z))?\s*\|\s*([A-Z]{4,8})\s*\|\s*([^\s|]{3,128})\s*(?:-\s*|\|\s*)(.*)$/;
  // Format B (bracketed/space level, e.g. Python logging / logback):
  //   `2026-12-11 23:58:21,662 [INFO] app.worker: started`
  const BRACKET_RE =
    /^(\d{4}-\d{2}-\d{2})([T ])(\d{2}:\d{2}):(\d{2}(?:[.,]\d{1,6})?)(?:\s*([+-]\d{2}:?\d{2}|Z))?\s+\[([A-Z]{4,8})\]\s+([A-Za-z_][\w.:/-]{2,100})(?:\s*[-:]\s+)(.*)$/;
  // Format C (GitHub Actions / CI tab-prefixed ISO logs):
  //   `windows-latest (Node 22)\tRun npm test\t2026-12-19T12:07:16.5414207Z message`
  const CI_TAB_RE =
    /^([^\t]{2,80})\t([^\t]{1,80})\t(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}):(\d{2}(?:\.\d{1,9})?)Z(?:\s(.*))?$/;

  // Fast O(1) probe on first 40 non-empty lines
  let cPipe = 0;
  let cBracket = 0;
  let cCiTab = 0;
  let sampled = 0;
  for (let i = 0; i < lines.length && sampled < 40; i++) {
    const l = lines[i];
    if (!l || l.length < 28) continue;
    sampled++;
    if (l.includes('\t') && CI_TAB_RE.test(l)) {
      cCiTab++;
      continue;
    }
    const c0 = l.charCodeAt(0);
    if (c0 < 48 || c0 > 57) continue;
    if (l.includes('|') && PIPE_RE.test(l)) cPipe++;
    else if (l.includes('[') && BRACKET_RE.test(l)) cBracket++;
  }
  if (cCiTab >= 4) {
    const parsedCi = lines.map((l) => (l.includes('\t') ? l.match(CI_TAB_RE) : null));
    const hits = parsedCi.filter(Boolean);
    if (hits.length >= 6) {
      const pairCounts = new Map();
      const dateCounts = new Map();
      const hmSet = new Set();
      for (const m of hits) {
        const pair = `${m[1]}\t${m[2]}`;
        pairCounts.set(pair, (pairCounts.get(pair) || 0) + 1);
        dateCounts.set(m[3], (dateCounts.get(m[3]) || 0) + 1);
        hmSet.add(m[4]);
      }
      let bestPair = '', bestPairCnt = 0;
      for (const [p, c] of pairCounts) if (c > bestPairCnt) { bestPair = p; bestPairCnt = c; }
      let bestDate = '', bestDateCnt = 0;
      for (const [d, c] of dateCounts) if (c > bestDateCnt) { bestDate = d; bestDateCnt = c; }
      const singleHm = hmSet.size === 1;
      const [job, step] = bestPair.split('\t');
      const dateHdr = singleHm ? `${bestDate}T${[...hmSet][0]}Z` : `${bestDate}Z`;
      const legend = `[iso-log ci job=${job} | step=${step} | date=${dateHdr}]`;
      let savedEst = -(legend.length + 1);
      const out = lines.map((l, idx) => {
        const m = parsedCi[idx];
        if (!m || m[3] !== bestDate) return l;
        const ts = singleHm ? m[5] : `${m[4]}:${m[5]}`;
        const samePair = `${m[1]}\t${m[2]}` === bestPair;
        const pfx = samePair ? '' : `[${m[1]} / ${m[2]}] `;
        const msg = m[6] ?? '';
        const compact = `${pfx}${ts}${msg ? ` ${msg}` : ''}`;
        savedEst += l.length - compact.length;
        return compact;
      });
      if (savedEst >= 80) {
        rules.add('iso-log-hdr');
        return [legend, ...out];
      }
    }
  }
  const fmt = cPipe >= 3 && cPipe >= cBracket ? 'pipe' : cBracket >= 3 ? 'bracket' : '';
  if (!fmt) return lines;

  const RE = fmt === 'pipe' ? PIPE_RE : BRACKET_RE;
  const parsed = new Array(lines.length);
  let matchedCount = 0;
  const dateCounts = new Map();
  const tzSet = new Set();
  const hmSet = new Set();

  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l || l.length < 28 || l.charCodeAt(0) < 48 || l.charCodeAt(0) > 57) {
      parsed[i] = null;
      continue;
    }
    const m = l.match(RE);
    parsed[i] = m;
    if (!m) continue;
    matchedCount++;
    dateCounts.set(m[1], (dateCounts.get(m[1]) || 0) + 1);
    tzSet.add(m[5] || '');
    hmSet.add(m[3]);
  }
  if (matchedCount < 6) return lines;

  let bestDate = '';
  let bestDateCnt = 0;
  for (const [d, c] of dateCounts.entries()) {
    if (c > bestDateCnt) {
      bestDate = d;
      bestDateCnt = c;
    }
  }
  if (bestDateCnt < 6 || bestDateCnt < matchedCount * 0.8) return lines;

  const singleDate = dateCounts.size === 1;
  const singleTz = tzSet.size === 1 ? [...tzSet][0] : '';
  const singleHm = singleDate && hmSet.size === 1 && matchedCount >= 20 ? [...hmSet][0] : '';

  // Reversible @1..@24 source dictionary for logs with >=20 matched lines
  const aliasMap = new Map();
  const legendEntries = [];
  if (matchedCount >= 20) {
    const srcCounts = new Map();
    for (let i = 0; i < lines.length; i++) {
      const m = parsed[i];
      if (!m || m[1] !== bestDate) continue;
      const src = m[7].trim();
      srcCounts.set(src, (srcCounts.get(src) || 0) + 1);
    }
    const candidates = [...srcCounts.entries()]
      .filter(([k, c]) => c >= 5 && k.length >= 8)
      .map(([k, c]) => ({ k, c, gain: (k.length - 3) * c - (k.length + 5) }))
      .filter((x) => x.gain >= 80)
      .sort((a, b) => b.gain - a.gain)
      .slice(0, 24);
    for (let idx = 0; idx < candidates.length; idx++) {
      const alias = `@${idx + 1}`;
      aliasMap.set(candidates[idx].k, alias);
      legendEntries.push(`${alias}=${candidates[idx].k}`);
    }
  }

  const hdrParts = [`date=${bestDate}`];
  if (singleTz) hdrParts.push(`tz=${singleTz}`);
  if (singleHm) hdrParts.push(`${singleHm}:`);
  const legends = [`[iso-log ${hdrParts.join(' ')}]`];
  if (legendEntries.length) {
    legends.push(`[iso-log @: ${legendEntries.join(' ')}]`);
  }

  const sep = fmt === 'pipe' ? ' - ' : ': ';
  const out = new Array(lines.length);
  let savedEst = -legends.reduce((s, x) => s + x.length + 1, 0);
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const m = parsed[i];
    if (!m || m[1] !== bestDate) {
      out[i] = l;
      continue;
    }
    const tsPart = singleHm ? m[4] : `${m[3]}:${m[4]}`;
    const tzPart = !singleTz && m[5] ? ` ${m[5]}` : '';
    const lvl = m[6];
    const src = m[7].trim();
    const alias = aliasMap.get(src) || src;
    const msg = m[8];
    const compact = `${tsPart}${tzPart} ${lvl} ${alias}${msg ? `${sep}${msg}` : ''}`;
    savedEst += l.length - compact.length;
    out[i] = compact;
  }

  if (savedEst < 60) return lines;
  rules.add('iso-log-hdr');
  return [...legends, ...out];
}

/**
 * STRICT (100% reversible): Deduplicates non-consecutive identical long line payloads (>=180 chars),
 * including `grep -n` / `rg -n` numbered matches and timestamped logcat lines
 * (`1590: 09:44:15.123 W @4: <long payload>` -> `1692: 09:44:15.400 W @4: [= same as L1590 (920B)]`).
 */
export function foldRepeatedLongLines(lines, rules) {
  const NUM_PREFIX_RE = /^((?:[^\s:]+:)?\d+[:-])(\s*)(.+)$/;
  const LOGCAT_MSG_RE =
    /^((?:\s*(?:[^\s:]+:)?\d+[:-]\s*)?(?:(?:\d{2}-\d{2}\s+)?(?:\d{2}:\d{2}:)?\d{2}\.\d{3}\s+(?:(?:\d+\s+){0,2}[VDIWEFA]\s+(?:@\d+|[^:\n]{1,48}):\s*|[VDIWEFA]\/(?:@\d+|[^:\n]{1,48}):\s*)|[VDIWEFA]\/(?:@\d+|[^:\n]{1,48}):\s*))(.+)$/;
  const ISOLOG_MSG_RE =
    /^((?:(?:\d{4}-\d{2}-\d{2}[T ])?(?:\d{2}:\d{2}:)?\d{2}(?:[.,]\d{1,6})?(?:\s*[+-]\d{2}:?\d{2}|Z)?\s+)(?:[A-Z]{4,8}\s+(?:@\d+|[^\s|]{3,128})\s*(?:-\s*|:\s*)|\|\s*[A-Z]{4,8}\s*\|\s*[^\s|]{3,128}\s*(?:-\s*|\|\s*)))(.+)$/;

  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.includes('[= same as ') || l.includes('[#R')) return lines;
  }

  // First pass: count identical long payloads (>=180 chars)
  const counts = new Map();
  const parsed = new Array(lines.length);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (
      line.length < 180 ||
      line.startsWith('Requirement already satisfied (') ||
      line.startsWith('[csv-dict ') ||
      line.startsWith('[tsv-dict ') ||
      line.startsWith('[git-log') ||
      line.startsWith('[access-log ') ||
      line.startsWith('[prefix (') ||
      (i > 0 && /^\s*\[\d+ keys -> /.test(lines[i - 1]))
    ) {
      parsed[i] = null;
      continue;
    }
    const lm = line.match(LOGCAT_MSG_RE) || line.match(ISOLOG_MSG_RE);
    if (lm && lm[2].length >= 180) {
      const key = lm[2];
      counts.set(key, (counts.get(key) || 0) + 1);
      const numM = lm[1].match(/^\s*((?:[^\s:]+:)?\d+)[:-]/);
      parsed[i] = {
        numbered: Boolean(numM),
        prefix: lm[1].trimEnd(),
        ref: numM ? numM[1] : '',
        indent: '',
        key
      };
      continue;
    }
    const m = line.match(NUM_PREFIX_RE);
    if (m && m[3].length >= 180) {
      const key = m[3];
      counts.set(key, (counts.get(key) || 0) + 1);
      parsed[i] = { numbered: true, prefix: m[1], ref: m[1].replace(/[:-]$/, ''), indent: '', key };
      continue;
    }
    const trimmed = line.trim();
    if (trimmed.length >= 180) {
      counts.set(trimmed, (counts.get(trimmed) || 0) + 1);
      const indent = line.slice(0, line.length - line.trimStart().length);
      parsed[i] = { numbered: false, prefix: '', ref: '', indent, key: trimmed };
      continue;
    }
    parsed[i] = null;
  }

  const seen = new Map();
  let refCounter = 0;
  let changed = false;

  const out = new Array(lines.length);
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const p = parsed[idx];
    if (!p || (counts.get(p.key) || 0) < 2) {
      out[idx] = line;
      continue;
    }
    const first = seen.get(p.key);
    if (!first) {
      if (p.numbered) {
        const label = /^\d+$/.test(p.ref) ? `L${p.ref}` : p.ref;
        seen.set(p.key, { label });
        out[idx] = line;
        continue;
      }
      refCounter++;
      const tag = `#R${refCounter}`;
      seen.set(p.key, { label: tag });
      out[idx] = p.prefix ? `${p.prefix} [${tag}] ${p.key}` : `${p.indent}[${tag}] ${p.key}`;
      continue;
    }
    const curLabel = p.numbered ? (/^\d+$/.test(p.ref) ? `L${p.ref}` : p.ref) : '';
    const refLabel = curLabel && curLabel === first.label ? 'above' : first.label;
    const repl = p.prefix
      ? `${p.prefix} [= same as ${refLabel} (${p.key.length}B)]`
      : `${p.indent}[= same as ${refLabel} (${p.key.length}B)]`;
    if (repl.length < line.length * 0.5) {
      changed = true;
      out[idx] = repl;
    } else {
      out[idx] = line;
    }
  }

  if (changed) rules.add('repeat-long-line');
  return out;
}

const BLOCK_BARRIER_RE =
  /^(?:Showing lines |\[= repeat block above \(|\[(?:JSON|NDJSON|xml|csv-dict|tsv-dict|prefix \(|import |git-log|access-log|iso-log|logcat|syslog)|## Query \d+ |diff --git |@@ |\|.+\|$)/;
const BLOCK_NUM_SEARCH_RE = /^[ \t]*>?[ \t]*\d+[:-](?:\s|$)/;

function isBlockEligibleLine(line) {
  if (!line || !line.trim()) return true; // blank lines allowed strictly inside a block (not at boundaries)
  if (BLOCK_BARRIER_RE.test(line)) return false;
  if (BLOCK_NUM_SEARCH_RE.test(line)) return false;
  // Skip TSV/delimited table rows (>=2 tabs)
  const t1 = line.indexOf('\t');
  if (t1 !== -1 && line.indexOf('\t', t1 + 1) !== -1) return false;
  return true;
}

/**
 * SMART (perceptually lossless, backed by raw recall cache):
 * Deduplicates verbatim repeated multi-line blocks (3..24 lines, >=3 non-empty lines,
 * >=2 distinct non-empty lines, >=160B) across the same output (e.g. duplicate Gradle
 * debug+release+daemon test failures, repeated pytest/jest/cargo stack blocks, crash loops).
 * Always keeps the first occurrence verbatim and replaces subsequent exact copies with a
 * compact preview reference `[= repeat block above (NL, NB): <preview>]`.
 */
export function foldRepeatedBlocks(lines, rules) {
  const n = lines.length;
  if (n < 8) return { lines, folded: false };
  for (let i = 0; i < Math.min(5, n); i++) {
    if (lines[i].startsWith('Showing lines ')) return { lines, folded: false };
  }

  const MAX_BLOCK = 24;
  const MIN_CHARS = 160;
  const eligible = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    eligible[i] = isBlockEligibleLine(lines[i]) ? 1 : 0;
  }

  const isNonEmpty = (i) => lines[i].trim().length > 0;
  const triKey = (i) => `${lines[i]}\0${lines[i + 1]}\0${lines[i + 2]}`;

  const out = [];
  const emitted = new Uint8Array(n);
  const firstPosByTri = new Map();
  let changed = false;

  for (let i = 0; i < n; ) {
    if (i <= n - 3 && eligible[i] && eligible[i + 1] && eligible[i + 2] && isNonEmpty(i)) {
      const k3 = triKey(i);
      const cands = firstPosByTri.get(k3);
      if (cands) {
        let bestLen = 0;
        let bestChars = 0;
        for (let ci = 0; ci < cands.length; ci++) {
          const prev = cands[ci];
          let len = 0;
          let chars = 0;
          let nonEmpty = 0;
          const uniq = new Set();
          let validLen = 0;
          let validChars = 0;
          const maxLen = Math.min(MAX_BLOCK, i - prev, n - i);
          while (len < maxLen) {
            const pIdx = prev + len;
            const cIdx = i + len;
            if (!emitted[pIdx] || !eligible[cIdx] || lines[pIdx] !== lines[cIdx]) break;
            const ln = lines[cIdx];
            chars += ln.length + 1;
            const tr = ln.trim();
            if (tr.length > 0) {
              nonEmpty++;
              uniq.add(tr);
              if (len + 1 >= 3 && nonEmpty >= 3 && uniq.size >= 2 && chars >= MIN_CHARS) {
                validLen = len + 1;
                validChars = chars;
              }
            }
            len++;
          }
          if (validLen > bestLen || (validLen === bestLen && validChars > bestChars)) {
            bestLen = validLen;
            bestChars = validChars;
          }
        }

        if (bestLen >= 3) {
          const firstTrim = lines[i].trim();
          const preview = firstTrim.length > 52 ? `${firstTrim.slice(0, safePrefixEnd(firstTrim, 49)).trimEnd()}…` : firstTrim;
          const marker = `[= repeat block above (${bestLen}L, ${bestChars}B): ${preview}]`;
          if (marker.length < bestChars * 0.55) {
            out.push(marker);
            changed = true;
            i += bestLen;
            continue;
          }
        }
      }

      // Register trigram starting at i (only emitted lines will ever be referenced)
      const list = firstPosByTri.get(k3);
      if (!list) firstPosByTri.set(k3, [i]);
      else if (list.length < 4) list.push(i);
    }

    emitted[i] = 1;
    out.push(lines[i]);
    i++;
  }

  if (changed) rules.add('repeat-block');
  return { lines: changed ? out : lines, folded: changed };
}

export function normalizeLogSignature(line) {
  if (line.length < 14 || line.length > 5000) return line;
  const grepMatch = line.match(/^(?!\d{1,2}:\d{2}:\d{2})(\d+[:-])\s*(.*)$/);
  const candidate = grepMatch ? grepMatch[2] : line;
  let hasLogTs = false;

  let norm = candidate
    // Linux kernel dmesg monotonic timestamp (`[18420.105412] iwlwifi ...`)
    .replace(/^\[\s*\d+\.\d{3,6}\]\s+/, () => {
      hasLogTs = true;
      return '[<DMESG>] ';
    })
    // Go glog / klog (`I1213 21:18:55.578111  1415 file.go:816]`)
    .replace(/^([IWEF])\d{4}\s+\d{2}:\d{2}:\d{2}(?:\.\d+)?\s+\d+\s+/, (_, lvl) => {
      hasLogTs = true;
      return `${lvl}<GLOG> `;
    })
    // Android logcat (threadtime/time/brief, with or without hoisted MM-DD / HH:MM / PID / @N)
    .replace(/^(?:(?:\d{2}-\d{2}\s+)?(?:\d{2}:\d{2}:)?\d{2}\.\d+\s+(?:\d+\s+){0,2}([VDIWEFS])\b|([VDIWEFA])\/(?=@\d+|[^:\n]{1,48}:))/, (_, l1, l2) => {
      hasLogTs = true;
      return `<LOGCAT:${l1 || l2}>`;
    })
    // ISO-8601 / standard date-time
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, () => {
      hasLogTs = true;
      return '<TS>';
    })
    // HH:MM:SS(.mmm)
    .replace(/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, () => {
      hasLogTs = true;
      return '<TS>';
    });

  if (!hasLogTs) return line;

  norm = norm
    .replace(/\b([A-Za-z0-9_.-]+)\[\d+\]:/g, '$1[<PID>]:')
    .replace(/\b(?:pid|tid|uid)[=:]?\d+\b/gi, 'pid=<N>');

  return grepMatch ? `<LN>:${norm}` : norm;
}

/**
 * SMART: Collapses floods (>=5 consecutive lines) of filesystem traversal errors
 * (`find: '/vendor/...': Permission denied`, `grep: ...: No such file or directory`)
 * while preserving every real match before, between, and after error runs.
 */
export function foldFsErrorFloods(lines, rules) {
  const FS_ERR_RE =
    /^(?:\d+[:-]\s*)?([A-Za-z0-9_./\\-]+):\s+(?:cannot access\s+|cannot open[^:]*:\s+)?['"‘]?(.+?)['"’]?:\s+(Permission denied|Operation not permitted|No such file or directory|Not a directory|Transport endpoint is not connected|Device or resource busy|Read-only file system|Access is denied)\s*$/i;

  const out = [];
  let folded = false;
  for (let i = 0; i < lines.length; ) {
    const m0 = lines[i].length <= 600 ? lines[i].match(FS_ERR_RE) : null;
    if (m0) {
      const toolKey = m0[1].toLowerCase();
      const errKey = m0[3].toLowerCase();
      let j = i + 1;
      while (j < lines.length && lines[j].length <= 600) {
        const mj = lines[j].match(FS_ERR_RE);
        if (!mj || mj[1].toLowerCase() !== toolKey || mj[3].toLowerCase() !== errKey) break;
        j++;
      }
      const runLen = j - i;
      const isAccessErr = errKey === 'permission denied' || errKey === 'operation not permitted' || errKey === 'access is denied' || errKey === 'read-only file system';
      const minRun = isAccessErr ? 5 : 15;
      if (runLen >= minRun) {
        rules.add('fs-err-fold');
        folded = true;
        out.push(lines[i], lines[i + 1]);
        out.push(`  ... (${runLen - 3} more '${m0[3]}' lines from ${m0[1]} omitted)`);
        out.push(lines[j - 1]);
        i = j;
        continue;
      }
    }
    out.push(lines[i++]);
  }
  return { lines: out, folded };
}
/**
 * SMART (perceptually lossless, backed by raw recall cache):
 * Folds accidental long CLI `Usage:` / `Options:` help walls (>=25 lines) emitted on syntax/flag errors
 * while keeping the first 8 synopsis lines AND all surrounding error/runtime lines 100% intact.
 * Skipped whenever the command explicitly requested `--help` / `-h` / `help` / `man`.
 */
export function foldAccidentalUsageWalls(lines, rules, cmd = '') {
  if (/\s(?:--help|-h|--usage)\b|^\s*(?:man|help)\b|\bhelp\s*$/i.test(cmd)) {
    return { lines, folded: false };
  }
  const USAGE_START_RE = /^\s*usage:\s+\S/i;
  const HARD_STOP_RE = /^(?:Error:|ERROR:|FATAL|Exception|Starting:|Success\b|FAIL\b|Traceback|Command exited|===)/;
  const HELP_LINE_RE =
    /^(?:\s{2,}\S|\s*(?:-[a-zA-Z0-9]|--[a-zA-Z0-9]|\[<|\[-|<\w)|(?:Options|Commands|Subcommands|Arguments|Flags|Examples|Global Options|Common Options|Where|Available|Note|See also)\b.*:?\s*$|[a-zA-Z0-9_.-]+:\s+Options\b|[a-zA-Z0-9_.-]+\s+[a-zA-Z0-9|_-]+:\s+)/i;

  const out = [];
  let folded = false;
  for (let i = 0; i < lines.length; ) {
    if (USAGE_START_RE.test(lines[i])) {
      let j = i + 1;
      let nonEmpty = 1;
      let lastHelp = i;
      while (j < lines.length) {
        const l = lines[j];
        if (HARD_STOP_RE.test(l)) break;
        if (l.trim() === '') {
          // Allow blank lines inside a help wall only if followed by another help line
          let k = j + 1;
          while (k < lines.length && lines[k].trim() === '') k++;
          if (k < lines.length && !HARD_STOP_RE.test(lines[k]) && HELP_LINE_RE.test(lines[k])) {
            j++;
            continue;
          }
          break;
        }
        if (HELP_LINE_RE.test(l)) {
          nonEmpty++;
          lastHelp = j;
          j++;
        } else {
          // Allow short unindented prose note inside a help wall if followed within 3 lines by another CLI help/option line
          let bridged = false;
          for (let k = j + 1; k < Math.min(lines.length, j + 4); k++) {
            if (HARD_STOP_RE.test(lines[k])) break;
            if (HELP_LINE_RE.test(lines[k])) {
              bridged = true;
              break;
            }
          }
          if (bridged) {
            nonEmpty++;
            lastHelp = j;
            j++;
          } else {
            break;
          }
        }
      }
      const blockLen = lastHelp - i + 1;
      if (blockLen >= 55 && nonEmpty >= 40) {
        rules.add('usage-wall');
        folded = true;
        const keep = 14;
        for (let k = i; k < i + keep; k++) out.push(lines[k]);
        out.push(`  ... (${blockLen - keep} CLI usage/help lines omitted)`);
        i = lastHelp + 1;
        continue;
      }
    }
    out.push(lines[i++]);
  }
  return { lines: out, folded };
}

/**
 * STRICT (100% reversible): Hoists repeated date, timezone, HTTP version, and `- -` ident/user
 * across Nginx/Apache/Caddy/CLF/Combined access logs while keeping every non-matching line verbatim.
 */
export function foldAccessLogHeaders(lines, rules) {
  if (lines.length < 6) return lines;
  if (lines[0] && lines[0].startsWith('[access-log ')) return lines;

  const CLF_RE =
    /^(\S+)\s+(\S+)\s+(\S+)\s+\[(\d{2}\/[A-Za-z]{3}\/\d{4}):(\d{2}:\d{2}:\d{2})\s+([+-]\d{4})\]\s+"([A-Z]+)\s+(\S+)\s+(HTTP\/[\d.]+)"\s+(\d{3})\s+(\S+)(.*)$/;

  let sampled = 0;
  let probeHits = 0;
  for (let i = 0; i < lines.length && sampled < 40; i++) {
    const l = lines[i];
    if (!l || l.length < 30) continue;
    sampled++;
    if (l.includes(' HTTP/') && l.includes(' [') && CLF_RE.test(l)) probeHits++;
  }
  if (probeHits < 3) return lines;

  const parsed = new Array(lines.length);
  let matchedCount = 0;
  const dateCounts = new Map();
  const tzCounts = new Map();
  const protoCounts = new Map();
  let dashIdentCount = 0;

  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l || l.length < 30 || !l.includes(' HTTP/')) {
      parsed[i] = null;
      continue;
    }
    const m = l.match(CLF_RE);
    parsed[i] = m;
    if (!m) continue;
    matchedCount++;
    if (m[2] === '-' && m[3] === '-') dashIdentCount++;
    dateCounts.set(m[4], (dateCounts.get(m[4]) || 0) + 1);
    tzCounts.set(m[6], (tzCounts.get(m[6]) || 0) + 1);
    protoCounts.set(m[9], (protoCounts.get(m[9]) || 0) + 1);
  }
  if (matchedCount < 6) return lines;

  const pickDom = (map) => {
    let best = '';
    let cnt = 0;
    for (const [k, c] of map.entries()) {
      if (c > cnt) {
        best = k;
        cnt = c;
      }
    }
    return cnt >= matchedCount * 0.8 ? best : '';
  };

  const domDate = pickDom(dateCounts);
  const domTz = pickDom(tzCounts);
  const domProto = pickDom(protoCounts);
  const domDashIdent = dashIdentCount >= matchedCount * 0.8;

  const hdrParts = [];
  if (domDate) hdrParts.push(`date=${domDate}`);
  if (domTz) hdrParts.push(`tz=${domTz}`);
  if (domProto) hdrParts.push(`proto=${domProto}`);
  if (domDashIdent) hdrParts.push('ident=- -');
  if (!hdrParts.length) return lines;

  const legend = `[access-log ${hdrParts.join(' ')}]`;
  let savedEst = -(legend.length + 1);
  const out = new Array(lines.length);
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const m = parsed[i];
    if (!m) {
      out[i] = l;
      continue;
    }
    const identPart = domDashIdent && m[2] === '-' && m[3] === '-' ? '' : `${m[2]} ${m[3]} `;
    const datePart = domDate && m[4] === domDate ? '' : `${m[4]}:`;
    const tzPart = domTz && m[6] === domTz ? '' : ` ${m[6]}`;
    const protoPart = domProto && m[9] === domProto ? '' : ` ${m[9]}`;
    const compact = `${m[1]} ${identPart}${datePart}${m[5]}${tzPart} ${m[7]} ${m[8]}${protoPart} ${m[10]} ${m[11]}${m[12]}`;
    savedEst += l.length - compact.length;
    out[i] = compact;
  }

  if (savedEst < 80) return lines;
  rules.add('access-log-hdr');
  return [legend, ...out];
}

function toShortIsoDate(dateStr) {
  const isoM = dateStr.match(/^(\d{4}-\d{2}-\d{2})\b/);
  if (isoM) return isoM[1];
  const rfcM = dateStr.match(/^[A-Za-z]{3}\s+([A-Za-z]{3})\s+(\d{1,2})\s+\d{2}:\d{2}:\d{2}\s+(\d{4})/);
  if (rfcM) {
    const months = { Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06', Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12' };
    const mm = months[rfcM[1]];
    if (mm) return `${rfcM[3]}-${mm}-${rfcM[2].padStart(2, '0')}`;
  }
  return dateStr;
}

const COMMIT_RE = /^commit ([0-9a-f]{40})(?:\s+(\([^)]+\)))?$/;
const ONELINE_RE = /^([0-9a-f]{7,40})\s+(\d{4}-\d{2}-\d{2})\s+(.+)$/;

export function gitLogShortIds(lines) {
  // Compare all visible headers, even those in a different section or left verbatim.
  const ids = [];
  for (const line of lines) {
    const m = /^(?:commit )?([0-9a-f]{7,64})(?=\s|$)/.exec(line);
    if (m) ids.push(m[1]);
  }
  // A longest shared prefix always occurs with a sorted neighbor.
  ids.sort();
  const shortIds = new Map();
  let prevShared = 0;
  for (let i = 0; i < ids.length; i++) {
    const sha = ids[i];
    const next = ids[i + 1];
    let nextShared = 0;
    while (nextShared < sha.length && sha[nextShared] === next?.[nextShared]) nextShared++;
    // For identical IDs, slice keeps the entire string.
    shortIds.set(sha, sha.slice(0, Math.max(8, prevShared + 1, nextShared + 1)));
    prevShared = nextShared;
  }
  return shortIds;
}

/**
 * MIXED (`lossless` + `smart`):
 *  - Sub-format A: Standard multi-line `git log` (`commit <40-hex>` blocks).
 *    In `lossless`, hoists uniform tz and builds `@1..@24` author aliases while keeping full SHA/body/stat.
 *    In `smart`, uses the shortest unique visible commit prefix (at least 8 hex digits, full if ambiguous),
 *    followed by date, author/alias and subject. Folds extra body lines and preserves summary stat lines.
 *  - Sub-format B: Tabular/oneline `git log` (`<sha7-40> <YYYY-MM-DD> <rest>`).
 *    100% lossless in both modes: groups consecutive same-date commits under `[YYYY-MM-DD]` and aliases repeated authors.
 */
export function foldGitLog(lines, rules, mode = 'smart', sharedIds) {
  if (lines.length < 6 || (lines[0] && lines[0].startsWith('[git-log'))) {
    return { lines, folded: false, usedSmart: false };
  }

  // --- Sub-format A: Multi-line `commit <40-hex>` ---
  const AUTHOR_RE = /^Author:\s+(.+)$/;
  const DATE_RE = /^Date:\s+(.+)$/;
  const MERGE_RE = /^Merge:\s+(.+)$/;
  const STAT_SUMMARY_RE = /^\s*\d+\s+files?\s+changed\b/;
  const STAT_FILE_RE = /^\s*\S+\s+\|\s+\d+(?:\s+[+-]+)?\s*$/;

  const commitIdxs = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('commit ') && COMMIT_RE.test(lines[i])) {
      commitIdxs.push(i);
    }
  }

  if (commitIdxs.length >= 4) {
    const blocks = [];
    let validBlocks = 0;
    for (let b = 0; b < commitIdxs.length; b++) {
      const start = commitIdxs[b];
      const end = b + 1 < commitIdxs.length ? commitIdxs[b + 1] : lines.length;
      const cm = lines[start].match(COMMIT_RE);
      let k = start + 1;
      let merge = '';
      if (k < end && MERGE_RE.test(lines[k])) {
        merge = lines[k].match(MERGE_RE)[1].trim();
        k++;
      }
      const am = k < end ? lines[k].match(AUTHOR_RE) : null;
      const dm = am && k + 1 < end ? lines[k + 1].match(DATE_RE) : null;
      if (!am || !dm) {
        blocks.push({ sha: cm[1], raw: lines.slice(start, end) });
        continue;
      }
      validBlocks++;
      k += 2;
      const bodyLines = [];
      const statFileLines = [];
      const statSummary = [];
      for (; k < end; k++) {
        const l = lines[k];
        if (STAT_SUMMARY_RE.test(l)) statSummary.push(l.trim());
        else if (STAT_FILE_RE.test(l)) statFileLines.push(l.trim());
        else if (l.trim() !== '') bodyLines.push(l.replace(/^    /, '  '));
      }
      blocks.push({
        sha: cm[1],
        refs: cm[2] ? ` ${cm[2]}` : '',
        merge,
        author: am[1].trim(),
        date: dm[1].trim(),
        bodyLines,
        statFileLines,
        statSummary
      });
    }

    if (validBlocks >= 4) {
      const origLen = lines.slice(commitIdxs[0]).reduce((s, l) => s + l.length + 1, 0);
      const preamble = lines.slice(0, commitIdxs[0]);
      const parsedBlocks = blocks.filter((b) => !b.raw);

      // Optional uniform timezone hoisting (lossless)
      const tzCounts = new Map();
      for (const b of parsedBlocks) {
        const tzm = b.date.match(/\s+([+-]\d{4})$/);
        if (tzm) tzCounts.set(tzm[1], (tzCounts.get(tzm[1]) || 0) + 1);
      }
      let domTz = '';
      let domTzCnt = 0;
      for (const [tz, c] of tzCounts.entries()) {
        if (c > domTzCnt) {
          domTz = tz;
          domTzCnt = c;
        }
      }
      if (domTzCnt < parsedBlocks.length * 0.85) domTz = '';

      const normAuthor = (a) => (mode === 'smart' ? a.replace(/\s*<[^>]+>\s*$/, '').trim() : a);
      const authorCounts = new Map();
      for (const b of parsedBlocks) {
        const na = normAuthor(b.author);
        authorCounts.set(na, (authorCounts.get(na) || 0) + 1);
      }
      const minAuthLen = mode === 'smart' ? 8 : 10;
      const authorAliases = new Map();
      const aliasEntries = [];
      for (const [name, cnt] of [...authorCounts.entries()].sort((a, b) => b[1] - a[1])) {
        if (aliasEntries.length >= 24) break;
        if (cnt >= 3 && name.length >= minAuthLen) {
          const alias = `@${aliasEntries.length + 1}`;
          authorAliases.set(name, alias);
          aliasEntries.push(`${alias}=${name}`);
        }
      }

      const bodyOut = [];
      if (mode === 'lossless') {
        const hdr = `[git-log format="sha | author | date"${domTz ? ` tz=${domTz}` : ''}]`;
        bodyOut.push(hdr);
        if (aliasEntries.length) bodyOut.push(`[git-log @: ${aliasEntries.join(' ')}]`);
        for (const b of blocks) {
          if (b.raw) {
            bodyOut.push(...b.raw);
            continue;
          }
          const a = authorAliases.get(b.author) || b.author;
          const d = domTz && b.date.endsWith(` ${domTz}`) ? b.date.slice(0, -(domTz.length + 1)) : b.date;
          bodyOut.push(`${b.sha}${b.refs} | ${a} | ${d}`);
          if (b.merge) bodyOut.push(`  Merge: ${b.merge}`);
          for (const bl of b.bodyLines) bodyOut.push(bl);
          for (const sf of b.statFileLines) bodyOut.push(`  ${sf}`);
          for (const ss of b.statSummary) bodyOut.push(`  ${ss}`);
        }
      } else {
        bodyOut.push('[git-log compact]');
        if (aliasEntries.length) bodyOut.push(`[git-log @: ${aliasEntries.join(' ')}]`);
        const shortIds = sharedIds ?? gitLogShortIds(lines);
        const keepBody = parsedBlocks.length < 6;
        const keepFiles = parsedBlocks.length < 15;
        for (const b of blocks) {
          if (b.raw) {
            bodyOut.push(...b.raw);
            continue;
          }
          const na = normAuthor(b.author);
          const a = authorAliases.get(na) || na;
          const d = toShortIsoDate(b.date);
          const subj = b.bodyLines[0] ? b.bodyLines[0].trim() : '';
          bodyOut.push(`${shortIds.get(b.sha) ?? b.sha}${b.refs} ${d} ${a} ${subj}`.trimEnd());
          if (b.bodyLines.length > 1) {
            if (keepBody) {
              for (let i = 1; i < b.bodyLines.length; i++) bodyOut.push(b.bodyLines[i]);
            } else {
              bodyOut.push(`  (+${b.bodyLines.length - 1} body lines)`);
            }
          }
          if (keepFiles) {
            for (const sf of b.statFileLines) bodyOut.push(`  ${sf}`);
          }
          for (const ss of b.statSummary) bodyOut.push(`  ${ss}`);
        }
      }

      const newLen = bodyOut.reduce((s, l) => s + l.length + 1, 0);
      if (origLen - newLen >= 80 && newLen < origLen) {
        rules.add('git-log');
        return { lines: [...preamble, ...bodyOut], folded: true, usedSmart: mode === 'smart' };
      }
    }
  }

  // --- Sub-format B: Tabular/oneline `git log` (`<sha7-40> <YYYY-MM-DD> <rest>`) ---
  let nonEmpty = 0;
  let matched = 0;
  const parsedOne = new Array(lines.length);
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l || l.trim() === '') {
      parsedOne[i] = null;
      continue;
    }
    nonEmpty++;
    const m = l.match(ONELINE_RE);
    parsedOne[i] = m;
    if (m) matched++;
  }

  if (matched >= 8 && matched >= nonEmpty * 0.8) {
    // Detect optional repeated Author prefix in `<rest>` (avoiding `feat:` / `fix:` / `Merge `)
    const AUTH_PFX_RE = /^([A-Z][A-Za-z.-]+(?:\s+[A-Z][A-Za-z.-]+){1,2})\s+(.+)$/;
    const authCounts = new Map();
    const rowAuth = new Array(lines.length).fill(null);
    let authMatchedRows = 0;
    for (let i = 0; i < lines.length; i++) {
      const m = parsedOne[i];
      if (!m) continue;
      const am = m[3].match(AUTH_PFX_RE);
      if (am && !am[1].includes(':') && !am[1].startsWith('Merge ')) {
        rowAuth[i] = { name: am[1], msg: am[2] };
        authCounts.set(am[1], (authCounts.get(am[1]) || 0) + 1);
      }
    }
    const repAuthors = [...authCounts.entries()]
      .filter(([name, cnt]) => cnt >= 4 && name.length >= 8)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 24);
    const repSet = new Set(repAuthors.map(([n]) => n));
    for (let i = 0; i < lines.length; i++) {
      if (rowAuth[i] && repSet.has(rowAuth[i].name)) authMatchedRows++;
    }
    const authorAliases = new Map();
    const aliasEntries = [];
    if (repAuthors.length >= 2 && authMatchedRows >= matched * 0.7) {
      for (let i = 0; i < repAuthors.length; i++) {
        const alias = `@${i + 1}`;
        authorAliases.set(repAuthors[i][0], alias);
        aliasEntries.push(`${alias}=${repAuthors[i][0]}`);
      }
    }

    const out = [aliasEntries.length ? `[git-log by-date | ${aliasEntries.join(' ')}]` : '[git-log by-date]'];
    const fmtRest = (i) => {
      const ra = rowAuth[i];
      if (ra && authorAliases.has(ra.name)) return `${authorAliases.get(ra.name)} ${ra.msg}`;
      return parsedOne[i][3];
    };

    for (let i = 0; i < lines.length; ) {
      const m = parsedOne[i];
      if (!m) {
        out.push(lines[i++]);
        continue;
      }
      const date = m[2];
      let j = i + 1;
      while (j < lines.length && parsedOne[j] && parsedOne[j][2] === date) j++;
      if (j - i >= 2) {
        out.push(`[${date}]`);
        for (let k = i; k < j; k++) {
          out.push(`${parsedOne[k][1]} ${fmtRest(k)}`);
        }
      } else {
        out.push(`${m[1]} ${date} ${fmtRest(i)}`);
      }
      i = j;
    }

    const origLen = lines.reduce((s, l) => s + l.length + 1, 0);
    const newLen = out.reduce((s, l) => s + l.length + 1, 0);
    if (origLen - newLen >= 80 && newLen < origLen) {
      rules.add('git-log');
      return { lines: out, folded: true, usedSmart: false };
    }
  }

  return { lines, folded: false, usedSmart: false };
}

const EXP_NUM_RE = /(?<![A-Za-z0-9_\/\\])[+-]?(?:0[xX][0-9a-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
const EXP_SKIP_NUM_LINE_RE =
  /^(?:\s*>?\s*\d+(?:,\d+)*[:-](?:\s|$)|[+-]|\[|\s*\.\.\.\s*\(|\s*[0-9a-f]{7,40}\s|\s*[\{\|])|[^\s:]+:\d+:|\bHTTP\/[12](?:\.\d)?"\s+[45]\d\d\b|\b(?:ERROR|FATAL|CRITICAL|SEVERE|WARN|WARNING|FAIL|FAILED|FAILURE|ASSERT|AssertionError|TypeError|SyntaxError|ReferenceError|Exception|Traceback|panic|Timeout|OOM|killed|refused|denied|rejected|mismatch|not ok)\b|(?:ОШИБКА|ФАТАЛЬНО):|✖/i;

function extractNumericTemplateParts(line) {
  if (!line || line.length < 16 || line.length > 1024 || line.includes('#') || line.includes('\t')) return null;
  if (EXP_SKIP_NUM_LINE_RE.test(line)) return null;
  const fragments = [];
  const values = [];
  let prev = 0;
  let shapeLen = 0;
  EXP_NUM_RE.lastIndex = 0;
  let m;
  while ((m = EXP_NUM_RE.exec(line)) !== null) {
    if (values.length >= 10) return null;
    let start = m.index;
    const tok = m[0];
    if ((tok[0] === '+' || tok[0] === '-') && start > 0 && /[A-Za-z0-9._]/.test(line[start - 1])) {
      start += 1;
    }
    const frag = line.slice(prev, start);
    fragments.push(frag);
    shapeLen += frag.length;
    values.push(line.slice(start, m.index + tok.length));
    prev = m.index + tok.length;
  }
  if (!values.length) return null;
  const tail = line.slice(prev);
  fragments.push(tail);
  shapeLen += tail.length;
  if (shapeLen < 12) return null;
  return { sig: fragments.join('\0'), fragments, values };
}

function findNumericRunSpikes(run) {
  const spikes = new Set();
  if (run.length < 5) return spikes;
  const nCols = run[0].values.length;
  for (let col = 0; col < nCols; col++) {
    const nums = [];
    let allFinite = true;
    for (let r = 0; r < run.length; r++) {
      const raw = run[r].values[col];
      if (raw.startsWith('0x') || raw.startsWith('0X')) {
        allFinite = false;
        break;
      }
      const v = Number(raw);
      if (!Number.isFinite(v)) {
        allFinite = false;
        break;
      }
      nums.push(v);
    }
    if (!allFinite) continue;
    const sorted = [...nums].sort((a, b) => a - b);
    const q1 = sorted[Math.floor(sorted.length * 0.25)];
    const med = sorted[Math.floor(sorted.length * 0.5)];
    const q3 = sorted[Math.floor(sorted.length * 0.75)];
    const iqr = q3 - q1;
    if (q3 <= 0) continue;
    const thresh = Math.max(med * 3, q3 + Math.max(iqr * 4, 50));
    const colSpikes = [];
    for (let r = 0; r < nums.length; r++) {
      if (nums[r] > thresh) colSpikes.push(r);
    }
    if (colSpikes.length > 0 && colSpikes.length <= Math.max(1, Math.floor(run.length * 0.2))) {
      for (const idx of colSpikes) spikes.add(idx);
    }
  }
  return spikes;
}

/**
 * SMART (default-on, backed by raw recall cache): Folds 5+ consecutive metric/log lines
 * that share an identical non-numeric template and differ only in numbers.
 * Preserves TSV/JSON/git-log/code/error lines and splits around IQR metric spikes verbatim.
 */
export function foldNumericTemplates(lines, rules) {
  if (!lines || lines.length < 5) return { lines, folded: false };
  for (let i = 0; i < Math.min(5, lines.length); i++) {
    if (lines[i].startsWith('Showing lines ') || lines[i].startsWith('[git-log')) {
      return { lines, folded: false };
    }
  }

  const emitSegment = (segStart, segRun, out) => {
    if (segRun.length < 5) {
      for (let k = 0; k < segRun.length; k++) out.push(lines[segStart + k]);
      return false;
    }
    const p0 = segRun[0];
    const varying = [];
    for (let col = 0; col < p0.values.length; col++) {
      const firstVal = p0.values[col];
      if (segRun.some((r) => r.values[col] !== firstVal)) varying.push(col);
    }
    if (varying.length === 0) {
      for (let k = 0; k < segRun.length; k++) out.push(lines[segStart + k]);
      return false;
    }
    const varySet = new Set(varying);
    let tpl = p0.fragments[0];
    for (let col = 0; col < p0.values.length; col++) {
      tpl += (varySet.has(col) ? '#' : p0.values[col]) + p0.fragments[col + 1];
    }
    const block = [
      `[numeric-template: ${segRun.length} rows | # = varying cols]`,
      tpl,
      ...segRun.map((r) => varying.map((col) => r.values[col]).join(' '))
    ];
    let origLen = 0;
    for (let k = 0; k < segRun.length; k++) origLen += lines[segStart + k].length + 1;
    const newLen = block.reduce((acc, l) => acc + l.length + 1, 0);
    if (origLen - newLen >= 80 && newLen <= origLen * 0.80) {
      out.push(...block);
      return true;
    }
    for (let k = 0; k < segRun.length; k++) out.push(lines[segStart + k]);
    return false;
  };

  const out = [];
  let folded = false;
  for (let i = 0; i < lines.length; ) {
    // Never touch already-grouped `[prefix (` or `[numeric-template:` blocks
    if (lines[i].startsWith('[prefix (') || lines[i].startsWith('[numeric-template:')) {
      out.push(lines[i++]);
      while (i < lines.length && lines[i].startsWith('  ')) out.push(lines[i++]);
      continue;
    }
    const p0 = extractNumericTemplateParts(lines[i]);
    if (!p0) {
      out.push(lines[i++]);
      continue;
    }
    const run = [p0];
    let j = i + 1;
    while (j < lines.length) {
      const pj = extractNumericTemplateParts(lines[j]);
      if (!pj || pj.sig !== p0.sig) break;
      run.push(pj);
      j++;
    }
    if (run.length >= 5) {
      const spikes = findNumericRunSpikes(run);
      if (spikes.size === 0) {
        if (emitSegment(i, run, out)) folded = true;
      } else {
        let segOff = 0;
        for (let r = 0; r <= run.length; r++) {
          if (r === run.length || spikes.has(r)) {
            if (r > segOff) {
              if (emitSegment(i + segOff, run.slice(segOff, r), out)) folded = true;
            }
            if (r < run.length) out.push(lines[i + r]);
            segOff = r + 1;
          }
        }
      }
    } else {
      for (let k = i; k < j; k++) out.push(lines[k]);
    }
    i = j;
  }
  if (folded) rules.add('numeric-template');
  return { lines: folded ? out : lines, folded };
}

const CRITICAL_KEEP_RE =
  /\b(?:ERROR|FATAL|CRITICAL|SEVERE|PANIC|FAIL|FAILED|Exception|Traceback|BUILD FAILED|FAILURE:|test result:|Summary \[)\b/i;

const SUMMARY_TAIL_RE =
  /^\s*(?:=*\s*\d+\s+(?:passed|failed|skipped|errors?)\b|test result:|tests run:|all checks passed|BUILD (?:SUCCESSFUL|FAILED))/i;

/**
 * Computes hashes only for lines that appear verbatim in both `rawText` and `finalText`
 * (so synthetic markers are never indexed into the cross-output ring buffer).
 */
export function extractVerbatimHashes(rawText, finalText, hashFn) {
  if (!rawText || !finalText || typeof hashFn !== 'function') return [];
  const rawSet = new Set(rawText.replace(/\r\n/g, '\n').split('\n'));
  const shown = finalText.replace(/\r\n/g, '\n').split('\n');
  const out = [];
  for (let i = 0; i < shown.length && out.length < 1200; i++) {
    const l = shown[i];
    out.push(rawSet.has(l) ? hashFn(l) : '');
  }
  return out;
}

/**
 * Smart rule (enabled by default): Folds contiguous blocks (>=6 lines, >=180 chars)
 * already shown verbatim in recent shell outputs for the same (host, session, cwd).
 */
export function foldCrossOutputRepeats(lines, previousEntries, rules, hashFn) {
  if (!lines || lines.length < 8 || lines.length > 1200) return { lines, folded: false };
  if (!Array.isArray(previousEntries) || !previousEntries.length || typeof hashFn !== 'function') {
    return { lines, folded: false };
  }
  const n = lines.length;
  const curHashes = lines.map((l) => hashFn(l));
  const curSet = new Set(curHashes);
  const index = new Map();
  let possible = false;

  for (let pIdx = 0; pIdx < previousEntries.length; pIdx++) {
    const prev = previousEntries[pIdx]?.hashes;
    if (!Array.isArray(prev)) continue;
    for (let j = 0; j < prev.length; j++) {
      const h = prev[j];
      if (!h || !curSet.has(h)) continue;
      let list = index.get(h);
      if (!list) {
        list = [];
        index.set(h, list);
      }
      if (list.length < 12) {
        list.push([pIdx, j]);
        possible = true;
      }
    }
  }
  if (!possible) return { lines, folded: false };

  const protectedMask = lines.map((l) => CRITICAL_KEEP_RE.test(l));
  for (let i = Math.max(0, n - 10); i < n; i++) {
    if (SUMMARY_TAIL_RE.test(lines[i])) protectedMask[i] = true;
  }

  const out = [];
  let folded = false;
  let i = 0;
  while (i < n) {
    if (protectedMask[i]) {
      out.push(lines[i++]);
      continue;
    }
    const candidates = index.get(curHashes[i]);
    if (!candidates) {
      out.push(lines[i++]);
      continue;
    }
    let bestLen = 0;
    for (const [pIdx, j] of candidates) {
      const prev = previousEntries[pIdx].hashes;
      const limit = Math.min(n - i, prev.length - j);
      if (limit <= bestLen) continue;
      let k = 0;
      while (k < limit && !protectedMask[i + k] && curHashes[i + k] === prev[j + k]) k++;
      if (k > bestLen) bestLen = k;
    }
    if (bestLen >= 6) {
      const edge = bestLen >= 8 ? 1 : 0;
      const start = i + edge;
      const end = i + bestLen - edge;
      let blockChars = 0;
      for (let k = start; k < end; k++) blockChars += lines[k].length + 1;
      if (end > start && blockChars >= 180) {
        if (edge) out.push(lines[i]);
        out.push(`  ... (${end - start} lines L${start + 1}-L${end} repeated from recent shell output)`);
        if (edge) out.push(lines[i + bestLen - 1]);
        folded = true;
        rules.add('cross-output-dedup');
        i += bestLen;
        continue;
      }
    }
    out.push(lines[i++]);
  }
  return { lines: folded ? out : lines, folded };
}
