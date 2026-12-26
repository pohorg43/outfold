/**
 * Shared command execution & wrapping runner for CLI hooks (`agy`, `claude`, `outfold run`, `outfold filter`).
 * Preserves exact process exit codes, passes binary buffers untouched, and records stats in a
 * detached worker for tokenization when eligible.
 */

import { spawn } from 'node:child_process';
import { claimJson, scratchDir } from '../storage/scratch.mjs';
import { spawnCaptured, waitForCapture } from './spawn-captured.mjs';
import { commandSpec, explainWrapShellFailure, formatWrappedInvocation } from './shells.mjs';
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
import { findRtkBin, guardFalseGreenRtkOutput, tryRtkRewrite } from '../integrations/rtk.mjs';
import { formatRecallLabel, hashLine, loadBaseline, loadRecentFingerprints, makeBaselineKey, makeRecentNamespace, recordDebugEvent, recordStat, recordStatDetached, saveRawOutput, saveRecentFingerprints, updateBaseline } from '../storage/index.mjs';

const BIN_SCRIPT = fileURLToPath(new URL('../../bin/outfold.mjs', import.meta.url));
// On Windows, AI host tools (`run_command`, `Bash`) execute commands inside a Job Object
// (`KILL_ON_JOB_CLOSE`), which terminates detached tokenizer workers when `_exec-job` exits.
// Tokenize inline for normal outputs <= 256 KB on Windows unless explicitly overridden.
const WIN_INLINE_TOKENIZER_CHARS = 262_144;

export { formatWrappedInvocation };

export function buildWrappedCommand(cmd, { host = 'cli', env = process.env, config = null, outerShell = '' } = {}) {
  const cfg = config || loadConfig({ host, env });
  const logWrap = (action, reason, extra = {}) =>
    recordDebugEvent({ host, phase: 'pre-tool', tool: 'shell', mode: cfg.mode, cmd, action, reason, ...extra }, cfg, env);
  if (cfg.mode === 'off') {
    logWrap('passthrough', 'mode-off');
    return { rewritten: null, mode: 'off', method: 'off' };
  }

  const cls = classifyShellCommand(cmd);
  if (!cls.wrap) {
    logWrap('passthrough', cls.reason);
    return { rewritten: null, mode: 'passthrough', method: cls.reason };
  }
  const windowsShell = cfg.windowsShell || 'auto';
  const wrapFailure = explainWrapShellFailure(cmd, { outerShell, windowsShell, env });
  if (wrapFailure) {
    logWrap('passthrough', 'unsupported-shell', { detail: wrapFailure });
    return { rewritten: null, mode: 'passthrough', method: 'unsupported-shell' };
  }

  // Decline unrepresentable paths before asking RTK or writing a job.
  let jobsDir;
  try { jobsDir = scratchDir(env); } catch {
    logWrap('passthrough', 'unavailable-job-directory');
    return { rewritten: null, mode: 'passthrough', method: 'unavailable-job-directory' };
  }
  const jobFile = path.join(jobsDir, `j-${process.pid}-${crypto.randomUUID()}.json`);
  const rewritten = formatWrappedInvocation({
    nodeBin: process.execPath, binScript: BIN_SCRIPT, jobFile, outerShell,
    nodeOnPath: IS_WIN && Boolean(findExecutable(['node'], [], env))
  });
  if (!rewritten) {
    logWrap('passthrough', 'unsupported-path');
    return { rewritten: null, mode: 'passthrough', method: 'unsupported-path' };
  }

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

  const job = { cmd: effectiveCmd, originalCmd: cmd, host, windowsShell, ...(usedRtk ? { usedRtk: true } : {}) };
  if (outerShell) {
    if (!IS_WIN) job.posixShell = outerShell;
    else if (windowsShell === 'auto') job.windowsShell = outerShell;
  }
  fs.writeFileSync(jobFile, JSON.stringify(job), { mode: 0o600, flag: 'wx' });

  logWrap(usedRtk ? 'rtk+outfold' : 'wrapped', usedRtk ? 'rtk-rewrite' : 'wrapped', { usedRtk });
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
  host = 'cli', originalCmd = '', windowsShell, posixShell, usedRtk = false, env = process.env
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
  const cmd = originalCmd || (Array.isArray(command) ? command.join(' ') : command);
  if (live) {
    recordDebugEvent({ host, phase: 'exec', tool: 'shell', mode: cfg.mode, cmd, action: 'passthrough', reason: 'live-stream', usedRtk: Boolean(usedRtk), exitCode: status }, cfg, env);
    return status;
  }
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
    recordDebugEvent({
      host, phase: 'exec', tool: 'shell', mode: cfg.mode, cmd,
      action: 'passthrough', reason: cfg.mode === 'off' ? 'mode-off' : 'binary',
      usedRtk: Boolean(usedRtk), rawChars: rawBuf.length, outChars: rawBuf.length, savedChars: 0, exitCode: status
    }, cfg, env);
    await writeOutput(rawBuf);
    return status;
  }

  // For rule selection and metrics only; never feed this string to a shell.
  const rawText = rawBuf.toString('utf8');
  const recentNs = makeRecentNamespace({
    host,
    sessionId: env.CODEX_THREAD_ID || env.CLAUDE_SESSION_ID || env.OUTFOLD_SESSION_ID || '',
    cwd: process.cwd()
  });
  const baselineKey = makeBaselineKey({ cwd: process.cwd(), cmd, tool: 'shell' });
  const engine = createEngine(cfg, {
    homeDir: HOME,
    saveRaw: (text, rc, meta) => saveRawOutput(text, rc, env, { cmd: meta?.cmd || cmd }),
    formatRecallLabel,
    hashLine,
    loadRecentFingerprints: (ns) => loadRecentFingerprints(ns, env),
    saveRecentFingerprints: (ns, hashes) => saveRecentFingerprints(ns, hashes, env),
    loadBaseline: (key) => loadBaseline(key, env),
    updateBaseline: (key, hashes, opts) => updateBaseline(key, hashes, { ...opts, env })
  });
  const t0 = performance.now();
  const res = engine.process(rawText, { cmd, tool: 'shell', recentNs, baselineKey, exitCode: status });
  const durationMs = performance.now() - t0;
  const guarded = usedRtk ? guardFalseGreenRtkOutput(res.text, status) : { text: res.text, guarded: false };
  const finalText = guarded.text;
  const finalRules = guarded.guarded ? [...res.rules, 'rtk-exit-guard'] : res.rules;
  await writeOutput(finalText);

  recordDebugEvent({
    host, phase: 'exec', tool: 'shell', mode: cfg.mode, cmd,
    action: res.changed ? 'compressed' : 'unchanged',
    reason: res.reason, detail: res.detail, usedRtk: Boolean(usedRtk),
    rawChars: res.rawChars, outChars: finalText.length, savedChars: res.rawChars - finalText.length,
    rules: finalRules, durationMs, rawCache: res.rawCacheStatus, exitCode: status, rawText
  }, cfg, env);

  const statPayload = {
    host,
    mode: cfg.mode,
    tool: 'shell',
    rawChars: res.rawChars,
    outChars: finalText.length,
    savedChars: res.rawChars - finalText.length,
    rules: finalRules,
    usedRtk: Boolean(usedRtk),
    cmd,
    rawText,
    cleanedText: finalText
  };
  if (IS_WIN && env.OUTFOLD_SYNC_TOKENIZER !== '0' && Math.max(rawText.length, finalText.length) <= WIN_INLINE_TOKENIZER_CHARS) {
    recordStat(statPayload, env);
  } else {
    recordStatDetached(statPayload, env);
  }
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
    usedRtk: Boolean(job.usedRtk),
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
    saveRaw: (text, rc, meta) => saveRawOutput(text, rc, env, { cmd: meta?.cmd || cmd }),
    formatRecallLabel
  });
  const t0 = performance.now();
  const res = engine.process(rawText, { cmd });
  const durationMs = performance.now() - t0;
  await writeOutput(res.text);
  recordDebugEvent({
    host, phase: 'exec', tool: 'stdin', mode: cfg.mode, cmd,
    action: res.changed ? 'compressed' : 'unchanged',
    reason: res.reason, detail: res.detail, rawChars: res.rawChars, outChars: res.outChars, savedChars: res.savedChars,
    rules: res.rules, durationMs, rawCache: res.rawCacheStatus, rawText
  }, cfg, env);
  const stdinStat = {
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
  };
  if (IS_WIN && env.OUTFOLD_SYNC_TOKENIZER !== '0' && Math.max(rawText.length, res.text.length) <= WIN_INLINE_TOKENIZER_CHARS) {
    recordStat(stdinStat, env);
  } else {
    recordStatDetached(stdinStat, env);
  }
  return 0;
}
