/**
 * Optional RTK integration module (`integrations.rtk`).
 * Handles binary discovery, safe command rewriting (never intercepts `find` or streaming cmds),
 * history timestamp attribution, and `rtk gain` summary reading.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { envValue, IS_WIN, resolveHome } from '../config/paths.mjs';
import { hasHeredoc, hasTopLevelFileRedirect, stripLeadingEnv, splitTopLevelSegments } from '../policy/shell-policy.mjs';

// Commands where RTK's domain-specific compression cleanly complements `outfold` in cascade.
// Intentionally EXCLUDED (handled directly by `outfold` with zero signal loss):
// - `find`             (`rtk find` silently truncates at 50 files; outfold `path-tree` is 100% lossless)
// - `grep` / `rg`      (`rtk grep` drops matches beyond limit & truncates lines; outfold `grep-group` is lossless)
// - `cat`/`head`/`tail` (0% gain or lossy code stripping; outfold compresses logs/JSON safely)
// - `diff` / `git diff` (`rtk git diff` strips unified diff headers & can expand; outfold `diff-hdr` keeps hunks byte-identical)
// - `ls -l*`           (`rtk ls` drops timestamps & symbolic permissions; outfold `ls-long` is lossless)
// - `wc`               (`rtk wc` drops directory paths & total line)
// - `curl`             (outfold `json-compact` / `json-table` preserves values & compresses better)
const RTK_CANDIDATE_RE =
  /^(?:(?:\.{1,2}[/\\]|[/\\]|(?:[A-Za-z]:[/\\]))?(?:[^\s/\\]+[/\\])*)?(?:(?:ls|tree|git|gh|glab|gt|printenv|wget|docker|kubectl|oc|aws|psql|pnpm|npm|npx|yarn|bun|bunx|deno|pytest|cargo|go|golangci-lint|jest|vitest|playwright|ctest|dotnet|prisma|mypy|ruff|sqlfluff|eslint|prettier|tsc|ng|next|nix|gradlew|mvn|mvnd|mvnw|sbt|uv|pip|pip3|rspec|rubocop|rake)(?:\.exe|\.cmd|\.bat)?(?=\s|$)|env(?:\.exe|\.cmd|\.bat)?$)/i;

// Segments where `outfold` MUST own compression (never delegate to `rtk rewrite`):
// - lossless / higher-signal local tools (`find`, `grep`/`rg`, `cat`/`head`/`tail`, `diff`, `wc`, `curl`, `git diff`, `git log`, `ls -l*`)
// - machine-readable / structured flags where RTK either corrupts output or spawns for 0% passthrough
//   (`cargo test -- --format json|junit`, `gh --json/--jq/--template`, `go test -bench`)
const RTK_BYPASS_SEGMENT_RE =
  /^(?:(?:\.{1,2}[/\\]|[/\\]|(?:[A-Za-z]:[/\\]))?(?:[^\s/\\]+[/\\])*)?(?:(?:find|grep|egrep|fgrep|rg|ast-grep|cat|head|tail|diff|wc|curl)(?:\.exe)?(?=\s|$)|git(?:\.exe)?\s+(?:(?:-[Cc]\s+\S+|-\S+)\s+)*(?:diff(?=\s|$)|log(?=\s|$))|ls(?:\.exe)?\s+(?:.*\s)?-[a-zA-Z]*l|cargo(?:\.exe)?\s+(?:.*\s)?test\b.*--\s+.*--format(?:=|\s+)(?:json|junit)\b|gh(?:\.exe)?\s+.*(?:--json(?:=|\s|$)|--jq(?:=|\s|$)|--template(?:=|\s|$)|(?:^|\s)-[qt](?:\s|$))|go(?:\.exe)?\s+test\b.*(?:^|\s)-bench(?:=|\s|$|\S))/i;

// Positional / line-oriented pipe consumers: rewriting the upstream producer with RTK
// alters columns/headers before the consumer sees them (e.g. `git log | awk ...`, `docker ps | cut ...`).
const PIPE_CONSUMER_RE =
  /^(?:(?:\.{1,2}[/\\]|[/\\]|(?:[A-Za-z]:[/\\]))?(?:[^\s/\\]+[/\\])*)?(?:sed|awk|gawk|mawk|cut|jq|yq|sort|uniq|tr|xargs|column)(?:\.exe)?(?=\s|$)/i;

const ERROR_SIGNAL_RE =
  /\b(?:error|err|fail(?:ed|ure|ing|s)?|panic(?:ked)?|exception|traceback|fatal|killed|segfault|abort(?:ed)?|exit(?:ed)?\s+(?:code|status)|not found|permission denied|denied|syntaxerror|typeerror|referenceerror|assertion|cannot|could not|unable to|missing|invalid|broken|timeout|timed out)\b|✗|✘|❌|ERR!|\bFAIL\b/i;

export function findRtkBin(env = process.env) {
  const override = envValue(env, 'RTK_BIN');
  if (override !== undefined) {
    const custom = String(override).trim();
    return custom && fs.existsSync(custom) ? custom : null;
  }
  const exe = IS_WIN ? 'rtk.exe' : 'rtk';
  const home = resolveHome(env);
  const localAppData = envValue(env, 'LOCALAPPDATA') || '';
  const programFiles = envValue(env, 'ProgramFiles') || '';
  const programFilesX86 = envValue(env, 'ProgramFiles(x86)') || '';
  const dirs = [
    ...(envValue(env, 'PATH') || '').split(path.delimiter).filter(Boolean),
    path.join(home, '.local', 'bin'),
    path.join(home, '.cargo', 'bin'),
    ...(IS_WIN
      ? [
          localAppData ? path.join(localAppData, 'Programs', 'rtk') : '',
          localAppData ? path.join(localAppData, 'cargo', 'bin') : '',
          programFiles ? path.join(programFiles, 'rtk') : '',
          programFilesX86 ? path.join(programFilesX86, 'rtk') : ''
        ]
      : ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'])
  ];
  for (const d of dirs) {
    if (!d) continue;
    const fp = path.join(d, exe);
    try {
      if (fs.existsSync(fp) && fs.statSync(fp).isFile()) return fp;
    } catch {}
  }
  return null;
}

export function getRtkVersion(rtkBin) {
  if (!rtkBin) return '';
  try {
    return execFileSync(rtkBin, ['--version'], {
      encoding: 'utf8',
      timeout: 1500,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
  } catch {
    return '';
  }
}

export function readRtkSummary(rtkBin) {
  if (!rtkBin) return null;
  try {
    const out = execFileSync(rtkBin, ['gain', '--format', 'json'], {
      encoding: 'utf8',
      timeout: 2500,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    const parsed = JSON.parse(out);
    const s = parsed?.summary || parsed || {};
    return {
      cmds: Number(s.total_commands || s.commands || 0),
      rawTokens: Number(s.total_input || 0),
      outTokens: Number(s.total_output || 0),
      savedTokens: Number(s.total_saved || 0)
    };
  } catch {
    return null;
  }
}

export function parseRtkVersion(banner) {
  const m = String(banner || '').trim().match(/(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), raw: m[0] };
}

export function hasTopLevelPipeToConsumer(cmd) {
  const text = String(cmd || '');
  let quote = '';
  let paren = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < text.length) i++;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '(') paren++;
    else if (ch === ')' && paren > 0) paren--;
    if (paren === 0 && ch === '|') {
      if (text[i + 1] === '|') {
        i++;
        continue;
      }
      const rest = text.slice(i + (text[i + 1] === '&' ? 2 : 1)).trim();
      const firstSeg = splitTopLevelSegments(rest)[0] || '';
      if (firstSeg && PIPE_CONSUMER_RE.test(stripLeadingEnv(firstSeg))) return true;
    }
  }
  return false;
}

export function guardFalseGreenRtkOutput(text, exitCode) {
  const code = Number(exitCode);
  if (!Number.isFinite(code) || code === 0) return { text, guarded: false };
  const body = String(text || '');
  if (body.trim() && ERROR_SIGNAL_RE.test(body)) return { text: body, guarded: false };
  const note = `[outfold] command exited ${code} (RTK summary may have omitted error details)`;
  if (!body) return { text: `${note}\n`, guarded: true };
  return { text: body.endsWith('\n') ? `${body}${note}\n` : `${body}\n${note}`, guarded: true };
}

export function shouldDelegateToRtk(cmd) {
  if (!cmd || hasHeredoc(cmd) || hasTopLevelFileRedirect(cmd)) return false;
  if (hasTopLevelPipeToConsumer(cmd)) return false;
  const segs = splitTopLevelSegments(cmd);
  if (!segs.length) return false;
  if (segs.some((s) => RTK_BYPASS_SEGMENT_RE.test(stripLeadingEnv(s)))) return false;
  return segs.some((s) => RTK_CANDIDATE_RE.test(stripLeadingEnv(s)));
}

export function tryRtkRewrite(cmd, rtkBin) {
  if (!rtkBin || !shouldDelegateToRtk(cmd)) return null;

  try {
    // RTK v1.4+ (`dev-*`) returns exit code 0 (auto-allow) OR exit code 3 (rewrite printed, defer approval).
    // Exit 1 = no rewrite, exit 2 = deny. Always pass `--` before cmd so leading flags are not parsed by rtk.
    const res = spawnSync(rtkBin, ['rewrite', '--', cmd], {
      encoding: 'utf8',
      timeout: 1500,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    if (res.error || (res.status !== 0 && res.status !== 3)) return null;
    const out = String(res.stdout || '').trim();
    if (!out || out === cmd.trim()) return null;
    return out;
  } catch {
    return null;
  }
}

function normalizeRtkCmd(value, rtkBin = '') {
  let cmd = String(value || '').trim();
  if (rtkBin) cmd = cmd.replaceAll(rtkBin, 'rtk');
  return cmd
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^['"]?rtk(?:\.exe)?['"]?\s+/i, '');
}

export function matchRtkCommandEntry(recent, startedAtMs, rewrittenCmd, rtkBin = '') {
  const startedAt = Number(startedAtMs);
  if (!Array.isArray(recent) || !recent.length || !Number.isFinite(startedAt) || startedAt <= 0) return null;
  const target = normalizeRtkCmd(rewrittenCmd, rtkBin);
  if (!target) return null;

  const fresh = recent.filter((e) => {
    const ts = Date.parse(e?.timestamp || '');
    return Number.isFinite(ts) && ts >= startedAt;
  });
  if (!fresh.length) return null;

  const exact = fresh.filter((e) => {
    const c = normalizeRtkCmd(e?.rtk_cmd, rtkBin);
    return c && (target === c || target.startsWith(`${c} `) || c.startsWith(`${target} `));
  });
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return null;

  const prefix = target.split(' ').slice(0, 2).join(' ');
  const byPrefix = fresh.filter((e) => {
    const c = normalizeRtkCmd(e?.rtk_cmd, rtkBin);
    return c && c.split(' ').slice(0, 2).join(' ') === prefix;
  });
  return byPrefix.length === 1 ? byPrefix[0] : null;
}
