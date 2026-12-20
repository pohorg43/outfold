/**
 * Universal shell command classifier (deny-list design).
 * Wraps any non-interactive CLI command while skipping daemons, streaming followers,
 * bare REPLs, file redirects, trivial silent builtins, and already-wrapped commands.
 */

import { isAlreadyWrappedCommand } from './foreign-filters.mjs';

const INTERACTIVE_BARE_RE =
  /^(?:sudo\s+)?(?:vim?|nvim|nano|emacs|less|more|top|htop|btop|watch|ssh|telnet|tmux|screen|su|bash|sh|zsh|fish|dash|pwsh|powershell|cmd|python3?|node|irb|pry|ghci|lua|psql|mysql|sqlite3|redis-cli|mongosh)(?:\.exe)?\s*$/i;

const STREAMING_CMD_RE =
  /^(?:tail\s+(?:.*\s)?(?:-[a-zA-Z]*f|--follow)(?:\s|$)|journalctl\s+(?:.*\s)?(?:-f|--follow)(?:\s|$)|kubectl\s+logs\s+(?:.*\s)?(?:-f|--follow)(?:\s|$)|docker(?:\s+compose)?\s+logs\s+(?:.*\s)?(?:-f|--follow)(?:\s|$)|adb\s+(?:(?:-s\s+\S+|-d|-e)\s+)?logcat(?:\s+(?!.*(?:-d\b|--dump\b|-t\b)).*)?$)/i;

const TRIVIAL_BUILTIN_RE =
  /^(?:cd|pwd|true|false|exit|export|unset|set|alias|unalias|source|\.|mkdir|rmdir|touch|rm|cp|mv|ln|chmod|chown|sleep|kill|pkill|pgrep|echo|printf)\b/i;

export function stripLeadingEnv(cmd) {
  let cur = String(cmd || '').trim();
  for (let i = 0; i < 6; i++) {
    const next = cur
      .replace(/^cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*(?:&&|;)\s*/, '')
      .replace(/^unset\s+(?:-[fv]\s+)?[A-Za-z_][A-Za-z0-9_]*(?:\s+[A-Za-z_][A-Za-z0-9_]*)*\s*(?:&&|;)\s*/, '')
      .replace(/^env\s+(?:(?:-u\s+\S+|-i|-0|--unset=\S+|[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"\\])*"|'[^']*'|\S+))\s+)+/, '')
      .replace(/^export\s+(?:[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"\\])*"|'[^']*'|\S+)\s*)+(?:&&|;)\s*/, '')
      .replace(/^[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"\\])*"|'[^']*'|\S+)\s*(?:&&|;|\s+)/, '')
      .replace(/^time\s+/, '');
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

export function splitTopLevelSegments(cmd) {
  const segs = [];
  let cur = '';
  let quote = '';
  let paren = 0;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && quote === '"' && i + 1 < cmd.length) cur += cmd[++i];
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '(') paren++;
    else if (ch === ')' && paren > 0) paren--;
    if (paren === 0) {
      const two = cmd.slice(i, i + 2);
      if (two === '&&' || two === '||') {
        if (cur.trim()) segs.push(cur.trim());
        cur = '';
        i++;
        continue;
      }
      if (ch === ';' || ch === '|' || ch === '\n') {
        if (cur.trim()) segs.push(cur.trim());
        cur = '';
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) segs.push(cur.trim());
  return segs;
}

export function hasTopLevelFileRedirect(cmd) {
  const s = String(cmd || '');
  let quote = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < s.length) i++;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '\\' && i + 1 < s.length) {
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '>') {
      if (i > 0 && s[i - 1] === '<') continue;
      let next = i + 1;
      if (s[next] === '>' || s[next] === '|') next++;
      const rest = s.slice(next);
      if (/^(?:&(?:\d+|-)\b|\s*\/dev\/null(?:\s|[;|&)]|$))/.test(rest)) {
        i = next - 1;
        continue;
      }
      if (/^\s*\S/.test(rest)) return true;
    }
  }
  return false;
}

export function classifyShellCommand(cmd) {
  const trimmed = String(cmd || '').trim();
  if (!trimmed) return { wrap: false, reason: 'empty' };
  if (isAlreadyWrappedCommand(trimmed)) return { wrap: false, reason: 'already-wrapped' };
  if (/(?:^|\s)nohup\s|&\s*$/.test(trimmed)) return { wrap: false, reason: 'background' };
  if (!trimmed.includes('\n') && hasTopLevelFileRedirect(trimmed)) {
    return { wrap: false, reason: 'file-redirect' };
  }

  const segs = splitTopLevelSegments(trimmed);
  if (!segs.length) return { wrap: false, reason: 'empty' };

  for (const s of segs) {
    const clean = stripLeadingEnv(s);
    if (INTERACTIVE_BARE_RE.test(clean) || STREAMING_CMD_RE.test(clean)) {
      return { wrap: false, reason: 'interactive-or-streaming' };
    }
  }
  if (segs.every((s) => {
    const clean = stripLeadingEnv(s);
    return !clean || clean.startsWith('#') || TRIVIAL_BUILTIN_RE.test(clean);
  })) {
    return { wrap: false, reason: 'trivial-builtin' };
  }
  return { wrap: true, reason: 'eligible' };
}
