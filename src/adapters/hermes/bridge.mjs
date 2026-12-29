#!/usr/bin/env node
/**
 * Persistent NDJSON stdio bridge (and single-shot CLI) for Hermes Agent (`hermes`).
 *
 * Protocol (one JSON object per line on stdin -> one JSON object per line on stdout):
 *   1. { phase: "terminal-output", command, output, exitCode?, envType? }
 *      -> { text: string | null }
 *   2. { phase: "tool-result", toolName, args?, result }
 *      -> { text: string | null }
 *
 * Always fails open (`{ text: null }`). Keeps `cl100k_base` warm across the entire
 * Hermes session (~2-5 ms per call after lazy startup) and exits cleanly on stdin EOF.
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadConfig } from '../../config/loader.mjs';
import { resolveHome } from '../../config/paths.mjs';
import { createEngine } from '../../core/engine.mjs';
import { MAX_SYNC_TOKENIZER_CHARS } from '../../metrics/tokenizer.mjs';
import {
  formatRecallLabel,
  hashLine,
  loadBaseline,
  loadRecentFingerprints,
  makeBaselineKey,
  makeRecentNamespace,
  recordDebugEvent,
  recordStat,
  recordStatDetached,
  saveRawOutput,
  saveRecentFingerprints,
  updateBaseline
} from '../../storage/index.mjs';
import { filterText } from '../post-filter.mjs';

function cmdPreview(args) {
  if (!args || typeof args !== 'object') return '';
  const v = args.command ?? args.cmd ?? args.url ?? args.pattern ?? args.query ?? args.path ?? args.code ?? '';
  return String(v).replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').trim().slice(0, 320);
}

function handleTerminalOutput(req, env = process.env) {
  const rawText = typeof req.output === 'string' ? req.output : '';
  if (!rawText || rawText.length < 32) return null;

  const cfg = loadConfig({ host: 'hermes', env });
  if (cfg.mode === 'off') return null;

  const cmd = String(req.command || '').replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').trim().slice(0, 320);
  const exitCode = Number.isInteger(req.exitCode) ? req.exitCode : undefined;
  const cwd = typeof req.cwd === 'string' && req.cwd ? req.cwd : process.cwd();
  const recentNs = makeRecentNamespace('hermes', cwd);
  const baselineKey = makeBaselineKey('hermes', cwd, cmd);

  const engine = createEngine(cfg, {
    homeDir: resolveHome(env),
    saveRaw: (text, rc, meta) => saveRawOutput(text, rc, env, { cmd: meta?.cmd || cmd }),
    formatRecallLabel,
    hashLine,
    loadRecentFingerprints: (ns) => loadRecentFingerprints(ns, env),
    saveRecentFingerprints: (ns, hashes) => saveRecentFingerprints(ns, hashes, env),
    loadBaseline: (key) => loadBaseline(key, env),
    updateBaseline: (key, hashes, opts) => updateBaseline(key, hashes, { ...opts, env })
  });

  const t0 = performance.now();
  const res = engine.process(rawText, { cmd, tool: 'shell', recentNs, baselineKey, exitCode });
  const durationMs = performance.now() - t0;

  recordDebugEvent({
    host: 'hermes',
    phase: 'post-tool',
    tool: 'shell',
    mode: cfg.mode,
    cmd,
    action: res.changed ? 'compressed' : 'unchanged',
    reason: res.reason,
    detail: res.detail,
    rawChars: res.rawChars,
    outChars: res.outChars,
    savedChars: res.savedChars,
    rules: res.rules,
    durationMs,
    rawCache: res.rawCacheStatus,
    ...(exitCode !== undefined ? { exitCode } : {}),
    rawText
  }, cfg, env);

  const stat = {
    host: 'hermes',
    mode: cfg.mode,
    tool: 'shell',
    rawChars: res.rawChars,
    outChars: res.outChars,
    savedChars: res.savedChars,
    rules: res.rules,
    cmd,
    rawText,
    cleanedText: res.text
  };
  if (rawText !== res.text && Math.max(rawText.length, res.text.length) > MAX_SYNC_TOKENIZER_CHARS) {
    recordStatDetached(stat, env);
  } else {
    recordStat(stat, env);
  }

  return res.changed ? res.text : null;
}

function handleToolResult(req) {
  const toolName = String(req.toolName || '');
  if (!toolName || toolName === 'terminal') return null;
  const rawText = typeof req.result === 'string' ? req.result : '';
  if (!rawText || rawText.length < 32) return null;
  const args = req.args && typeof req.args === 'object' ? req.args : {};
  return filterText('hermes', toolName, args, rawText, cmdPreview(args));
}

export function processBridgeRequest(req, env = process.env) {
  if (!req || typeof req !== 'object') return null;
  if (req.phase === 'terminal-output') return handleTerminalOutput(req, env);
  if (req.phase === 'tool-result') return handleToolResult(req);
  return null;
}

async function main() {
  if (process.argv.includes('--stdio')) {
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let text = null;
      try {
        const req = JSON.parse(trimmed);
        text = processBridgeRequest(req);
      } catch {}
      process.stdout.write(JSON.stringify({ text }) + '\n');
    }
    return;
  }

  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  let text = null;
  try {
    const req = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    text = processBridgeRequest(req);
  } catch {}
  process.stdout.write(JSON.stringify({ text }) + '\n');
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

if (isMainModule()) {
  main().catch(() => {
    try { process.stdout.write('{"text":null}\n'); } catch {}
  });
}
