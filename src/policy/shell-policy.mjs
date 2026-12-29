/**
 * Universal shell command classifier (deny-list design).
 * Wraps any non-interactive CLI command while skipping daemons, streaming followers,
 * bare REPLs, file redirects, trivial silent builtins, and already-wrapped commands.
 */

const INTERACTIVE_BARE_RE =
  /^(?:emacs|top|ssh|telnet|tmux|screen|su|bash|sh|zsh|fish|dash|pwsh|powershell|cmd|python3?|node|nodejs|irb|pry|ghci|lua|psql|mysql|sqlite3|redis-cli|mongosh)$/i;

const TRIVIAL_BUILTIN_RE =
  /^(?:cd|pwd|true|false|exit|export|unset|set|alias|unalias|source|\.|mkdir|rmdir|touch|rm|cp|mv|ln|chmod|chown|sleep|kill|pkill|pgrep|echo|printf)$/i;

export function stripLeadingEnv(cmd) {
  let cur = String(cmd || '').trim();
  for (let i = 0; i < 8; i++) {
    const next = cur
      .replace(/^(?:cd|Set-Location|Push-Location|sl|pushd)\s+(?:-(?:Path|LiteralPath)\s+)?(?:"[^"]*"|'[^']*'|[^"'\s]\S*)(?:\s*(?:&&|;)\s*|$)/i, '')
      .replace(/^umask\s+[0-7]+(?:\s*(?:&&|;)\s*|$)/i, '')
      .replace(/^\$env:[A-Za-z_][A-Za-z0-9_]*\s*=\s*(?:"(?:`|\\.|[^"])*"|'(?:''|[^'])*'|\$[A-Za-z0-9_:.]+|[^"'\s;|]+)(?:\s*(?:&&|;)\s*|$)/i, '')
      .replace(/^unset\s+(?:-[fv]\s+)?[A-Za-z_][A-Za-z0-9_]*(?:\s+[A-Za-z_][A-Za-z0-9_]*)*(?:\s*(?:&&|;)\s*|$)/, '')
      .replace(/^env\s+(?:(?:-u(?:\s*\S+)|--unset(?:=|\s+)\S+|[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"\\])*"|'[^']*'|[^"'\s]\S*))\s+)+/, '')
      .replace(/^export\s+(?:[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"\\])*"|'[^']*'|[^"'\s]\S*)\s*)+(?:\s*(?:&&|;)\s*|$)/, '')
      .replace(/^[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"\\])*"|'[^']*'|[^"'\s;|]+)(?:\s*(?:&&|;)\s*|\s+|$)/, '')
      .replace(/^time\s+/, '');
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

function parseHeredocOp(text, i) {
  if (text[i + 2] === '<') return { opaque: true }; // bash here-string <<<
  let pos = i + 2;
  const stripTabs = text[pos] === '-';
  if (stripTabs) pos++;
  while (pos < text.length && (text[pos] === ' ' || text[pos] === '\t')) pos++;
  let delim = '';
  let quoted = false;
  let q = '';
  while (pos < text.length) {
    const ch = text[pos];
    if (q) {
      if (ch === q) {
        q = '';
        pos++;
        continue;
      }
      if (q === '"' && ch === '\\' && pos + 1 < text.length) {
        delim += text[++pos];
        pos++;
        continue;
      }
      delim += ch;
      pos++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quoted = true;
      q = ch;
      pos++;
      continue;
    }
    if (ch === '\\' && pos + 1 < text.length) {
      quoted = true;
      delim += text[++pos];
      pos++;
      continue;
    }
    if (/[\s;|&()<>#\r\n]/.test(ch)) break;
    delim += ch;
    pos++;
  }
  if (!delim || q || /[$`]/.test(delim)) return { opaque: true };
  return { opaque: false, delim, stripTabs, quoted, end: pos };
}

function skipHeredocBodies(text, nlIdx, pending) {
  let cursor = nlIdx + 1;
  const bodies = [];
  for (const op of pending) {
    const bodyStart = cursor;
    let found = false;
    while (cursor <= text.length) {
      const nextNl = text.indexOf('\n', cursor);
      const lineEnd = nextNl === -1 ? text.length : nextNl;
      let line = text.slice(cursor, lineEnd).replace(/\r$/, '');
      if (op.stripTabs) line = line.replace(/^\t+/, '');
      if (line === op.delim) {
        bodies.push({ start: bodyStart, end: cursor, quoted: op.quoted });
        cursor = nextNl === -1 ? text.length : nextNl + 1;
        found = true;
        break;
      }
      if (nextNl === -1) break;
      cursor = nextNl + 1;
    }
    if (!found) return { closed: false };
  }
  return { closed: true, nextIndex: cursor - 1, bodies };
}

export function splitTopLevelSegments(cmd) {
  const segs = [];
  let cur = '';
  let quote = '';
  let paren = 0;
  let pendingHeredocs = [];
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && quote === '"' && i + 1 < cmd.length) cur += cmd[++i];
      else if (ch === quote) quote = '';
      continue;
    }
    // Fold unquoted POSIX `\<newline>` line continuations into spaces so multi-line
    // CLI invocations do not split flags or trailing `\` into bogus segments.
    if (ch === '\\') {
      if (cmd[i + 1] === '\n') {
        cur += ' ';
        i++;
        continue;
      }
      if (cmd[i + 1] === '\r' && cmd[i + 2] === '\n') {
        cur += ' ';
        i += 2;
        continue;
      }
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '<' && cmd[i + 1] === '<') {
      const op = parseHeredocOp(cmd, i);
      if (!op.opaque) {
        pendingHeredocs.push(op);
        cur += cmd.slice(i, op.end);
        i = op.end - 1;
        continue;
      }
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
        if (ch === '\n' && pendingHeredocs.length > 0) {
          const res = skipHeredocBodies(cmd, i, pendingHeredocs);
          if (!res.closed) break;
          i = res.nextIndex;
          pendingHeredocs = [];
        }
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) segs.push(cur.trim());
  return segs;
}

function program(file) {
  return file.replace(/^.*[\\/]/, '').replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase();
}

function skipOptions(argv, i, takesValue) {
  while (argv[i]?.startsWith('-')) {
    const flag = argv[i++];
    if (flag === '--') break;
    if (takesValue.test(flag)) i++;
  }
  return i;
}

// Only unwrap known launchers. An arbitrary argument is never a command.
function commandArgs(argv) {
  let i = 0;
  while (i < argv.length) {
    const name = program(argv[i]);
    if (name === 'env') {
      i = skipOptions(argv, i + 1, /^(?:-u|--unset|-C|--chdir)$/);
      while (/^[A-Za-z_]\w*=/.test(argv[i])) i++;
    } else if (name === 'sudo') {
      i = skipOptions(argv, i + 1, /^(?:-u|-g|--user|--group)$/);
    } else if (/^(?:exec|command|time)$/.test(name) && !argv[i + 1]?.startsWith('-')) {
      i++;
    } else break;
  }
  return i && i < argv.length ? argv.slice(i) : argv;
}

function isWrapper(argv) {
  const name = program(argv[0]);
  if (name === 'outfold' || name === 'claude-codex-token-saver') return true;
  if (name === 'tokf' || name === 'token-saver') return argv[1] === 'run';
  const script = name === 'node' || name === 'nodejs' ? 1 : 0;
  return /(?:^|[\\/])outfold\.mjs$/i.test(argv[script]) && argv[script + 1] === '_exec-job' && Boolean(argv[script + 2]);
}

// The caller already has argv. Never join arguments into a new command line.
export function isStreamingCommand(argv) {
  if (!Array.isArray(argv) || !argv.length) return false;
  const state = { commands: [] };
  addCommand(state, argv);
  return state.commands.some(isLive);
}

function isLive(argv) {
  const name = program(argv[0]);
  if (argv.length === 1 && INTERACTIVE_BARE_RE.test(name)) return true;
  if (/^(?:vim?|nvim|nano|less|more|htop|btop|watch)$/.test(name)) {
    return !argv.includes('--help') && !argv.includes('--version');
  }
  if (/^(?:node|nodejs|python3?|sh|bash|zsh)$/.test(name) && /^(-i|--interactive)$/.test(argv[1])) return true;
  const stop = argv.indexOf('--', 1);
  const args = stop === -1 ? argv : argv.slice(0, stop);
  if (name === 'get-content' || name === 'gc') return args.some(a => /^-wait(?::\$?true)?$/i.test(a));
  if (name === 'tail') {
    return args.some(a => /^--follow(?:=name|=descriptor)?$/.test(a) || (/^-[a-z]+\d*$/i.test(a) && /f/i.test(a)));
  }
  if (name === 'journalctl') return args.some(a => a === '--follow' || (/^-[a-z]+$/i.test(a) && a.includes('f')));
  if (name === 'adb' || name === 'logcat') {
    const i = name === 'adb' ? skipOptions(args, 1, /^-(?:s|t|H|P|L)$/) : 0;
    if (name === 'adb' && args[i] !== 'logcat') return false;
    // -t implies dump; -T starts at the requested time/count and keeps reading.
    return !args.slice(i + 1).some(a => /^(?:-d|--dump|-t\d*|-c|--clear|-g)$/.test(a));
  }
  if (/^(?:docker|docker-compose|podman|kubectl)$/.test(name)) {
    let i = skipOptions(args, 1, /^(?:-n|--namespace|--context|--kubeconfig|-H|--host|--config|-f|--file|-p|--project-name)$/);
    if (name === 'docker' && args[i] === 'compose') i = skipOptions(args, i + 1, /^(?:-f|--file|-p|--project-name|--profile|--env-file)$/);
    return args[i] === 'logs' && args.slice(i + 1).some(a => /^(?:-f|--follow)(?:=true)?$/.test(a));
  }
  return false;
}

// Inspect one explicit shell payload only. In sh -c, extra arguments are
// positional parameters; in cmd /c and pwsh -Command they can be command words.
function addCommand(state, argv, nested = false) {
  const args = commandArgs(argv);
  state.commands.push(args);
  if (nested) return;
  const name = program(args[0]);
  if (/^(?:sh|bash|dash|zsh|fish)$/.test(name) && /^-[il]*c$/.test(args[1])) {
    if (args[2]) inspectShell(args[2], state);
    return;
  }
  let i = 1;
  if (name === 'pwsh' || name === 'powershell') {
    while (/^-(?:NoProfile|NoLogo|NonInteractive)$/i.test(args[i])) i++;
    if (!/^-(?:Command|c)$/i.test(args[i])) return;
  } else if (name === 'cmd') {
    while (/^\/[dsq]$/i.test(args[i])) i++;
    if (!/^\/c$/i.test(args[i])) return;
  } else return;
  if (i + 2 === args.length) inspectShell(args[i + 1], state);
  else if (i + 2 < args.length) state.commands.push(commandArgs(args.slice(i + 1)));
}

// Inspect command positions only; these words are never used to execute or
// rewrite the input. RTK and stats still use the raw top-level splitter above.
function inspectShell(text, parent) {
  const state = parent || { commands: [], redirect: false, intermediateRedirectOnly: false, background: false, heredoc: false, hasHeredoc: false };
  let argv = [], word = null, quote = '', target = false, pendingHeredocs = [];
  let seenRedirect = false, cmdRedirect = false, producerAfterRedirect = false;
  function endWord() {
    if (word === null) return;
    if (target) {
      if (word !== '/dev/null') {
        state.redirect = true;
        seenRedirect = true;
        cmdRedirect = true;
        producerAfterRedirect = false;
      }
      target = false;
    } else if (argv.length || !/^[A-Za-z_]\w*=/.test(word)) {
      argv.push(word);
    }
    word = null;
  }
  function endCommand() {
    endWord();
    if (target) {
      state.redirect = true;
      seenRedirect = true;
      cmdRedirect = true;
      producerAfterRedirect = false;
      target = false;
    }
    if (argv.length) {
      addCommand(state, argv, Boolean(parent));
      if (seenRedirect && !cmdRedirect && !TRIVIAL_BUILTIN_RE.test(program(argv[0]))) {
        producerAfterRedirect = true;
      }
      argv = [];
    }
    cmdRedirect = false;
  }

  for (let i = 0; i < text.length; i++) {
    const ch = text[i], next = text[i + 1];
    if (quote) {
      if (ch === "'" && quote === "'" && next === "'") word += text[++i]; // PowerShell ''
      else if (ch === quote) quote = '';
      else if (quote === '"' && ch === '\\' && (next === '"' || next === '\\')) word += text[++i];
      else word += ch;
      continue;
    }
    if (ch === '#' && word === null) {
      while (i < text.length && text[i] !== '\n') i++;
      endCommand();
      if (i < text.length && pendingHeredocs.length > 0) {
        const res = skipHeredocBodies(text, i, pendingHeredocs);
        if (!res.closed) { state.heredoc = true; break; }
        i = res.nextIndex;
        pendingHeredocs = [];
      }
    } else if (ch === '<' && next === '<') {
      endWord();
      const op = parseHeredocOp(text, i);
      if (op.opaque) {
        state.heredoc = true;
        break;
      }
      state.hasHeredoc = true;
      pendingHeredocs.push(op);
      i = op.end - 1;
    } else if (ch === '@' && /^@['"][ \t]*\r?\n/.test(text.slice(i))) {
      // No attempt to parse a PowerShell here-string.
      state.heredoc = true;
      break;
    } else if (ch === '"' && /^\/c$/i.test(argv.at(-1)) && program(argv[0]) === 'cmd' &&
               text.endsWith('""') && (next === '"' || /^"node(?:\.exe)?\s/i.test(text.slice(i)))) {
      // An outer pair from cmd /s /c encloses the separately quoted job paths.
      word = text.slice(i + 1, -1);
      break;
    } else if (ch === '"' || ch === "'") {
      word ??= '';
      quote = ch;
    } else if (ch === '\\' && next && /[\s'";&|()<>#\\]/.test(next)) {
      i++;
      if (next !== '\n') word = (word ?? '') + next;
    } else if (ch === '>' || (ch === '&' && next === '>')) {
      if (ch === '&') i++;
      else if (/^\d+$/.test(word)) word = null; // fd number, not an argument
      endWord();
      if (text[i + 1] === '>' || text[i + 1] === '|') i++;
      const fd = /^&(?:\d+|-)(?=[\s;|&)]|$)/.exec(text.slice(i + 1));
      if (fd) i += fd[0].length;
      else target = true;
    } else if (';|&()\n'.includes(ch)) {
      endWord();
      if ((ch === '|' && (next === '|' || next === '&')) || (ch === '&' && next === '&')) i++;
      else if (ch === '&' && argv.length) state.background = true; // leading & is a PS call operator
      endCommand();
      if (ch === '\n' && pendingHeredocs.length > 0) {
        const res = skipHeredocBodies(text, i, pendingHeredocs);
        if (!res.closed) { state.heredoc = true; break; }
        i = res.nextIndex;
        pendingHeredocs = [];
      }
    } else if (/\s/.test(ch)) {
      endWord();
    } else {
      word = (word ?? '') + ch;
    }
  }
  endCommand();
  if (pendingHeredocs.length > 0) state.heredoc = true;
  state.intermediateRedirectOnly = Boolean(state.redirect && producerAfterRedirect);
  return state;
}

const DIALECT_EXPANSION_RE = /\$\{[!^]|\$[({]?(?:BASH|ZSH)\w*/g;

export function hasHeredoc(cmd) {
  const st = inspectShell(String(cmd || ''));
  return Boolean(st.hasHeredoc || st.heredoc);
}

/**
 * Strips single/double-quoted data payloads, comments, and closed POSIX heredoc
 * bodies while preserving unquoted shell syntax and bash/zsh expansions (`$'...'`,
 * `$"..."`, `"${!arr[@]}"`, `"$BASH_VERSION"`).
 */
export function stripShellLiterals(cmd) {
  const text = String(cmd || '');
  let out = '';
  let pendingHeredocs = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" ) {
      let j = i + 1;
      while (j < text.length && text[j] !== "'") j++;
      if (j < text.length) {
        out += "''";
        i = j;
      } else {
        out += text.slice(i);
        break;
      }
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      let inner = '';
      while (j < text.length) {
        if (text[j] === '\\' && j + 1 < text.length) {
          j += 2;
          continue;
        }
        if (text[j] === '"') break;
        inner += text[j++];
      }
      if (j < text.length) {
        const hits = inner.match(DIALECT_EXPANSION_RE);
        out += hits ? `"${hits.join(' ')}"` : '""';
        i = j;
      } else {
        out += text.slice(i);
        break;
      }
      continue;
    }
    if (ch === '#' && (i === 0 || /[\s;|&()\n]/.test(text[i - 1]))) {
      while (i < text.length && text[i] !== '\n') i++;
      if (i < text.length) {
        out += '\n';
        if (pendingHeredocs.length > 0) {
          const res = skipHeredocBodies(text, i, pendingHeredocs);
          if (!res.closed) { out += text.slice(i + 1); break; }
          for (const b of res.bodies) {
            if (!b.quoted) {
              const hits = text.slice(b.start, b.end).match(DIALECT_EXPANSION_RE);
              if (hits) out += hits.join(' ') + '\n';
            }
          }
          i = res.nextIndex;
          pendingHeredocs = [];
        }
      }
      continue;
    }
    if (ch === '\\' && i + 1 < text.length) {
      out += text.slice(i, i + 2);
      i++;
      continue;
    }
    if (ch === '<' && text[i + 1] === '<') {
      const op = parseHeredocOp(text, i);
      if (op.opaque) {
        out += text.slice(i);
        break;
      }
      pendingHeredocs.push(op);
      out += text.slice(i, op.end);
      i = op.end - 1;
      continue;
    }
    out += ch;
    if (ch === '\n' && pendingHeredocs.length > 0) {
      const res = skipHeredocBodies(text, i, pendingHeredocs);
      if (!res.closed) { out += text.slice(i + 1); break; }
      for (const b of res.bodies) {
        if (!b.quoted) {
          const hits = text.slice(b.start, b.end).match(DIALECT_EXPANSION_RE);
          if (hits) out += hits.join(' ') + '\n';
        }
      }
      i = res.nextIndex;
      pendingHeredocs = [];
    }
  }
  return out;
}

export function isAlreadyWrappedCommand(cmd) {
  return inspectShell(String(cmd || '')).commands.some(isWrapper);
}

export function hasTopLevelFileRedirect(cmd) {
  return inspectShell(String(cmd || '')).redirect;
}

export function classifyShellCommand(cmd) {
  const { commands, redirect, intermediateRedirectOnly, background, heredoc } = inspectShell(String(cmd || ''));
  if (heredoc) return { wrap: false, reason: 'heredoc' };
  if (commands.some(isWrapper)) return { wrap: false, reason: 'already-wrapped' };
  if (redirect && !intermediateRedirectOnly) return { wrap: false, reason: 'file-redirect' };
  if (commands.some(isLive)) return { wrap: false, reason: 'interactive-or-streaming' };
  if (background || commands.some(([file]) => program(file) === 'nohup')) return { wrap: false, reason: 'background' };
  if (!commands.length) return { wrap: false, reason: 'empty' };
  if (commands.every(([file]) => TRIVIAL_BUILTIN_RE.test(file))) return { wrap: false, reason: 'trivial-builtin' };
  return { wrap: true, reason: 'eligible' };
}
