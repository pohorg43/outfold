/**
 * Unified tool & MCP policy shared identically across all host adapters.
 * Guarantees file read/edit/write/patch tools are immutable while supporting
 * `mcpPolicy: "safe" | "opt-in" | "off"` plus user `tools.allow` / `tools.deny` globs.
 */

const BUILTIN_FILTERABLE = new Set([
  'bash', 'shell', 'run_command', 'powershell', 'pwsh', 'terminal',
  'grep', 'ripgrep', 'rg', 'glob', 'find', 'ls', 'search_files',
  'webfetch', 'web_fetch', 'web_extract', 'websearch', 'web_search',
  'execute_code'
]);

const IMMUTABLE_FILE_IO_RE =
  /(?:^|[_.:/-])(?:read|read_file|read_image|read_multiple_files|read_text_file|read_slices|view_file|get_file|edit|edit_file|multi_edit|write|write_file|create_file|replace_file|apply_edits|apply_patch|patch|patch_file|modify_file|str_replace_editor|get_symbol|find_symbol|read_symbol|replace_symbol_body|insert_after_symbol|insert_before_symbol|rename_symbol|get_code|read_code|get_source|get_definition|find_definition|get_file_outline|quick_outline|pack_codebase|output_slice|ctx_search|ctx_fetch_and_index|ctx_batch_execute)(?:$|[_.:/-])/i;

const EXPLICIT_MCP_RE = /^(?:call_mcp_tool|mcp_.+|[a-z0-9-]+__[a-z0-9_-]+)$/i;

export function normalizeToolName(name) {
  return String(name || '').trim().toLowerCase();
}

export function matchesGlob(value, pattern) {
  const v = normalizeToolName(value).replace(/[.:]/g, '_');
  const p = normalizeToolName(pattern).replace(/[.:]/g, '_');
  if (!v || !p) return false;
  if (!p.includes('*')) return v === p;
  const re = new RegExp('^' + p.split('*').map((s) => RegExp.escape(s)).join('.*') + '$');
  return re.test(v);
}

export function isImmutableFileTool(toolName, innerToolName = '') {
  const a = normalizeToolName(toolName);
  const b = normalizeToolName(innerToolName);
  return IMMUTABLE_FILE_IO_RE.test(a) || (b !== '' && IMMUTABLE_FILE_IO_RE.test(b));
}

export function isExplicitMcpTool(toolName) {
  return EXPLICIT_MCP_RE.test(normalizeToolName(toolName));
}

/**
 * Decides whether a tool output should be filtered by `outfold`.
 * Returns `{ allow: boolean, reason: string }`.
 */
export function evaluateToolPolicy({ toolName, innerToolName = '', config = {} }) {
  const name = normalizeToolName(toolName);
  if (!name) return { allow: false, reason: 'empty' };

  const deny = config.tools?.deny || [];
  if (deny.some((pat) => matchesGlob(name, pat) || (innerToolName && matchesGlob(innerToolName, pat)))) {
    return { allow: false, reason: 'user-deny' };
  }

  // Hard safety invariant: never filter file read/edit/write/patch tools
  if (isImmutableFileTool(name, innerToolName)) {
    return { allow: false, reason: 'immutable-file-io' };
  }

  const allowList = config.tools?.allow || [];
  if (allowList.some((pat) => matchesGlob(name, pat) || (innerToolName && matchesGlob(innerToolName, pat)))) {
    return { allow: true, reason: 'user-allow' };
  }

  if (BUILTIN_FILTERABLE.has(name.replace(/[.:]/g, '_'))) {
    return { allow: true, reason: 'builtin' };
  }

  if (isExplicitMcpTool(name)) {
    const mcpPolicy = config.mcpPolicy || 'safe';
    if (mcpPolicy === 'safe') return { allow: true, reason: 'mcp-safe' };
    return { allow: false, reason: `mcp-${mcpPolicy}` };
  }

  return { allow: false, reason: 'unmatched' };
}
