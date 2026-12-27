/**
 * Phase 2: Protected spans helper — shields quoted strings, inline code backticks,
 * and diff hunks from accidental whitespace or padding mutations.
 */

// Line-based transforms cannot tell whether padding, redraws or even repeated
// lines are literal data. Opt out before section splitting can hide the opener.
const FENCED_RE = /^[ \t]*(?:```|~~~[\w+-]*[ \t]*$)|'''|"""/m;
const HEREDOC_RE = /<<[-~]?[ \t]*(?:'[^'\r\n]+'|"[^"\r\n]+"|\\?[\w.-]+)[ \t]*(?:[;<>|&#]|$)|@['"][ \t]*$/m;
const YAML_BLOCK_RE = /^[ \t]*(?:-[ \t]+)?(?:[\p{L}\p{N}_.-]+:|"[^"\r\n]+":|'[^'\r\n]+':|-)[ \t]+[|>][1-9+-]{0,2}[ \t]*(?:#.*)?$/mu;
const YAML_ROOT_RE = /^(?:---[ \t]*\r?\n)?[|>][1-9+-]{0,2}[ \t]*(?:#[^\r\n]*)?\r?\n[ \t]/;
const MULTILINE_STRING_RE = /^[ \t]*(?:(?:[\w$.]+[ \t]+)?[\w$.]+[ \t]*[:=][ \t]*|(?:echo|printf)[ \t]+)?(?:"(?:[^"\\\r\n]|\\.)*|'(?:[^'\\\r\n]|\\.)*)\r?\n/m;
const SOURCE_RE = /^[ \t]*(?:export[ \t]+)?(?:const|let|var|function|class|def|import|public|private)[ \t]+\w/;
const SOURCE_CMD_RE = /^(?:cat|head|tail|type|get-content|gc)[ \t].*(?:\.(?:[cm]?[jt]sx?|py|rb|go|rs|[ch](?:pp)?|java|kt|cs|sh|ps1|ya?ml|toml|sql)|Makefile)["']?(?:\s|$)/i;
const SEARCH_CMD_RE = /(?:batch_search|\bgrep\b|\brg\b|\bripgrep\b|\bsearch_files\b)/i;
const SEARCH_BATCH_HDR_RE = /^## Query \d+ \[[a-z]+\]/m;

export function isSourceReadCmd(cmd) {
  return SOURCE_CMD_RE.test(String(cmd || ''));
}

function isSearchOutput(text, cmd) {
  return SEARCH_CMD_RE.test(String(cmd || '')) || SEARCH_BATCH_HDR_RE.test(text.slice(0, 512));
}

function hasMultilineTemplate(text) {
  if (!text.includes('`') || !/(?:^|[=(:,>{]|\breturn)[ \t]*[\w$.]*`/m.test(text)) return false;
  // A closing backtick in an inline code example isn't another opener.
  let open = false;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\' && text[i + 1] !== '\n') i++;
    else if (text[i] === '`') open = !open;
    else if (open && text[i] === '\n') return true;
  }
  return false;
}

export function explainSensitiveLayout(text, cmd) {
  // Search/grep outputs return disconnected code snippets where unpaired backticks,
  // quotes, or ``` lines are normal and must not disable search-compact/path-tree.
  if (isSearchOutput(text, cmd)) return null;

  // Most logs have none of the delimiters that introduce a literal.
  if (text.includes('\n') && /["'`~<>|]/.test(text)) {
    if (FENCED_RE.test(text)) return 'fenced-code';
    if (HEREDOC_RE.test(text)) return 'heredoc';
    if (YAML_BLOCK_RE.test(text) || YAML_ROOT_RE.test(text)) return 'yaml-block';
    if (hasMultilineTemplate(text)) return 'multiline-template';
    if (MULTILINE_STRING_RE.test(text)) return 'multiline-string';
  }

  // Mere indentation isn't column padding. Keep ordinary budget handling for
  // long sources without any whitespace at risk (e.g. minified bundles).
  if ((SOURCE_RE.test(text) || SOURCE_CMD_RE.test(cmd || '')) &&
    /\r|[ \t]$|\n\n\n|\S {2}(?: |\t)/m.test(text)) {
    return 'source-layout';
  }
  return null;
}

export function hasSensitiveLayout(text, cmd) {
  return Boolean(explainSensitiveLayout(text, cmd));
}

export function collapseUnquotedPadding(line) {
  if (!line || !/ {3,}/.test(line)) return line;
  const mIndent = line.match(/^([ \t]*)(.*)$/);
  const indent = mIndent[1];
  const rest = mIndent[2];
  if (!rest || !/ {3,}/.test(rest)) return line;

  // Preserve leading indentation; inside rest, skip single/double quotes and inline backticks.
  let out = '';
  let quote = '';
  let i = 0;
  while (i < rest.length) {
    const ch = rest[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && quote !== '`' && i + 1 < rest.length) {
        out += rest[++i];
      } else if (ch === quote) {
        quote = '';
      }
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === ' ' && rest[i + 1] === ' ' && rest[i + 2] === ' ') {
      while (i < rest.length && rest[i] === ' ') i++;
      out += '  ';
      continue;
    }
    out += ch;
    i++;
  }
  return indent + out;
}

export function isDiffHunkLine(line) {
  return line.startsWith('@@ ') || line.startsWith('+') || line.startsWith('-') || line.startsWith(' ');
}
