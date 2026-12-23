/**
 * Shared command execution & wrapping runner for CLI hooks (`agy`, `claude`, `outfold run`, `outfold filter`).
 * Preserves exact process exit codes, passes binary buffers untouched, and records stats in a
 * detached worker for tokenization when eligible.
 */

import { spawn } from 'node:child_process';
import { claimJson, scratchDir } from '../storage/scratch.mjs';
import { spawnCaptured, waitForCapture } from './spawn-captured.mjs';
import { canWrapShell, commandSpec, formatWrappedInvocation } from './shells.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOME, IS_WIN } from '../config/paths.mjs';
import { loadConfig } from '../config/loader.mjs';
import { findExecutable } from '../adapters/runtime.mjs';
import { createEngine, isBinaryBuffer } from './engine.mjs';
import { classifyShellCommand, isStreamingCommand } from '../policy/shell-policy.mjs';
import { findRtkBin, tryRtkRewrite } from '../integrations/rtk.mjs';
import { formatRecallLabel, hashLine, loadRecentFingerprints, makeRecentNamespace, recordStatDetached, saveRawOutput, saveRecentFingerprints } from '../storage/index.mjs';

const BIN_SCRIPT = fileURLToPath(new URL('../../bin/outfold.mjs', import.meta.url));

export { formatWrappedInvocation };

export function buildWrappedCommand(cmd, { host = 'cli', env = process.env, config = null, outerShell = '' } = {}) {
  const cfg = config || loadConfig({ host, env });
  if (cfg.mode === 'off') return { rewritten: null, mode: 'off', method: 'off' };

  const cls = classifyShellCommand(cmd);
  if (!cls.wrap) return { rewritten: null, mode: 'passthrough', method: cls.reason };
  const windowsShell = cfg.windowsShell || 'auto';
  if (!canWrapShell(cmd, { outerShell, windowsShell, env })) {
    return { rewritten: null, mode: 'passthrough', method: 'unsupported-shell' };
  }

  // Decline unrepresentable paths before asking RTK or writing a job.
  let jobsDir;
  try { jobsDir = scratchDir(env); } catch {
    return { rewritten: null, mode: 'passthrough', method: 'unavailable-job-directory' };
  }
  const jobFile = path.join(jobsDir, `j-${process.pid}-${crypto.randomUUID()}.json`);
  const rewritten = formatWrappedInvocation({
    nodeBin: process.execPath, binScript: BIN_SCRIPT, jobFile, outerShell,
    nodeOnPath: IS_WIN && Boolean(findExecutable(['node'], [], env))
  });
  if (!rewritten) return { rewritten: null, mode: 'passthrough', method: 'unsupported-path' };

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

  const job = { cmd: effectiveCmd, originalCmd: cmd, host, windowsShell };
  if (outerShell) {
    if (!IS_WIN) job.posixShell = outerShell;
    else if (windowsShell === 'auto') job.windowsShell = outerShell;
  }
  fs.writeFileSync(jobFile, JSON.stringify(job), { mode: 0o600, flag: 'wx' });

  return {
    rewritten,
    mode: usedRtk ? 'rtk+outfold' : 'outfold',
    method: usedRtk ? 'rtk+outfold' : `outfold:${cfg.mode}`,
    rtkCmd: usedRtk ? effectiveCmd : ''
  };
}

function writeOutput(data) {
  return new Promise((resolve, reject) => {
    const { stdout } = process;
    const onError = (err) => err.code === 'EPIPE' ? resolve() : reject(err);
    stdout.once('error', onError);
    try {
      stdout.write(data, (err) => {
        // Failed writes also emit 'error' after the callback. Keep the listener for it.
        if (err) return onError(err);
        stdout.off('error', onError);
        resolve();
      });
    } catch (err) {
      stdout.off('error', onError);
      onError(err);
    }
  });
}

function needsLiveStdio(command) {
  if (Array.isArray(command)) return isStreamingCommand(command);
  const cls = classifyShellCommand(command);
  return !cls.wrap && cls.reason !== 'trivial-builtin' && cls.reason !== 'empty';
}

export async function execFilteredCommand(command, {
  host = 'cli', originalCmd = '', windowsShell, posixShell, env = process.env
} = {}) {
  const cfg = loadConfig({ host, env });
  const spec = commandSpec(command, { host, env, windowsShell, posixShell, config: cfg });
  const options = { windowsHide: true, windowsVerbatimArguments: Boolean(spec.verbatim), env };
  // Stream followers and interactive commands must not wait in a capture buffer.
  const live = needsLiveStdio(command);
  let capture, status;
  try {
    capture = live
      ? { child: spawn(spec.bin, spec.args, { ...options, stdio: 'inherit' }) }
      : spawnCaptured(spec.bin, spec.args, options, IS_WIN && host === 'codex');
    const { code, signal } = await waitForCapture(capture);
    const signo = !IS_WIN && os.constants.signals[signal];
    status = code ?? (signo ? 128 + signo : 1);
  } catch (err) {
    process.stderr.write(`outfold runner error: ${err.message}\n`);
    return 1;
  }
  if (live) return status;
  let rawBuf;
  try {
    rawBuf = capture.readOutput();
  } catch (err) {
    process.stderr.write(`outfold capture error: ${err.message}\n`);
    return 1;
  } finally {
    // A busy file may be removable now. Never retry the read or the child.
    capture.cleanup();
  }
  if (cfg.mode === 'off' || isBinaryBuffer(rawBuf)) {
    await writeOutput(rawBuf);
    return status;
  }

  // For rule selection and metrics only; never feed this string to a shell.
  const cmd = originalCmd || (Array.isArray(command) ? command.join(' ') : command);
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
  const res = engine.process(rawText, { cmd, tool: 'shell', recentNs });
  await writeOutput(res.text);

  recordStatDetached(
    {
      host,
      mode: cfg.mode,
      tool: 'shell',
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
  return status;
}

export async function execJobFile(jobFile, env = process.env) {
  let job;
  try {
    if (jobFile?.endsWith('.json')) {
      const claimed = `${jobFile}.${process.pid}.${crypto.randomUUID()}.running`;
      job = claimJson(jobFile, claimed, value => typeof value?.cmd === 'string' && value.cmd.trim());
    }
  } catch (err) {
    if (err.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err;
  }
  if (!job) {
    process.stderr.write('outfold: missing job file or invalid job\n');
    return 1;
  }
  return execFilteredCommand(String(job.cmd || ''), {
    host: job.host || 'cli',
    originalCmd: job.originalCmd || job.cmd || '',
    windowsShell: job.windowsShell,
    posixShell: job.posixShell,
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
    await writeOutput(rawBuf);
    return 0;
  }
  const rawText = rawBuf.toString('utf8');
  const engine = createEngine(cfg, {
    homeDir: HOME,
    saveRaw: (text, rc) => saveRawOutput(text, rc, env),
    formatRecallLabel
  });
  const res = engine.process(rawText, { cmd });
  await writeOutput(res.text);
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
