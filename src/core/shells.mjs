/** Shell selection for a command is independent of quoting the outer job invocation. */
import fs from 'node:fs';
import { envValue, IS_WIN } from '../config/paths.mjs';
import { findExecutable } from '../adapters/runtime.mjs';

function buildPowerShellArgs(cmd) {
  const script = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '$OutputEncoding = [System.Text.Encoding]::UTF8',
    '$global:LASTEXITCODE = 0',
    cmd,
    '$__of_ok = $?',
    '$__of_ec = $LASTEXITCODE',
    // A successful cmdlet leaves the last native exit code stale.
    'if ($__of_ok) { exit 0 }',
    'if ($null -ne $__of_ec -and $__of_ec -ne 0) { exit [int]$__of_ec }',
    'exit 1'
  ].join('\n');
  return ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
}

// The Windows system bash.exe can be a WSL launcher; it is not Git Bash and
// does not run commands in the host's Windows filesystem or environment.
export function findWindowsBash(env = process.env) {
  const dirs = (envValue(env, 'PATH') || '').split(';').filter(dir => !/[\\/]system32[\\/]?$/i.test(dir));
  const roots = [envValue(env, 'ProgramFiles') || 'C:\\Program Files', envValue(env, 'ProgramFiles(x86)') || 'C:\\Program Files (x86)'];
  const git = roots.flatMap(dir => [dir + '\\Git\\bin', dir + '\\Git\\usr\\bin']);
  return findExecutable(['bash'], git, { PATH: dirs.join(';') });
}

const PS_SYNTAX = /\b(?:Get|Set|Select|Where|ForEach|Out|Write|Remove|New|Test|ConvertFrom|ConvertTo|Format)-[a-z]|\$env:|\$_|\$\(/i;
const CMD_SYNTAX = /(?:^|[|&\n])\s*(?:dir\s+\/[a-z]|set\s+[A-Za-z_][A-Za-z0-9_]*=|if\s+errorlevel\b|type\s+\S|findstr\b|where\s+\S)/i;

function detectWindowsShell(cmd, pref, host, env) {
  if (pref === 'bash' || (host === 'claude' && pref === 'auto')) {
    const bin = findWindowsBash(env);
    if (bin) return { bin, args: ['-c', cmd] };
    if (pref === 'bash') throw new Error('Bash not found for job');
  }
  const pwsh = pref !== 'cmd' && findExecutable(['pwsh'], [], env);
  const useCmd = pref === 'cmd' || (pref === 'auto' && !PS_SYNTAX.test(cmd) &&
    (/%\w+%/.test(cmd) || CMD_SYNTAX.test(cmd) || (!pwsh && /&&|\|\|/.test(cmd))));
  if (useCmd) {
    const bin = envValue(env, 'COMSPEC', true) || 'cmd.exe';
    return { bin, args: ['/d', '/s', '/c', `"${cmd}"`], verbatim: true };
  }
  return { bin: pwsh || 'powershell.exe', args: buildPowerShellArgs(cmd) };
}

const POSIX_SHELLS = ['sh', 'bash', 'zsh', 'fish'];

export function commandSpec(command, { host = 'cli', env = process.env, isWin = IS_WIN,
  windowsShell, config, posixShell = 'sh' } = {}) {
  if (Array.isArray(command)) return { bin: command[0], args: command.slice(1) };
  if (isWin) return detectWindowsShell(command, windowsShell || config?.windowsShell || 'auto', host, env);
  if (!POSIX_SHELLS.includes(posixShell)) throw new Error('unsupported job shell');
  return { bin: posixShell === 'sh' ? (fs.existsSync('/bin/sh') ? '/bin/sh' : 'sh') : posixShell, args: ['-c', command] };
}

// A hook may not know the caller's interpreter. $SHELL describes the login
// shell, not necessarily the host tool. Don't translate dialect-specific code.
export function canWrapShell(cmd, { outerShell, windowsShell = 'auto', env = process.env, isWin = IS_WIN }) {
  if (!isWin) {
    if (outerShell) return POSIX_SHELLS.includes(outerShell) &&
      (outerShell === 'sh' || Boolean(findExecutable([outerShell], [], env)));
    const dialectSyntax = /\[\[|\(\(|[<>]\(|\$['"]|\$\{[!^]|\$[({]?(?:BASH|ZSH)\w*|\|&|&>|\*\*\/|\{[^{}\s]*,[^{}\s]*\}|\b\w+\+?=\(|\bpipefail\b/;
    const dialectBuiltin = /(?:^|[;\n])\s*(?:source|function|shopt|setopt|autoload|fish_\w+|and|or|set\s+-\w*[gx])\b/;
    return !dialectSyntax.test(cmd) && !dialectBuiltin.test(cmd);
  }
  if (outerShell && !['bash', 'powershell', 'cmd'].includes(outerShell)) return false;
  const dialect = windowsShell === 'auto' ? outerShell : windowsShell;
  if (!dialect) return !PS_SYNTAX.test(cmd) && !CMD_SYNTAX.test(cmd) && !/[$`%!]|&&|\|\||\[\[|[<>]\(/.test(cmd);
  if (dialect === 'bash') return Boolean(findWindowsBash(env));
  if (dialect === 'powershell' && /&&|\|\|/.test(cmd)) {
    return Boolean(findExecutable(['pwsh'], [], env));
  }
  return true;
}

const quotePosix = s => `'${s.replace(/'/g, `'\\''`)}'`;
const quotePS = s => `'${s.replace(/'/g, "''")}'`;

export function formatWrappedInvocation({ nodeBin, binScript, jobFile, host = 'cli',
  isWin = IS_WIN, nodeOnPath = true, outerShell }) {
  if (!isWin) {
    const quote = s => quotePosix(outerShell === 'fish' ? s.replace(/\\/g, '\\\\') : s);
    return `${quote(nodeBin)} ${quote(binScript)} _exec-job ${quote(jobFile)}`;
  }
  // Keep the legacy defaults for direct callers. Real hooks pass an explicit
  // dialect or '' (only use a form common to PowerShell, cmd and Git Bash).
  const shell = outerShell ?? (host === 'claude' ? 'bash' : 'powershell');
  if (!shell && !nodeOnPath) return null;
  const quote = value => {
    if (/["\r\n\u2018-\u201f]/.test(value)) return null;
    const unc = value.startsWith('\\\\');
    if (unc && shell !== 'powershell' && shell !== 'cmd') return null;
    const file = unc ? value : value.replace(/\\/g, '/');
    if (!/[$`%!]/.test(file)) return `"${file}"`;
    if (shell === 'powershell') return quotePS(file);
    if (shell === 'bash') return quotePosix(file);
    if (shell === 'cmd' && !/[%!]/.test(file)) return `"${file}"`;
    return null; // cmd expands %VAR% and may expand !VAR! even inside quotes.
  };
  const node = nodeOnPath ? 'node' : quote(nodeBin);
  const script = quote(binScript), job = quote(jobFile);
  if (!node || !script || !job) return null;
  return `${!nodeOnPath && shell === 'powershell' ? '& ' : ''}${node} ${script} _exec-job ${job}`;
}
