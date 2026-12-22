/**
 * Shared command execution & wrapping runner for CLI hooks (`agy`, `claude`, `outfold run`, `outfold filter`).
 * Preserves exact process exit codes, passes binary buffers untouched, and records stats in a
 * non-blocking detached worker (0 ms tokenizer latency on the command hot path).
 */

import { spawnCaptured } from './spawn-captured.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOME, IS_WIN, resolveRuntimePaths } from '../config/paths.mjs';
import { loadConfig } from '../config/loader.mjs';
import { findExecutable } from '../adapters/runtime.mjs';
import { createEngine, isBinaryBuffer } from './engine.mjs';
import { classifyShellCommand } from '../policy/shell-policy.mjs';
import { findRtkBin, tryRtkRewrite } from '../integrations/rtk.mjs';
import { formatRecallLabel, hashLine, loadRecentFingerprints, makeRecentNamespace, recordStatDetached, saveRawOutput, saveRecentFingerprints } from '../storage/index.mjs';

const BIN_SCRIPT = fileURLToPath(new URL('../../bin/outfold.mjs', import.meta.url));
const toWinPosix = (p) => String(p || '').replace(/\\/g, '/');

function buildPowerShellArgs(cmd) {
  const script = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '$OutputEncoding = [System.Text.Encoding]::UTF8',
    '$global:LASTEXITCODE = 0',
    cmd,
    '$__of_ok = $?',
    '$__of_ec = $LASTEXITCODE',
    'if ($null -ne $__of_ec -and $__of_ec -ne 0) { exit [int]$__of_ec }',
    'if (-not $__of_ok) { exit 1 }',
    'exit 0'
  ].join('\n');
  return ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
}

function detectWindowsShell(cmd, pref = 'auto', host = 'cli', env = process.env) {
  if (host === 'claude' && pref === 'auto') {
    const bashBin = findExecutable(
      ['bash'],
      ['C:\\Program Files\\Git\\bin', 'C:\\Program Files\\Git\\usr\\bin', 'C:\\Program Files (x86)\\Git\\bin'],
      env
    );
    if (bashBin) return { bin: bashBin, args: ['-c', cmd] };
  }
  if (pref === 'cmd') return { bin: env.COMSPEC || 'cmd.exe', args: ['/d', '/s', '/c', `"${cmd}"`], verbatim: true };
  const pwshBin = findExecutable(['pwsh'], [], env);
  const psBin = pwshBin || 'powershell.exe';
  if (pref === 'powershell') return { bin: psBin, args: buildPowerShellArgs(cmd) };
  const isCmdOnly =
    /%\w+%/.test(cmd) ||
    /^\s*(?:dir\s+\/[a-z]|set\s+[A-Za-z_][A-Za-z0-9_]*=.*\s*&&|if\s+errorlevel\b|type\s+\S|findstr\b)/i.test(cmd);
  const needsCmdForChain =
    !pwshBin &&
    /(?:&&|\|\|)/.test(cmd) &&
    !/\b(?:Set-Location|Get-|Select-|Where-|ForEach-|Out-|Write-|Remove-Item|New-Item|Test-Path|ConvertFrom-|ConvertTo-)\b|\$env:|\$_|\$\(/i.test(cmd);
  return isCmdOnly || needsCmdForChain
    ? { bin: env.COMSPEC || 'cmd.exe', args: ['/d', '/s', '/c', `"${cmd}"`], verbatim: true }
    : { bin: psBin, args: buildPowerShellArgs(cmd) };
}

export function formatWrappedInvocation({ nodeBin, binScript, jobFile, host = 'cli', isWin = IS_WIN, nodeOnPath = true }) {
  if (isWin) {
    const scriptArg = `"${toWinPosix(binScript)}"`;
    const jobArg = `"${toWinPosix(jobFile)}"`;
    if (nodeOnPath) return `node ${scriptArg} _exec-job ${jobArg}`;
    if (host === 'claude') return `"${toWinPosix(nodeBin)}" ${scriptArg} _exec-job ${jobArg}`;
    return `& "${toWinPosix(nodeBin)}" ${scriptArg} _exec-job ${jobArg}`;
  }
  const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
  return `${q(nodeBin)} ${q(binScript)} _exec-job ${q(jobFile)}`;
}

export function buildWrappedCommand(cmd, { host = 'cli', env = process.env, config = null } = {}) {
  const cfg = config || loadConfig({ host, env });
  if (cfg.mode === 'off') return { rewritten: null, mode: 'off', method: 'off' };

  const cls = classifyShellCommand(cmd);
  if (!cls.wrap) return { rewritten: null, mode: 'passthrough', method: cls.reason };

  // Optional RTK rewrite + outfold cascade
  let effectiveCmd = cmd;
  let usedRtk = false;
  if (cfg.integrations?.rtk?.enabled && cfg.integrations?.rtk?.rewrite) {
    const rtkBin = findRtkBin(env);
    const rtkRewritten = tryRtkRewrite(cmd, rtkBin);
    if (rtkRewritten) {
      effectiveCmd = rtkRewritten;
      usedRtk = true;
    }
  }

  // Write temp job file so quoting, heredocs, multiline scripts & Windows PowerShell stay 100% intact
  const { jobsDir } = resolveRuntimePaths(env);
  fs.mkdirSync(jobsDir, { recursive: true });
  const jobFile = path.join(jobsDir, `j-${process.pid}-${crypto.randomBytes(4).toString('hex')}.json`);
  fs.writeFileSync(
    jobFile,
    JSON.stringify({ cmd: effectiveCmd, originalCmd: cmd, host, windowsShell: cfg.windowsShell || 'auto' }),
    { mode: 0o600 }
  );

  const rewritten = formatWrappedInvocation({
    nodeBin: process.execPath,
    binScript: BIN_SCRIPT,
    jobFile,
    host,
    isWin: IS_WIN,
    nodeOnPath: IS_WIN ? Boolean(findExecutable(['node'], [], env)) : false
  });

  return {
    rewritten,
    mode: usedRtk ? 'rtk+outfold' : 'outfold',
    method: usedRtk ? 'rtk+outfold' : `outfold:${cfg.mode}`,
    rtkCmd: usedRtk ? effectiveCmd : ''
  };
}

export function execFilteredCommand(cmd, { host = 'cli', originalCmd = '', windowsShell = 'auto', env = process.env } = {}) {
  return new Promise((resolve) => {
    const cfg = loadConfig({ host, env });
    const spec = IS_WIN
      ? detectWindowsShell(cmd, windowsShell || cfg.windowsShell, host, env)
      : { bin: '/bin/sh', args: ['-c', cmd] };

    const { child, readOutput } = spawnCaptured(spec.bin, spec.args, {
      windowsHide: true,
      windowsVerbatimArguments: Boolean(spec.verbatim),
      env
    }, IS_WIN && host === 'codex');

    child.on('error', (err) => {
      process.stderr.write(`outfold runner error: ${err.message}\n`);
      resolve(1);
    });

    child.on('close', (code) => {
      let rawBuf;
      try {
        rawBuf = readOutput();
      } catch (err) {
        process.stderr.write(`outfold capture error: ${err.message}\n`);
        resolve(1);
        return;
      }
      if (cfg.mode === 'off' || isBinaryBuffer(rawBuf)) {
        process.stdout.write(rawBuf);
        resolve(code ?? 0);
        return;
      }

      const rawText = rawBuf.toString('utf8');
      const recentNs = makeRecentNamespace({
        host,
        sessionId: env.CODEX_THREAD_ID || env.CLAUDE_SESSION_ID || env.OUTFOLD_SESSION_ID || '',
        cwd: process.cwd()
      });
      const engine = createEngine(cfg, {
        homeDir: HOME,
        saveRaw: (text, rc) => saveRawOutput(text, rc, env),
        formatRecallLabel,
        hashLine,
        loadRecentFingerprints: (ns) => loadRecentFingerprints(ns, env),
        saveRecentFingerprints: (ns, hashes) => saveRecentFingerprints(ns, hashes, env)
      });
      const res = engine.process(rawText, { cmd: originalCmd || cmd, tool: 'shell', recentNs });
      process.stdout.write(res.text);

      recordStatDetached(
        {
          host,
          mode: cfg.mode,
          tool: 'shell',
          rawChars: res.rawChars,
          outChars: res.outChars,
          savedChars: res.savedChars,
          rules: res.rules,
          cmd: originalCmd || cmd,
          rawText,
          cleanedText: res.text
        },
        env
      );
      resolve(code ?? 0);
    });
  });
}

export async function execJobFile(jobFile, env = process.env) {
  if (!jobFile || !fs.existsSync(jobFile)) {
    process.stderr.write('outfold: missing job file\n');
    return 1;
  }
  let job;
  try {
    job = JSON.parse(fs.readFileSync(jobFile, 'utf8'));
  } finally {
    try { fs.unlinkSync(jobFile); } catch {}
  }
  return execFilteredCommand(String(job.cmd || ''), {
    host: job.host || 'cli',
    originalCmd: job.originalCmd || job.cmd || '',
    windowsShell: job.windowsShell || 'auto',
    env
  });
}

export async function filterStdin({ host = 'cli', mode = '', cmd = '', env = process.env } = {}) {
  const cfg = loadConfig({ host, env });
  if (mode) cfg.mode = mode;
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  const rawBuf = Buffer.concat(chunks);
  if (cfg.mode === 'off' || isBinaryBuffer(rawBuf)) {
    process.stdout.write(rawBuf);
    return 0;
  }
  const rawText = rawBuf.toString('utf8');
  const engine = createEngine(cfg, {
    homeDir: HOME,
    saveRaw: (text, rc) => saveRawOutput(text, rc, env),
    formatRecallLabel
  });
  const res = engine.process(rawText, { cmd });
  process.stdout.write(res.text);
  recordStatDetached(
    {
      host,
      mode: cfg.mode,
      tool: 'stdin',
      rawChars: res.rawChars,
      outChars: res.outChars,
      savedChars: res.savedChars,
      rules: res.rules,
      cmd,
      rawText,
      cleanedText: res.text
    },
    env
  );
  return 0;
}
