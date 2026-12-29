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
import { explainSensitiveLayout, isSourceReadCmd } from './spans.mjs';
import { DIFF_PREVIEW_RE, enforcePostGuards, keepsJsonBlocks } from './guards.mjs';
import { createRuleGate, CATEGORIES, OPT_IN_RULES, ALL_RULES, CATEGORY_IDS, RULE_TO_CATEGORY } from './registry.mjs';
import { explainAlreadyFiltered, splitAgySpillFooter, splitRtkRecallFooter } from '../policy/foreign-filters.mjs';

import { ANSI_RE, DIVIDER_RE, collapseTerminalRedraws, foldCarriageReturns, foldLongLine, trimTrailingHorizWs, collapsePaddingOutsideQuotes, collapseDotLeaders, foldLsLongListings, revealHiddenUnicode } from '../rules/terminal.mjs';
import { redactSecrets, redactCredentialFileMatches, detectHiddenPromptInjection } from '../rules/privacy.mjs';
import { foldRepeatedDeepPathPrefix, foldRepeatedUrlPrefix, foldRepeatedSymbols, foldRepeatedLiterals, foldDelimitedTableDict, foldRepeatedLinePrefixes, foldGrepByFile, foldSameValueSuffixRuns, foldPathTree, foldDiffHeaders, foldGitOps, foldSearchResults } from '../rules/paths-dicts.mjs';
import { tryCompactJsonBlock, compactEmbeddedJsonBlocks, foldAsciiTables, foldSpaceTables, foldStructRecords, foldXmlTables, foldWebMarkdown } from '../rules/structured.mjs';
import { foldPipSatisfied, dedupPythonWarnings, foldPytestPassed, foldGradleTasks, foldAptProgress, foldBuildProgress, foldDotnetMsbuild, foldDockerBuildkit, foldTestRunners, foldBlockProgress, foldCompilerDiagnostics } from '../rules/builds-tests.mjs';
import { foldSyslogHeaders, foldLogcatHeaders, foldIsoLogHeaders, foldAccessLogHeaders, foldGitLog, gitLogShortIds, foldRepeatedLongLines, foldRepeatedBlocks, normalizeLogSignature, foldFsErrorFloods, foldAccidentalUsageWalls, foldNumericTemplates, extractVerbatimHashes, foldCrossOutputRepeats } from '../rules/logs-errors.mjs';
import { foldPythonTracebacks, foldJvmStackTraces, foldNodeStackTraces, foldPsAndJvmNoise, foldPsProcessRows, foldVirtualMounts } from '../rules/stacks-procs.mjs';
import { matchUniformHexLine, foldElfLeadingZeros, foldDisasmSelfSymbols, foldDisasmNopSleds, foldDisasmOpcodes, foldJavapBoilerplate } from '../rules/binary-re.mjs';
import { isDiagnosticLine, rleRepeatedArrayLiterals, foldMiddleToBudget, foldDiffToBudget } from '../rules/budgets.mjs';
import { extractLineTemplates } from '../rules/line-template.mjs';

export { CATEGORIES, OPT_IN_RULES, ALL_RULES, CATEGORY_IDS, RULE_TO_CATEGORY, createRuleGate, isBinaryBuffer };

const noopSaveRaw = () => ({ path: '', truncated: false, savedBytes: 0, totalBytes: 0 });
const defaultFormatRecall = (info) => {
  if (!info?.path) return '';
  if (info.truncated) return `partial raw (${info.savedBytes}/${info.totalBytes} bytes): ${info.path}`;
  return `full output: ${info.path}`;
};

export function createEngine(config = {}, deps = {}) {
  const homeDir = deps.homeDir ?? '';
  const saveRaw = typeof deps.saveRaw === 'function' ? deps.saveRaw : noopSaveRaw;
  const formatRecall = typeof deps.formatRecallLabel === 'function' ? deps.formatRecallLabel : defaultFormatRecall;
  const customRules = Array.isArray(deps.customRules) ? deps.customRules : [];

  function process(rawText, ctx = {}) {
    if (typeof rawText !== 'string' || !rawText.length) {
      return { text: rawText || '', changed: false, rawChars: 0, outChars: 0, savedChars: 0, rules: [], rawPath: '', reason: 'empty', rawCacheStatus: 'none' };
    }
    const rawChars = rawText.length;
    const mode = ctx.mode || config.mode || 'smart';
    const allow = createRuleGate({
      disabledCategories: ctx.disabledCategories ?? config.categories?.disabled ?? [],
      disabledRules: ctx.disabledRules ?? config.rules?.disabled ?? [],
      enabledRules: ctx.enabledRules ?? config.rules?.enabled ?? []
    });
    const maxLines = allow('head-tail-fold') ? (Number(ctx.maxLines ?? config.budgets?.maxLines) || 400) : Infinity;
    const jsonBudget = Number(ctx.maxChars ?? config.budgets?.maxChars) || 24000;
    const maxChars = allow('char-budget') ? jsonBudget : Infinity;
    const anomalies = ctx.anomalies ?? config.anomalies;
    const patterns = ctx.patterns ?? config.patterns;
    const rules = new Set();
    const hadTrailingNewline = rawText.endsWith('\n');
    let text = rawText;
    let needsRawRecall = false;
    let rawInfo;
    let rawPath = '', rawLabel = '';

    // Budgets are soft targets. Report actual excess after all markers and guards,
    // without appending diagnostics to protected JSON, patches or source literals.
    const finish = (output, reason, detail = '') => {
      // The cache can be evicted during post-processing (e.g. a later hook).
      // Let storage check its own handle; the engine never opens paths itself.
      if (output !== rawText && rawPath && typeof rawInfo?.isAvailable === 'function') {
        let live = false;
        try { live = rawInfo.isAvailable(); } catch {}
        if (!live) {
          rawPath = '';
          // Don't edit an ambiguous occurrence supplied by the user.
          const at = output.indexOf(rawLabel);
          output = at >= 0 && rawLabel && output.lastIndexOf(rawLabel) === at && !rawText.includes(rawLabel)
            ? output.replace(rawLabel, 'raw unavailable') : rawText;
        }
      }
      const changed = output !== rawText;
      const finalReason = changed
        ? (reason === 'privacy-shield'
            ? 'privacy-shield'
            : (rules.has('head-tail-fold') || rules.has('diff-budget') ? 'budget-folded' : 'rules-applied'))
        : (reason || 'no-rule-matched');
      const rawCacheStatus = changed && rawPath
        ? 'saved'
        : rawInfo?.skippedReason
          ? `skipped:${rawInfo.skippedReason}`
          : 'none';
      const result = {
        text: output, changed, rawChars, outChars: output.length, savedChars: rawChars - output.length,
        rules: changed ? [...rules] : [], rawPath: changed ? rawPath : '',
        reason: finalReason, rawCacheStatus,
        ...(detail ? { detail } : {})
      };
      if (ctx._subChunk) {
        result.needsRawRecall = changed && needsRawRecall;
      } else if (mode === 'smart') {
        const chars = Math.max(0, output.length - maxChars);
        let lines = 0;
        if (output.length > maxLines) {
          let count = output.endsWith('\n') ? 0 : 1;
          for (let i = output.indexOf('\n'); i !== -1; i = output.indexOf('\n', i + 1)) count++;
          lines = Math.max(0, count - maxLines);
        }
        if (chars || lines) result.budgetExceeded = { chars, lines, reason };
      }
      return result;
    };
    const FILE_TOOL_RE = /^(?:read_file|view_file|edit_file|write_file|replace_file_content|multi_replace_file_content|read|edit|write|notebookedit)$/i;
    const isFileTool = FILE_TOOL_RE.test(String(ctx.tool || ''));
    const disCats = new Set(ctx.disabledCategories ?? config.categories?.disabled ?? []);
    const disRules = new Set(ctx.disabledRules ?? config.rules?.disabled ?? []);
    const privacyEnabled = !isFileTool && !disCats.has('privacy');
    const doSecretRedact = privacyEnabled && config.privacy?.secrets !== false && allow('secret-redact');
    const doCredFiles = privacyEnabled && !disRules.has('cred-file-redact') && (config.privacy?.credentialFiles === true || allow('cred-file-redact'));
    const doPromptInj = privacyEnabled && !disRules.has('prompt-injection-warn') && (config.privacy?.promptInjection === true || allow('prompt-injection-warn'));

    let privacyBaseText = rawText;
    let privacyTouched = false;
    const unchanged = (reason = 'protected-input', detail = '') => (
      privacyTouched && privacyBaseText !== rawText
        ? finish(privacyBaseText, 'privacy-shield', detail || reason)
        : finish(rawText, reason, detail)
    );
    if (mode === 'off') return unchanged('mode-off');

    // Run Privacy Shield BEFORE early layout/spill/JSON exits so fenced code blocks,
    // foreign filter markers (`[... omitted by tokf]`, `Full output saved:`), or
    // Code Mode JSON can never smuggle unredacted secrets or hidden prompt injections.
    if (!ctx._subChunk) {
      if (doPromptInj && ctx.preserveJson !== true) {
        const pi = detectHiddenPromptInjection(text, rules);
        if (pi.warned) {
          text = pi.text;
          privacyTouched = true;
        }
      }
      if (doSecretRedact) {
        const sr = redactSecrets(text, rules);
        if (sr.count > 0) {
          text = sr.text;
          privacyTouched = true;
        }
      }
      if (privacyTouched) privacyBaseText = text;
    }

    // Code Mode protection: leave valid whole JSON byte-for-byte intact (apart from secret redaction)
    if (ctx.preserveJson === true) {
      try {
        JSON.parse(text);
        return unchanged('protected-json');
      } catch {}
    }

    // Idempotency & foreign-plugin coexistence: never re-fold already-filtered outputs.
    // Exception in `smart` mode: for a trailing `agy-fast` spill footer, structurally compress
    // only the raw preview body above it (never mutating the footer path or saving a second raw file).
    if (DIFF_PREVIEW_RE.test(rawText)) return unchanged('already-filtered', 'diff-preview');
    if (!ctx.allowRefold) {
      const alreadyKind = explainAlreadyFiltered(rawText);
      if (alreadyKind) {
        if ((alreadyKind === 'agy-spill' || alreadyKind === 'rtk-recall') && mode === 'smart' && !ctx._subChunk) {
          const split = alreadyKind === 'agy-spill' ? splitAgySpillFooter(text) : splitRtkRecallFooter(text);
          if (split && split.body.length >= 32) {
            const sub = process(split.body, {
              ...ctx,
              _subChunk: true,
              allowRefold: false,
              persistRaw: false,
              maxLines: Infinity,
              maxChars: Infinity
            });
            if (sub.changed && sub.rules.length > 0) {
              for (const r of sub.rules) rules.add(r);
              const sep = sub.text.endsWith('\n') ? '' : '\n';
              const candidate = `${sub.text}${sep}${split.footer}${split.trailingNewline}`;
              const guard = enforcePostGuards(rawText, candidate, {
                hadRules: rules.size > 0,
                allowExpansion: privacyTouched
              });
              if (guard.ok) return finish(guard.text, 'rules-applied');
            }
          }
        }
        return unchanged('already-filtered', alreadyKind);
      }
    }

    // Only the outermost call can persist the original, at most once even if a
    // guard rejects a candidate. A disabled or failed write is not a raw link.
    const recallLabel = (table, compound) => {
      if (!rawInfo) {
        rawInfo = noopSaveRaw();
        if (ctx.persistRaw !== false && config.rawCache?.enabled !== false) {
          try { rawInfo = saveRaw(rawText, config.rawCache, { cmd: ctx.cmd || '' }) || rawInfo; } catch {}
        }
      }
      rawPath = rawInfo.path || '';
      if (!rawPath) return (rawInfo.skippedReason && formatRecall(rawInfo)) || (compound ? 'raw unavailable' : '');
      if (table && !rawInfo.truncated) {
        const ref = (rawInfo.compressed || rawPath.endsWith('.zst')) && rawInfo.id ? `outfold get ${rawInfo.id}` : rawPath;
        return `full raw JSON: ${ref}`;
      }
      return formatRecall(rawInfo) || defaultFormatRecall(rawInfo);
    };

    const anomalyMode = ctx.anomalyMode || (allow('baseline-anomalies') ? 'v2' : 'v1');
    let baselineData = ctx.baseline || null;
    if (!baselineData && anomalyMode === 'v2' && ctx.baselineKey && typeof deps.loadBaseline === 'function') {
      try { baselineData = deps.loadBaseline(ctx.baselineKey); } catch {}
    }

    // One budget path for tables, stitched sections and ordinary logs. Child
    // chunks can flag loss, but never create their own file, marker or preview.
    const budgetLines = (lines, { table = false, compound = false, diff = false } = {}) => {
      if (mode !== 'smart' || ctx._subChunk) return lines;
      const trailing = !table && lines.at(-1) === '';
      const body = trailing ? lines.slice(0, -1) : lines;
      const chars = body.reduce((n, line) => n + line.length + 1, hadTrailingNewline ? 0 : -1);
      const canFold = diff ? allow('diff-budget') && body.length >= 10 : body.length >= 3;
      const over = (extra, cost) => body.length + extra > maxLines || chars + cost > maxChars;
      const needsBudgetFold = canFold && over(0, 0);
      const savedBeforeFooter = rawText.length - Math.max(0, chars);
      if (!needsBudgetFold && (!needsRawRecall || savedBeforeFooter < 160)) return lines;
      const label = recallLabel(table, compound);
      if (rawPath) rawLabel = label;
      const note = label ? ` — ${label}` : '';
      if (canFold && over(label ? 1 : 0, label ? label.length + 3 : 0)) {
        const folded = diff
          ? foldDiffToBudget(body, rules, { maxChars, maxLines, recallNote: label, allow })
          : foldMiddleToBudget(body, rules, {
              maxLines, maxChars, anomalies, patterns, isTable: table, hadTrailingNewline,
              recallChars: label ? label.length + 3 : 0,
              anomalyMode,
              baseline: baselineData,
              makeMarker: omitted => `  ... (${omitted} middle ${table ? 'table rows' : 'lines'} omitted${note})`
            });
        if (folded) return trailing ? [...folded, ''] : folded;
      }
      if (needsRawRecall && label) {
        const marked = [...body, `[${label}]`];
        return trailing ? [...marked, ''] : marked;
      }
      rawPath = '';
      return lines;
    };

    const layoutKind = explainSensitiveLayout(rawText, ctx.cmd);
    if (layoutKind) {
      // For oversized non-source command outputs in `smart` mode (e.g. 27 KB script output containing
      // an embedded ``` block), keep every retained line verbatim (skipping whitespace/dict rules)
      // while still enforcing host budget folding + Zstd raw recall.
      if (mode === 'smart' && !ctx._subChunk && !isSourceReadCmd(ctx.cmd)) {
        const normLines = text.replace(/\r\n/g, '\n').split('\n');
        const bodyCount = normLines.at(-1) === '' ? normLines.length - 1 : normLines.length;
        if (text.length > maxChars || bodyCount > maxLines) {
          const folded = budgetLines(normLines);
          if (folded !== normLines && rules.has('head-tail-fold')) {
            let candidate = folded.join('\n');
            if (hadTrailingNewline && !candidate.endsWith('\n')) candidate += '\n';
            const guard = enforcePostGuards(rawText, candidate, {
              hadRules: true,
              allowExpansion: privacyTouched
            });
            if (guard.ok) return finish(guard.text, 'budget-folded');
          }
        }
      }
      return unchanged('protected-layout', layoutKind);
    }

    // Phase 2a: Terminal redraws (ESC[K]/\b), ANSI, hidden-unicode, \r progress
    if (mode === 'smart' && allow('ansi') && allow('cr-progress') && (text.includes('\b') || /\x1b\[[012]?K/.test(text))) {
      if (!classifyContent(text.replace(/\r\n/g, '\n'), ctx).hasDiffMarkers) {
        const redrawn = collapseTerminalRedraws(text);
        if (redrawn !== text) {
          rules.add('cr-progress');
          text = redrawn;
        }
      }
    }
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
    if (/\r(?!\n)/.test(text)) {
      if (classifyContent(text.replace(/\r\n/g, '\n'), ctx).hasDiffMarkers) return unchanged('protected-input', 'diff-cr');
      if (mode === 'smart' && allow('cr-progress')) {
        const normalized = foldCarriageReturns(text);
        // CRLF has already been consumed; any remaining CR is an unknown frame.
        if (normalized.includes('\r')) return unchanged('protected-input', 'unknown-cr');
        if (normalized !== text) {
          rules.add('cr-progress');
          text = normalized;
        }
      } else {
        return unchanged('protected-input', 'bare-cr');
      }
    }

    // Phase 2b: Pure JSON fast path
    const pureJ = tryCompactJsonBlock(text, mode, allow, { maxChars: jsonBudget });
    if (pureJ) {
      rules.add(pureJ.kind);
      if (pureJ.bloatStripped) rules.add('json-bloat');
      let body = pureJ.text;
      if (pureJ.kind === 'json-table') {
        if (allow('url-prefix')) body = foldRepeatedUrlPrefix(body, rules);
        needsRawRecall = true;
        body = budgetLines(body.split('\n'), { table: true }).join('\n');
      } else if (pureJ.kind === 'json-bloat') {
        needsRawRecall = true;
      }
      const candidate = body + (hadTrailingNewline ? '\n' : '');
      const guard = enforcePostGuards(rawText, candidate, {
        mustStayValidJson: pureJ.kind === 'json-compact',
        hadRules: rules.size > 0,
        allowExpansion: privacyTouched,
        allowJsonValueRedaction: privacyTouched
      });
      if (!guard.ok) return unchanged(guard.reason);
      return finish(guard.text, pureJ.kind === 'json-table' ? 'table-context' : 'protected-json');
    }

    // Already-folded outfold JSON table / summary — preserve intact even when allowRefold=true
    if (
      (text.startsWith('[') || text.startsWith('{')) &&
      /(?:^|\n)\[JSON[^\n\]]* -> (?:TSV|summary):/.test(text.slice(0, 4096))
    ) {
      return unchanged();
    }

    // Normalize plain Windows CRLF line endings before line-oriented classification & rules
    // WITHOUT crediting `cr-progress`. If no actual rule matches, post-guards return `rawText` verbatim.
    if (text.includes('\r\n')) text = text.replace(/\r\n/g, '\n');

    // Phase 1: Classify non-JSON content
    const cls = classifyContent(text, ctx);
    // A table veto or insufficient savings must not expose JSON to text rules.
    if (cls.looksJson) {
      try {
        JSON.parse(text.trim());
        return unchanged('protected-json');
      } catch {}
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
        const gitIds = mode === 'smart' && allow('git-log') && text.includes('commit ') ? gitLogShortIds(rawLines) : undefined;
        const stitched = [];
        for (const ch of chunks) {
          if (ch.hdr !== null) stitched.push(ch.hdr);
          if (ch.body.length > 0) {
            const sub = process(ch.body, {
              ...ctx,
              _gitIds: gitIds,
              _subChunk: true,
              persistRaw: false,
              maxLines: Infinity,
              maxChars: Infinity
            });
            if (sub.changed) {
              if (sub.needsRawRecall) needsRawRecall = true;
              for (const r of sub.rules) rules.add(r);
            }
            stitched.push(sub.text);
          }
        }
        // Never re-parse independent commands as a single git log or table, even
        // when their individual transformations all declined the input.
        const preBudgetRules = new Set(rules);
        const preBudgetRawPath = rawPath;
        const preBudgetRawLabel = rawLabel;
        const merged = budgetLines(stitched.join('\n').split('\n'), { compound: true });
        let candidate = merged.join('\n');
        if (hadTrailingNewline && !candidate.endsWith('\n')) candidate += '\n';
        let guard = enforcePostGuards(rawText, candidate, {
          isDiff: cls.hasDiffMarkers,
          hadRules: rules.size > 0,
          allowExpansion: privacyTouched,
          allowDiffRedaction: privacyTouched
        });
        // If middle-budget truncation cut through an embedded diff hunk in a mixed
        // compound output, fall back to the compressed `stitched` sections without
        // middle-omission so non-diff logs stay compressed while diff hunks stay intact.
        if (!guard.ok && guard.reason === 'diff-hunk-mutated' && preBudgetRules.size > 0) {
          rules.clear();
          for (const r of preBudgetRules) rules.add(r);
          rawPath = preBudgetRawPath;
          rawLabel = preBudgetRawLabel;
          let unbudgetedLines = stitched.join('\n').split('\n');
          if (needsRawRecall && rawText.length - unbudgetedLines.join('\n').length >= 160) {
            const label = recallLabel(false, true);
            if (rawPath) rawLabel = label;
            if (label) {
              const trailing = unbudgetedLines.at(-1) === '';
              unbudgetedLines = trailing
                ? [...unbudgetedLines.slice(0, -1), `[${label}]`, '']
                : [...unbudgetedLines, `[${label}]`];
            }
          }
          let unbudgeted = unbudgetedLines.join('\n');
          if (hadTrailingNewline && !unbudgeted.endsWith('\n')) unbudgeted += '\n';
          guard = enforcePostGuards(rawText, unbudgeted, {
            isDiff: true,
            hadRules: rules.size > 0,
            allowExpansion: privacyTouched,
            allowDiffRedaction: privacyTouched
          });
        }
        if (guard.ok) return finish(guard.text, 'section-context');
        return unchanged(guard.reason);
      }
    }

    const isDiff = cls.isDiff;
    if (isDiff && mode === 'lossless') return unchanged('diff-integrity');

    if (!isDiff && doCredFiles) {
      const cf = redactCredentialFileMatches(text, rules);
      if (cf.count > 0) {
        text = cf.text;
        privacyTouched = true;
        privacyBaseText = text;
      }
    }

    // Handle JSON records before path, literal or symbol dictionaries can rewrite them.
    let jsonBaseline;
    if (!isDiff && (text.includes('{') || text.includes('['))) {
      const emb = compactEmbeddedJsonBlocks(text, mode, allow);
      if (emb.changed) {
        for (const rule of emb.rules) rules.add(rule);
        if (emb.usedTable) needsRawRecall = true;
        text = emb.text;
      }
      if (emb.protectedJson.length) {
        jsonBaseline = { text, rules: [...rules], needsRawRecall, blocks: emb.protectedJson };
      }
    }

    // Path tree, $HOME / deep path / URL prefix folding
    if (!isDiff && allow('path-tree')) text = foldPathTree(text, rules);
    if (!isDiff && (allow('home-prefix') || allow('path-prefix'))) {
      text = foldRepeatedDeepPathPrefix(text, rules, allow, homeDir);
    }
    if (!isDiff && allow('url-prefix')) text = foldRepeatedUrlPrefix(text, rules);

    let lines = text.split('\n');

    // Budget real hunks before repeat-lines, dictionaries or other log rules.
    // Only a labelled, non-applicable preview can bypass the patch guard.
    if (isDiff && (text.length > maxChars || lines.length - Number(hadTrailingNewline) > maxLines)) {
      const preview = budgetLines(lines, { diff: true });
      if (!rules.has('diff-budget')) return unchanged('diff-integrity');
      const guard = enforcePostGuards(rawText, preview.join('\n'), {
        isDiff: true, hadRules: true, allowDiffBudget: true,
        allowExpansion: privacyTouched, allowDiffRedaction: privacyTouched
      });
      return guard.ok ? finish(guard.text, 'diff-integrity') : unchanged(guard.reason);
    }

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
      const isHugeStructuredLog =
        (rules.has('logcat-hdr') || rules.has('iso-log-hdr') || rules.has('access-log-hdr') || rules.has('struct-table')) && lines.length > 4000;
      if (!isHugeStructuredLog) {
        if (allow('csv-dict')) lines = foldDelimitedTableDict(lines, rules);
        if (allow('git-log')) {
          const gl = foldGitLog(lines, rules, mode, ctx._gitIds);
          if (gl.folded) {
            lines = gl.lines;
            if (gl.usedSmart) needsRawRecall = true;
          }
        }
        if (allow('git-ops')) {
          const go = foldGitOps(lines, rules, mode);
          if (go.folded) {
            lines = go.lines;
            if (go.usedSmart) needsRawRecall = true;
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
          const st = foldSpaceTables(lines, rules);
          if (st.changed) lines = st.lines;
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
        const blob = allow('long-blob') && cur.length > 1800 && !/\s/.test(cur.slice(0, 200));
        if (blob || (allow('long-line') && cur.length > 4000)) {
          if (isDiagnosticLine(cur, patterns)) return cur;
          const folded = blob ? foldLongLine(cur, 320, 120) : foldLongLine(cur, 1200, 600);
          if (folded === null) return cur;
          rules.add(blob ? 'long-blob' : 'long-line');
          needsRawRecall = true;
          return folded;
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
      runSmartFold(allow('df-mounts'), foldVirtualMounts, !isDiff);
      if (allow('pip-satisfied')) {
        const before = lines;
        lines = foldPipSatisfied(lines, rules);
        if (lines !== before && rules.has('pip-satisfied') && rawChars >= 1200) needsRawRecall = true;
      }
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
      if (!isDiff && rules.has('compiler-diag') && allow('grep-group')) {
        lines = foldGrepByFile(lines, rules);
      }
      runSmartFold(allow('javap-boiler'), foldJavapBoilerplate, !isDiff);
      if (allow('build-progress')) {
        const before = lines;
        lines = foldBuildProgress(lines, rules);
        if (lines !== before && rules.has('build-progress') && rawChars >= 1200) needsRawRecall = true;
      }
      if (allow('apt-progress')) lines = foldAptProgress(lines, rules);
      if (!isDiff && allow('usage-wall')) {
        const uw = foldAccidentalUsageWalls(lines, rules, ctx.cmd || '');
        if (uw.folded) {
          lines = uw.lines;
          needsRawRecall = true;
        }
      }
      if (allow('array-rle')) lines = rleRepeatedArrayLiterals(lines, rules);
      runSmartFold(allow('xml-table'), foldXmlTables, !isDiff);
      runSmartFold(allow('repeat-block'), foldRepeatedBlocks, !isDiff);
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
    }

    if (!isDiff && allow('prefix-group')) lines = foldRepeatedLinePrefixes(lines, rules);
    if (!isDiff && mode === 'smart' && allow('numeric-template')) {
      const nt = foldNumericTemplates(lines, rules);
      if (nt.folded) {
        lines = nt.lines;
        needsRawRecall = true;
      }
    }

    // Keep validated JSON compaction, but discard conflicting text rewrites.
    // An explicit smart budget may still surface or omit whole log records.
    if (jsonBaseline && !keepsJsonBlocks(lines.join('\n'), jsonBaseline.blocks)) {
      lines = jsonBaseline.text.split('\n');
      rules.clear();
      for (const rule of jsonBaseline.rules) rules.add(rule);
      needsRawRecall = jsonBaseline.needsRawRecall;
    }

    const preBudgetLines = !isDiff ? lines : null;
    if (!isDiff) lines = budgetLines(lines);

    // Empty rows in generated tables are data, not padding.
    if (allow('blank-lines') && !rules.has('ndjson-table') && !rules.has('json-table')) {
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
    const guard = enforcePostGuards(rawText, candidate, {
      isDiff,
      hadRules: rules.size > 0,
      allowExpansion: privacyTouched,
      allowDiffRedaction: privacyTouched
    });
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
    const saveBaseline = () => {
      if (
        anomalyMode === 'v2' &&
        !isDiff &&
        ctx.exitCode === 0 &&
        ctx.baselineKey &&
        preBudgetLines &&
        preBudgetLines.length >= 10 &&
        typeof deps.updateBaseline === 'function'
      ) {
        try {
          const { hashes, reconstructed } = extractLineTemplates(preBudgetLines);
          // Never poison the healthy baseline with diagnostic error/warn lines even when exitCode === 0.
          const unique = [];
          const seen = new Set();
          for (let i = 0; i < hashes.length; i++) {
            const h = hashes[i];
            if (!h || seen.has(h)) continue;
            const fullLine = reconstructed[i] || preBudgetLines[i] || '';
            if (isDiagnosticLine(fullLine, patterns)) continue;
            seen.add(h);
            unique.push(h);
          }
          if (unique.length >= 1) deps.updateBaseline(ctx.baselineKey, unique, { exitCode: 0 });
        } catch {}
      }
    };
    if (!guard.ok) {
      saveCrossWindow(rawText);
      saveBaseline();
      return unchanged(guard.reason);
    }
    saveCrossWindow(guard.text);
    saveBaseline();
    return finish(guard.text, isDiff ? 'diff-integrity' : 'intact-lines');
  }

  return { process };
}
