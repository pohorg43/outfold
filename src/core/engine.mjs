/**
 * Pure, zero-IO 4-phase output compression engine for `outfold`.
 *
 * Phases:
 *   1. Classify    — binary / already-filtered / unified diff / pure JSON / huge structured log
 *   2. Reversible  — format & dictionary passes (`lossless` + `smart`)
 *   3. Smart       — perceptually lossless tables, build/stack/log folding & adaptive budget (`smart`)
 *   4. Post-Guard  — non-expansion, JSON validity (in `lossless`), diff hunk integrity
 */

import { classifyContent, computeDiffLineMask, isBinaryBuffer } from './classify.mjs';
import { enforcePostGuards } from './guards.mjs';
import { createRuleGate, CATEGORIES, OPT_IN_RULES, ALL_RULES, CATEGORY_IDS, RULE_TO_CATEGORY } from './registry.mjs';
import { detectAlreadyFiltered } from '../policy/foreign-filters.mjs';

import { ANSI_RE, DIVIDER_RE, trimTrailingHorizWs, collapsePaddingOutsideQuotes, collapseDotLeaders, foldLsLongListings, revealHiddenUnicode } from '../rules/terminal.mjs';
import { foldRepeatedDeepPathPrefix, foldRepeatedUrlPrefix, foldRepeatedSymbols, foldRepeatedLiterals, foldDelimitedTableDict, foldRepeatedLinePrefixes, foldGrepByFile, foldSameValueSuffixRuns, foldPathTree, foldDiffHeaders, foldSearchResults } from '../rules/paths-dicts.mjs';
import { tryCompactJsonBlock, compactEmbeddedJsonBlocks, compactNdjsonLines, foldAsciiTables, foldStructRecords, foldXmlTables, foldNdjsonTables, foldWebMarkdown } from '../rules/structured.mjs';
import { foldPipSatisfied, dedupPythonWarnings, foldPytestPassed, foldGradleTasks, foldAptProgress, foldBuildProgress, foldDotnetMsbuild, foldDockerBuildkit, foldTestRunners, foldBlockProgress, foldCompilerDiagnostics } from '../rules/builds-tests.mjs';
import { foldSyslogHeaders, foldLogcatHeaders, foldIsoLogHeaders, foldAccessLogHeaders, foldGitLog, foldRepeatedLongLines, normalizeLogSignature, foldFsErrorFloods, foldAccidentalUsageWalls, foldNumericTemplates, extractVerbatimHashes, foldCrossOutputRepeats } from '../rules/logs-errors.mjs';
import { foldPythonTracebacks, foldJvmStackTraces, foldNodeStackTraces, foldPsAndJvmNoise, foldPsProcessRows } from '../rules/stacks-procs.mjs';
import { matchUniformHexLine, foldElfLeadingZeros, foldDisasmSelfSymbols, foldDisasmNopSleds, foldDisasmOpcodes, foldJavapBoilerplate } from '../rules/binary-re.mjs';
import { rleRepeatedArrayLiterals, foldMiddleToBudget, foldDiffToBudget } from '../rules/budgets.mjs';

export { CATEGORIES, OPT_IN_RULES, ALL_RULES, CATEGORY_IDS, RULE_TO_CATEGORY, createRuleGate, isBinaryBuffer };

const noopSaveRaw = () => ({ path: '', truncated: false, savedBytes: 0, totalBytes: 0 });
const defaultFormatRecall = (info) => (info?.path ? `full output: ${info.path}` : '');

export function createEngine(config = {}, deps = {}) {
  const homeDir = deps.homeDir ?? '';
  const saveRaw = typeof deps.saveRaw === 'function' ? deps.saveRaw : noopSaveRaw;
  const formatRecall = typeof deps.formatRecallLabel === 'function' ? deps.formatRecallLabel : defaultFormatRecall;
  const customRules = Array.isArray(deps.customRules) ? deps.customRules : [];

  function process(rawText, ctx = {}) {
    if (typeof rawText !== 'string' || !rawText.length) {
      return { text: rawText || '', changed: false, rawChars: 0, outChars: 0, savedChars: 0, rules: [], rawPath: '' };
    }
    const rawChars = rawText.length;
    const mode = ctx.mode || config.mode || 'smart';
    if (mode === 'off') {
      return { text: rawText, changed: false, rawChars, outChars: rawChars, savedChars: 0, rules: [], rawPath: '' };
    }

    // Code Mode protection: leave valid whole JSON byte-for-byte intact
    if (ctx.preserveJson === true) {
      try {
        JSON.parse(rawText);
        return { text: rawText, changed: false, rawChars, outChars: rawChars, savedChars: 0, rules: [], rawPath: '' };
      } catch {}
    }

    // Idempotency & foreign-plugin coexistence: never re-fold already-filtered outputs
    if (!ctx.allowRefold && detectAlreadyFiltered(rawText)) {
      return { text: rawText, changed: false, rawChars, outChars: rawChars, savedChars: 0, rules: [], rawPath: '' };
    }

    const allow = createRuleGate({
      disabledCategories: ctx.disabledCategories ?? config.categories?.disabled ?? [],
      disabledRules: ctx.disabledRules ?? config.rules?.disabled ?? [],
      enabledRules: ctx.enabledRules ?? config.rules?.enabled ?? []
    });

    const rules = new Set();
    const hadTrailingNewline = rawText.endsWith('\n');
    let text = rawText;
    let needsRawRecall = false;
    let rawPath = '';

    const persistRecall = () => {
      if (ctx.persistRaw === false || config.rawCache?.enabled === false) {
        return { path: '', truncated: false, savedBytes: 0, totalBytes: 0 };
      }
      return saveRaw(rawText, config.rawCache);
    };

    // Phase 2a: ANSI, opt-in hidden-unicode, \r progress
    if (allow('ansi')) {
      const noAnsi = text.replace(ANSI_RE, '');
      if (noAnsi.length !== text.length) {
        rules.add('ansi');
        text = noAnsi;
      }
    }
    if (allow('hidden-unicode')) {
      const revealed = revealHiddenUnicode(text);
      if (revealed !== null) {
        rules.add('hidden-unicode');
        text = revealed;
      }
    }
    if (allow('cr-progress') && text.includes('\r')) {
      const normalized = text
        .replace(/\r\n/g, '\n')
        .split('\n')
        .map((line) => {
          if (!line.includes('\r')) return line;
          const segs = line.split('\r');
          for (let i = segs.length - 1; i >= 0; i--) {
            if (segs[i].length > 0) return segs[i];
          }
          return '';
        })
        .join('\n');
      if (normalized.length !== text.length) {
        rules.add('cr-progress');
        text = normalized;
      }
    }

    // Phase 2b: Pure JSON fast path
    const jsonBudget = Number(ctx.maxChars ?? config.budgets?.maxChars) || 24000;
    const pureJ = tryCompactJsonBlock(text, mode, allow, { maxChars: jsonBudget });
    if (pureJ) {
      rules.add(pureJ.kind);
      let body = pureJ.text;
      if (pureJ.kind === 'json-table') {
        if (allow('url-prefix')) body = foldRepeatedUrlPrefix(body, rules);
        const rawInfo = persistRecall();
        rawPath = rawInfo.path;
        const recallLabel = rawInfo.truncated ? formatRecall(rawInfo) : rawPath ? `full raw JSON: ${rawPath}` : '';
        const tLines = body.split('\n');
        const maxLines = allow('head-tail-fold') ? (Number(ctx.maxLines ?? config.budgets?.maxLines) || 400) : Infinity;
        const maxChars = allow('char-budget') ? (Number(ctx.maxChars ?? config.budgets?.maxChars) || 24000) : Infinity;
        const recallNote = recallLabel ? ` — ${recallLabel}` : '';
        const foldedTbl =
          Number.isFinite(maxLines) || Number.isFinite(maxChars)
            ? foldMiddleToBudget(tLines, rules, {
                maxLines,
                maxChars,
                isTable: true,
                makeMarker: (omitted) => `  ... (${omitted} middle table rows omitted${recallNote})`
              })
            : null;
        if (foldedTbl) {
          if (!allow('char-budget')) rules.delete('char-budget');
          body = foldedTbl.join('\n');
        } else if (recallLabel) {
          body += `\n[${recallLabel}]`;
        }
      }
      const candidate = body + (hadTrailingNewline ? '\n' : '');
      const guard = enforcePostGuards(rawText, candidate, {
        mustStayValidJson: pureJ.kind === 'json-compact',
        hadRules: rules.size > 0
      });
      if (!guard.ok) {
        return { text: rawText, changed: false, rawChars, outChars: rawChars, savedChars: 0, rules: [], rawPath: '' };
      }
      return {
        text: guard.text,
        changed: true,
        rawChars,
        outChars: guard.text.length,
        savedChars: rawChars - guard.text.length,
        rules: [...rules],
        rawPath
      };
    }

    // Already-folded outfold JSON table / summary — preserve intact even when allowRefold=true
    if (
      (text.startsWith('[') || text.startsWith('{')) &&
      /(?:^|\n)\[JSON[^\n\]]* -> (?:TSV|summary):/.test(text.slice(0, 4096))
    ) {
      return { text: rawText, changed: false, rawChars, outChars: rawChars, savedChars: 0, rules: [], rawPath: '' };
    }

    // Phase 1: Classify non-JSON content
    const cls = classifyContent(text, ctx);
    // Preserve valid whole JSON untouched when tryCompactJsonBlock left it as-is:
    // - in `lossless` mode: never let text dictionaries (`url-prefix`, `val-dict`) break JSON syntax
    // - in `smart` mode: preserve compact single-line JSON that fits under budget
    if (cls.looksJson) {
      const trimmedJson = text.trim();
      if (mode === 'lossless' || !trimmedJson.includes('\n')) {
        try {
          JSON.parse(trimmedJson);
          return { text: rawText, changed: false, rawChars, outChars: rawChars, savedChars: 0, rules: [], rawPath: '' };
        } catch {}
      }
    }

    // Phase 1b: Compound multi-section & mixed-diff segmentation
    // (`echo "=== SEC 1 ===" && cmd1 && echo "=== SEC 2 ===" && cmd2` or `git diff a.ts && npm test`)
    if (!ctx._subChunk) {
      const rawLines = text.split('\n');
      const SEC_BANNER_RE = /^={3,}\s*[^=\r\n].*?\s*={3,}\s*$/;
      const bannerIdxs = [];
      for (let i = 0; i < rawLines.length; i++) {
        if (SEC_BANNER_RE.test(rawLines[i])) bannerIdxs.push(i);
      }

      let chunks = null;
      if (bannerIdxs.length >= 2 && bannerIdxs.length <= 24) {
        chunks = [];
        if (bannerIdxs[0] > 0) chunks.push({ hdr: null, body: rawLines.slice(0, bannerIdxs[0]).join('\n') });
        for (let b = 0; b < bannerIdxs.length; b++) {
          const start = bannerIdxs[b];
          const end = b + 1 < bannerIdxs.length ? bannerIdxs[b + 1] : rawLines.length;
          chunks.push({ hdr: rawLines[start], body: rawLines.slice(start + 1, end).join('\n') });
        }
      } else if (cls.hasDiffMarkers) {
        const diffMask = computeDiffLineMask(rawLines);
        if (diffMask.diffLineCount > 0 && !diffMask.isPureDiff) {
          chunks = [];
          for (let i = 0; i < rawLines.length; ) {
            const flag = diffMask.mask[i];
            let j = i + 1;
            while (j < rawLines.length && diffMask.mask[j] === flag) j++;
            chunks.push({ hdr: null, body: rawLines.slice(i, j).join('\n') });
            i = j;
          }
        }
      }

      if (chunks && chunks.length >= 2) {
        const stitched = [];
        let anySubChanged = false;
        for (const ch of chunks) {
          if (ch.hdr !== null) stitched.push(ch.hdr);
          if (ch.body.length > 0) {
            const sub = process(ch.body, {
              ...ctx,
              _subChunk: true,
              persistRaw: false,
              maxLines: Infinity,
              maxChars: Infinity
            });
            if (sub.changed) {
              anySubChanged = true;
              for (const r of sub.rules) rules.add(r);
            }
            stitched.push(sub.text);
          }
        }
        if (anySubChanged) {
          let mergedLines = stitched.join('\n').split('\n');
          if (mode === 'smart') {
            const canLineFold = allow('head-tail-fold');
            const canCharFold = allow('char-budget');
            const maxLines = canLineFold ? (Number(ctx.maxLines ?? config.budgets?.maxLines) || 400) : Infinity;
            const maxChars = canCharFold ? (Number(ctx.maxChars ?? config.budgets?.maxChars) || 24000) : Infinity;
            let preChars = 0;
            for (const l of mergedLines) preChars += l.length + 1;
            if ((canLineFold && mergedLines.length > maxLines) || (canCharFold && mergedLines.length >= 6 && preChars > maxChars)) {
              const rawInfo = persistRecall();
              rawPath = rawInfo.path;
              const recallLabel = formatRecall(rawInfo);
              const recallNote = recallLabel ? ` — ${recallLabel}` : '';
              const foldedMid = foldMiddleToBudget(mergedLines, rules, {
                maxLines,
                maxChars,
                makeMarker: (omitted) => `  ... (${omitted} middle lines omitted${recallNote})`
              });
              if (foldedMid) mergedLines = foldedMid;
            }
          }
          let candidate = mergedLines.join('\n');
          if (hadTrailingNewline && !candidate.endsWith('\n')) candidate += '\n';
          const guard = enforcePostGuards(rawText, candidate, { isDiff: cls.hasDiffMarkers, hadRules: rules.size > 0 });
          if (guard.ok) {
            return {
              text: guard.text,
              changed: true,
              rawChars,
              outChars: guard.text.length,
              savedChars: rawChars - guard.text.length,
              rules: [...rules],
              rawPath
            };
          }
        }
      }
    }

    const isDiff = cls.isDiff;

    // Embedded JSON blocks (multiline + single-line >=240B)
    if (
      !isDiff &&
      (allow('embedded-json') || (mode === 'smart' && allow('json-table'))) &&
      (text.includes('{') || text.includes('['))
    ) {
      const emb = compactEmbeddedJsonBlocks(text, mode, allow);
      if (emb.changed) {
        rules.add(emb.usedTable ? 'json-table' : 'embedded-json');
        if (emb.usedTable) needsRawRecall = true;
        text = emb.text;
      }
    }

    // Path tree, $HOME / deep path / URL prefix folding
    if (!isDiff && allow('path-tree')) text = foldPathTree(text, rules);
    if (!isDiff && (allow('home-prefix') || allow('path-prefix'))) {
      text = foldRepeatedDeepPathPrefix(text, rules, allow, homeDir);
    }
    if (!isDiff && allow('url-prefix')) text = foldRepeatedUrlPrefix(text, rules);

    let lines = text.split('\n');
    if (isDiff && allow('diff-hdr')) lines = foldDiffHeaders(lines, rules, allow);

    // Smart disasm opcode stripping before col-padding
    if (!isDiff && mode === 'smart' && allow('disasm-opcodes')) {
      const disOp = foldDisasmOpcodes(lines, rules);
      if (disOp.folded) {
        lines = disOp.lines;
        needsRawRecall = true;
      }
    }

    // Reversible structural & dictionary passes
    if (!isDiff) {
      if (allow('logcat-hdr')) lines = foldLogcatHeaders(lines, rules);
      if (allow('iso-log-hdr')) lines = foldIsoLogHeaders(lines, rules);
      if (allow('access-log-hdr')) lines = foldAccessLogHeaders(lines, rules);
      if (allow('struct-table')) lines = foldStructRecords(lines, rules);
      if (allow('json-compact')) lines = compactNdjsonLines(lines, rules);
      const isHugeStructuredLog =
        (rules.has('logcat-hdr') || rules.has('iso-log-hdr') || rules.has('access-log-hdr') || rules.has('struct-table')) && lines.length > 4000;
      if (!isHugeStructuredLog) {
        if (allow('csv-dict')) lines = foldDelimitedTableDict(lines, rules);
        if (allow('git-log')) {
          const gl = foldGitLog(lines, rules, mode);
          if (gl.folded) {
            lines = gl.lines;
            if (gl.usedSmart) needsRawRecall = true;
          }
        }
        if (allow('ls-long')) {
          const ls = foldLsLongListings(lines, rules, mode);
          if (ls.folded) {
            lines = ls.lines;
            if (ls.usedSmart) needsRawRecall = true;
          }
        }
        if (allow('web-clean')) {
          const wb = foldWebMarkdown(lines, rules, mode);
          if (wb.changed) {
            lines = wb.lines;
            if (wb.usedSmartFold) needsRawRecall = true;
          }
        }
        if (allow('disasm-self-sym')) lines = foldDisasmSelfSymbols(lines, rules);
        if (allow('elf-zeros')) lines = foldElfLeadingZeros(lines, rules);
        if (allow('disasm-nop-sled')) lines = foldDisasmNopSleds(lines, rules);
        if (allow('grep-group')) lines = foldGrepByFile(lines, rules);
        if (mode === 'smart' && allow('search-compact')) {
          const sc = foldSearchResults(lines, rules, ctx);
          if (sc.folded) lines = sc.lines;
        }
        if (allow('syslog-hdr')) lines = foldSyslogHeaders(lines, rules);
        if (allow('ascii-table')) {
          const at = foldAsciiTables(lines, rules, mode);
          if (at.changed) {
            lines = at.lines;
            if (at.usedSmartTsv) needsRawRecall = true;
          }
        }
      }
      if (allow('repeat-long-line')) lines = foldRepeatedLongLines(lines, rules);
      if (!isHugeStructuredLog && (allow('sym-dict') || allow('val-dict'))) {
        let joined = lines.join('\n');
        if (allow('sym-dict')) joined = foldRepeatedSymbols(joined, rules);
        if (allow('val-dict')) joined = foldRepeatedLiterals(joined, rules);
        if (rules.has('sym-dict') || rules.has('val-dict')) lines = joined.split('\n');
      }
    }

    // Per-line terminal passes (diff-hunk safe & quote-safe)
    lines = lines.map((line) => {
      if (isDiff && (/^[+-]/.test(line) || line.startsWith(' '))) return line;
      let cur = line;
      if (allow('trailing-ws')) {
        const trimmed = trimTrailingHorizWs(cur);
        if (trimmed.length !== cur.length) {
          rules.add('trailing-ws');
          cur = trimmed;
        }
      }
      if (allow('dividers')) {
        const dm = cur.match(DIVIDER_RE);
        if (dm) {
          rules.add('dividers');
          return `${dm[1]}${dm[2][0].repeat(8)}${dm[3] || ''}`;
        }
      }
      if (allow('dot-leaders')) {
        const dl = collapseDotLeaders(cur);
        if (dl.length !== cur.length) {
          rules.add('dot-leaders');
          cur = dl;
        }
      }
      if (allow('col-padding') && !cur.startsWith('[prefix (')) {
        const padded = collapsePaddingOutsideQuotes(cur, mode);
        if (padded.length !== cur.length) {
          rules.add('col-padding');
          cur = padded;
        }
      }
      if (mode === 'smart') {
        if (allow('long-blob') && cur.length > 1800 && !/\s/.test(cur.slice(0, 200))) {
          rules.add('long-blob');
          needsRawRecall = true;
          return `${cur.slice(0, 320)} ... [${cur.length - 440} chars omitted] ... ${cur.slice(-120)}`;
        }
        if (allow('long-line') && cur.length > 4000) {
          rules.add('long-line');
          needsRawRecall = true;
          return `${cur.slice(0, 1200)} ... [${cur.length - 1800} chars omitted] ... ${cur.slice(-600)}`;
        }
      }
      return cur;
    });

    if (!isDiff && allow('group-same-value')) lines = foldSameValueSuffixRuns(lines, rules);

    // Uniform 00 / FF hexdump rows
    if (allow('zero-hex') || allow('ff-hex')) {
      const afterHex = [];
      for (let i = 0; i < lines.length; ) {
        const h0 = matchUniformHexLine(lines[i]);
        if (h0 && ((h0.byte === '00' && allow('zero-hex')) || (h0.byte !== '00' && allow('ff-hex')))) {
          let j = i + 1;
          let endAddr = h0.addr;
          while (j < lines.length) {
            const hj = matchUniformHexLine(lines[j]);
            if (!hj || hj.byte !== h0.byte) break;
            endAddr = hj.addr;
            j++;
          }
          if (j - i >= 3) {
            rules.add(h0.byte === '00' ? 'zero-hex' : 'ff-hex');
            afterHex.push(lines[i], `  ... (${j - i - 2} all-${h0.byte} rows omitted: ${h0.addr}..${endAddr})`, lines[j - 1]);
          } else {
            for (let k = i; k < j; k++) afterHex.push(lines[k]);
          }
          i = j;
        } else {
          afterHex.push(lines[i++]);
        }
      }
      lines = afterHex;
    }

    // Identical consecutive line collapse
    if (allow('repeat-lines')) {
      const afterRep = [];
      for (let i = 0; i < lines.length; ) {
        const cur = lines[i];
        if (cur.trim().length > 0) {
          let j = i + 1;
          while (j < lines.length && lines[j] === cur) j++;
          if (j - i >= 3) {
            rules.add('repeat-lines');
            afterRep.push(cur, `  ... (×${j - i - 1} more identical lines)`);
          } else {
            for (let k = i; k < j; k++) afterRep.push(lines[k]);
          }
          i = j;
        } else {
          afterRep.push(lines[i++]);
        }
      }
      lines = afterRep;
    }

    // Phase 3: Smart-only perceptually lossless passes
    if (mode === 'smart') {
      if (!isDiff && (allow('ps-self-wrapper') || allow('jvm-flags'))) {
        const psClean = foldPsAndJvmNoise(lines, rules, allow);
        lines = psClean.lines;
        if (psClean.folded) needsRawRecall = true;
      }
      if (!isDiff && allow('ps-collapse')) {
        const psRows = foldPsProcessRows(lines, rules);
        if (psRows.folded) lines = psRows.lines;
      }
      if (allow('log-dedup')) {
        const sigCache = lines.map((l) => (l.trim().length > 12 ? normalizeLogSignature(l) : l));
        const isTsLog = lines.map((l, idx) => sigCache[idx] !== l);
        const afterLog = [];
        for (let i = 0; i < lines.length; ) {
          if (isTsLog[i]) {
            const sig = sigCache[i];
            let j = i + 1;
            while (j < lines.length && isTsLog[j] && sigCache[j] === sig) j++;
            if (j - i >= 4) {
              rules.add('log-dedup');
              needsRawRecall = true;
              afterLog.push(lines[i], `  ... (×${j - i - 2} similar timestamped lines)`, lines[j - 1]);
              i = j;
              continue;
            }
            if (i + 5 < lines.length && isTsLog[i + 1] && sigCache[i + 1] !== sig) {
              const sigB = sigCache[i + 1];
              let pairs = 1;
              while (
                i + pairs * 2 + 1 < lines.length &&
                isTsLog[i + pairs * 2] &&
                isTsLog[i + pairs * 2 + 1] &&
                sigCache[i + pairs * 2] === sig &&
                sigCache[i + pairs * 2 + 1] === sigB
              ) pairs++;
              if (pairs >= 3) {
                rules.add('log-dedup');
                needsRawRecall = true;
                const endIdx = i + pairs * 2;
                afterLog.push(lines[i], lines[i + 1], `  ... (×${pairs - 2} alternating timestamped line pairs)`, lines[endIdx - 2], lines[endIdx - 1]);
                i = endIdx;
                continue;
              }
            }
          }
          afterLog.push(lines[i++]);
        }
        lines = afterLog;
      }
      if (allow('tb-vendor')) {
        lines = foldPythonTracebacks(lines, rules);
        lines = foldNodeStackTraces(lines, rules);
        lines = foldJvmStackTraces(lines, rules);
      }
      const runSmartFold = (enabled, fn, cond = true) => {
        if (!cond || !enabled) return;
        const r = fn(lines, rules);
        if (r.folded) {
          lines = r.lines;
          needsRawRecall = true;
        }
      };
      runSmartFold(allow('fs-err-fold'), foldFsErrorFloods, !isDiff);
      if (allow('pip-satisfied')) lines = foldPipSatisfied(lines, rules);
      if (allow('py-warn-dedup')) lines = dedupPythonWarnings(lines, rules);
      if (allow('pytest-passed')) lines = foldPytestPassed(lines, rules);
      if (allow('gradle-tasks')) {
        const gr = foldGradleTasks(lines, rules);
        lines = gr.lines;
        if (gr.folded && rawChars >= 1200) needsRawRecall = true;
      }
      runSmartFold(allow('dotnet-msbuild'), foldDotnetMsbuild, !isDiff);
      runSmartFold(allow('docker-buildkit'), foldDockerBuildkit, !isDiff);
      runSmartFold(allow('test-runners'), foldTestRunners, !isDiff);
      runSmartFold(allow('block-progress'), foldBlockProgress, !isDiff);
      runSmartFold(allow('compiler-diag'), foldCompilerDiagnostics, !isDiff);
      runSmartFold(allow('javap-boiler'), foldJavapBoilerplate, !isDiff);
      if (allow('build-progress')) lines = foldBuildProgress(lines, rules);
      if (allow('apt-progress')) lines = foldAptProgress(lines, rules);
      if (!isDiff && allow('usage-wall')) {
        const uw = foldAccidentalUsageWalls(lines, rules, ctx.cmd || '');
        if (uw.folded) {
          lines = uw.lines;
          needsRawRecall = true;
        }
      }
      if (allow('array-rle')) lines = rleRepeatedArrayLiterals(lines, rules);
      runSmartFold(allow('ndjson-table'), foldNdjsonTables, true);
      runSmartFold(allow('xml-table'), foldXmlTables, !isDiff);
      runSmartFold(allow('numeric-template'), foldNumericTemplates, !isDiff);
      if (
        !isDiff &&
        allow('cross-output-dedup') &&
        (ctx.tool === 'shell' || ctx.allowCrossDedup === true) &&
        typeof deps.loadRecentFingerprints === 'function' &&
        typeof deps.hashLine === 'function'
      ) {
        try {
          const prev = deps.loadRecentFingerprints(ctx.recentNs || '');
          const cr = foldCrossOutputRepeats(lines, prev, rules, deps.hashLine);
          if (cr.folded) {
            lines = cr.lines;
            needsRawRecall = true;
          }
        } catch {}
      }

      // Optional JS custom rule plugins (extension point for v1.1+)
      for (const custom of customRules) {
        if (typeof custom?.apply === 'function') {
          const outCustom = custom.apply(lines, { mode, isDiff, cmd: ctx.cmd || '', rules });
          if (Array.isArray(outCustom)) lines = outCustom;
        }
      }

      if (!isDiff && allow('prefix-group')) lines = foldRepeatedLinePrefixes(lines, rules);

      // Context budget middle-folding
      const hasTrailingEmpty = lines.length > 0 && lines[lines.length - 1] === '';
      const effLines = hasTrailingEmpty ? lines.slice(0, -1) : lines;
      const canLineFold = allow('head-tail-fold');
      const canCharFold = allow('char-budget');
      const maxLines = canLineFold ? (Number(ctx.maxLines ?? config.budgets?.maxLines) || 400) : Infinity;
      const maxChars = canCharFold ? (Number(ctx.maxChars ?? config.budgets?.maxChars) || 24000) : Infinity;

      let preFoldChars = 0;
      for (const l of effLines) preFoldChars += l.length + 1;

      if (isDiff) {
        if (allow('diff-budget') && preFoldChars > maxChars) {
          const rawInfo = persistRecall();
          rawPath = rawInfo.path;
          const recallLabel = formatRecall(rawInfo);
          const foldedDiff = foldDiffToBudget(effLines, rules, {
            maxChars,
            recallNote: recallLabel || ''
          });
          if (foldedDiff) {
            lines = [...foldedDiff, ...(hasTrailingEmpty ? [''] : [])];
          }
        }
      } else if ((canLineFold && effLines.length > maxLines) || (canCharFold && effLines.length >= 6 && preFoldChars > maxChars)) {
        const rawInfo = persistRecall();
        rawPath = rawInfo.path;
        const recallLabel = formatRecall(rawInfo);
        const recallNote = recallLabel ? ` — ${recallLabel}` : '';
        const foldedMid = foldMiddleToBudget(effLines, rules, {
          maxLines,
          maxChars,
          anomalies: ctx.anomalies ?? config.anomalies,
          patterns: ctx.patterns ?? config.patterns,
          makeMarker: (omitted) => `  ... (${omitted} middle lines omitted${recallNote})`
        });
        if (foldedMid) {
          if (!canCharFold) rules.delete('char-budget');
          lines = [...foldedMid, ...(hasTrailingEmpty ? [''] : [])];
        } else if (needsRawRecall && recallLabel) {
          lines.push(`[${recallLabel}]`);
        }
      } else if (needsRawRecall) {
        const rawInfo = persistRecall();
        rawPath = rawInfo.path;
        const recallLabel = formatRecall(rawInfo);
        if (recallLabel) lines.push(`[${recallLabel}]`);
      }
    } else if (!isDiff && allow('prefix-group')) {
      lines = foldRepeatedLinePrefixes(lines, rules);
    }

    // Blank line collapsing
    if (allow('blank-lines')) {
      const finalLines = [];
      let blankRun = 0;
      for (const line of lines) {
        if (line === '') {
          blankRun++;
          if (blankRun <= 1) finalLines.push(line);
          else rules.add('blank-lines');
        } else {
          blankRun = 0;
          finalLines.push(line);
        }
      }
      lines = finalLines;
    }

    let candidate = lines.join('\n');
    if (hadTrailingNewline && !candidate.endsWith('\n')) candidate += '\n';

    // Phase 4: Post-guards
    const guard = enforcePostGuards(rawText, candidate, { isDiff, hadRules: rules.size > 0, allowDiffBudget: rules.has('diff-budget') });
    const saveCrossWindow = (finalText) => {
      if (
        allow('cross-output-dedup') &&
        (ctx.tool === 'shell' || ctx.allowCrossDedup === true) &&
        typeof deps.saveRecentFingerprints === 'function' &&
        typeof deps.hashLine === 'function'
      ) {
        try {
          const hashes = extractVerbatimHashes(rawText, finalText, deps.hashLine);
          deps.saveRecentFingerprints(ctx.recentNs || '', hashes);
        } catch {}
      }
    };
    if (!guard.ok) {
      saveCrossWindow(rawText);
      return { text: rawText, changed: false, rawChars, outChars: rawChars, savedChars: 0, rules: [], rawPath: '' };
    }
    saveCrossWindow(guard.text);
    return {
      text: guard.text,
      changed: true,
      rawChars,
      outChars: guard.text.length,
      savedChars: rawChars - guard.text.length,
      rules: [...rules],
      rawPath
    };
  }

  return { process };
}
