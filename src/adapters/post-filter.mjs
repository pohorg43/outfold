/** Shared, lazily loaded logic for post-only hosts. A second hook must not
 * select a different sibling just because the first fold shortened the text. */
import { loadConfig } from '../config/loader.mjs';
import { resolveHome } from '../config/paths.mjs';
import { createEngine } from '../core/engine.mjs';
import { detectAlreadyFiltered } from '../policy/foreign-filters.mjs';
import { evaluateToolPolicy } from '../policy/tool-policy.mjs';
import { formatRecallLabel, recordStat, saveRawOutput } from '../storage/index.mjs';

const marked = text => detectAlreadyFiltered(text) || /^  \.\.\. \(×\d+ more identical lines\)$/m.test(text);

// null means a marked result; index -1 means there was no text block.
export function selectText(content) {
  if (typeof content === 'string') return marked(content) ? null : { text: content, index: -1 };
  let index = -1, text;
  if (Array.isArray(content)) {
    for (const [i, item] of content.entries()) {
      if (item?.type !== 'text' || typeof item.text !== 'string') continue;
      if (marked(item.text)) return null;
      if (index < 0 || item.text.length > text.length) {
        index = i;
        text = item.text;
      }
    }
  }
  return { index, text };
}

export function filterText(host, tool, args, rawText, cmd, preserveJson = false) {
  if (!rawText || rawText.length < 32 || marked(rawText)) return null;
  const cfg = loadConfig({ host });
  const toolName = String(tool || '');
  const innerToolName = String(args?.ToolName ?? args?.toolName ?? args?.tool_name ?? '');
  if (cfg.mode === 'off' || !evaluateToolPolicy({ toolName, innerToolName, config: cfg }).allow) return null;
  const engine = createEngine(cfg, { homeDir: resolveHome(process.env), saveRaw: saveRawOutput, formatRecallLabel });
  const res = engine.process(rawText, { cmd, preserveJson });
  recordStat({
    host, mode: cfg.mode, tool: toolName || 'unknown',
    rawChars: res.rawChars, outChars: res.outChars, savedChars: res.savedChars,
    rules: res.rules, cmd, rawText, cleanedText: res.text
  });
  return res.changed ? res.text : null;
}
