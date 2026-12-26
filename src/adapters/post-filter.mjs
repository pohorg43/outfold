/** Shared, lazily loaded logic for post-only hosts. A second hook must not
 * select a different sibling just because the first fold shortened the text. */
import { loadConfig } from '../config/loader.mjs';
import { resolveHome } from '../config/paths.mjs';
import { createEngine } from '../core/engine.mjs';
import { detectAlreadyFiltered } from '../policy/foreign-filters.mjs';
import { evaluateToolPolicy } from '../policy/tool-policy.mjs';
import { MAX_SYNC_TOKENIZER_CHARS } from '../metrics/tokenizer.mjs';
import { formatRecallLabel, recordDebugEvent, recordStat, recordStatDetached, saveRawOutput } from '../storage/index.mjs';

const outfoldMarked = text =>
  detectAlreadyFiltered(text) === 'outfold' ||
  /^  \.\.\. \(×\d+ more identical lines\)$/m.test(text) ||
  /^\[outfold:prompt-injection\b/m.test(text) ||
  /\[REDACTED:[a-z0-9-]+\]/.test(text);

// null means a result already processed by outfold; index -1 means there was no text block.
// Foreign markers (`[... omitted by tokf]`, `Full output saved:`) still enter `filterText`
// so `engine.process` runs Privacy Shield before declining re-folding.
export function selectText(content) {
  if (typeof content === 'string') return outfoldMarked(content) ? null : { text: content, index: -1 };
  let index = -1, text;
  if (Array.isArray(content)) {
    for (const [i, item] of content.entries()) {
      if (item?.type !== 'text' || typeof item.text !== 'string') continue;
      if (outfoldMarked(item.text)) return null;
      if (index < 0 || item.text.length > text.length) {
        index = i;
        text = item.text;
      }
    }
  }
  return { index, text };
}

export function filterText(host, tool, args, rawText, cmd, preserveJson = false) {
  if (!rawText || rawText.length < 32 || outfoldMarked(rawText)) return null;
  const cfg = loadConfig({ host });
  const toolName = String(tool || '');
  const innerToolName = String(args?.ToolName ?? args?.toolName ?? args?.tool_name ?? '');
  if (cfg.mode === 'off') return null;
  const policy = evaluateToolPolicy({ toolName, innerToolName, config: cfg });
  if (!policy.allow) {
    recordDebugEvent({
      host, phase: 'post-tool', tool: toolName || 'unknown', mode: cfg.mode, cmd,
      action: 'passthrough', reason: policy.reason || 'policy-denied', rawChars: rawText.length, outChars: rawText.length, savedChars: 0
    }, cfg);
    return null;
  }
  const engine = createEngine(cfg, {
    homeDir: resolveHome(process.env),
    saveRaw: (text, rc, meta) => saveRawOutput(text, rc, process.env, { cmd: meta?.cmd || cmd }),
    formatRecallLabel
  });
  const t0 = performance.now();
  const res = engine.process(rawText, { cmd, tool: toolName, preserveJson });
  const durationMs = performance.now() - t0;
  recordDebugEvent({
    host, phase: 'post-tool', tool: toolName || 'unknown', mode: cfg.mode, cmd,
    action: res.changed ? 'compressed' : 'unchanged', reason: res.reason, detail: res.detail,
    rawChars: res.rawChars, outChars: res.outChars, savedChars: res.savedChars,
    rules: res.rules, durationMs, rawCache: res.rawCacheStatus, rawText
  }, cfg);
  const stat = {
    host, mode: cfg.mode, tool: toolName || 'unknown',
    rawChars: res.rawChars, outChars: res.outChars, savedChars: res.savedChars,
    rules: res.rules, cmd, rawText, cleanedText: res.text
  };
  if (rawText !== res.text && Math.max(rawText.length, res.text.length) > MAX_SYNC_TOKENIZER_CHARS) {
    recordStatDetached(stat);
  } else {
    recordStat(stat);
  }
  return res.changed ? res.text : null;
}
