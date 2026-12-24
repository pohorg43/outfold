/**
 * Optional, local-only detailed decision logger (`debugLog.enabled`, off by default).
 *
 * Privacy guarantee:
 * - Never writes raw command outputs, raw CLI arguments, file paths, usernames, or secrets.
 * - Commands are reduced immediately to anonymized buckets (`describeCommandBucket`).
 * - Output structure is summarized strictly as numeric/boolean `shape` metrics so developers
 *   can diagnose missed compression vectors without ever seeing private content.
 */

import fs from 'node:fs';
import path from 'node:path';
import { resolveRuntimePaths } from '../config/paths.mjs';
import { describeCommandBucket } from './stats-store.mjs';

const DEFAULT_MAX_KB = 512;
const SHAPE_SAMPLE_CHARS = 262_144;
const SHAPE_MAX_LINES = 2000;
const ANSI_ESC_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/;

export function computeOutputShape(text) {
  if (typeof text !== 'string' || !text.length) return null;
  const sample = text.length > SHAPE_SAMPLE_CHARS ? text.slice(0, SHAPE_SAMPLE_CHARS) : text;
  const lines = sample.split(/\r?\n/);
  const totalLines = lines.length;
  let maxLine = 0;
  let sumLine = 0;
  let nonEmpty = 0;
  let dupCount = 0;
  const seen = new Set();
  const limit = Math.min(totalLines, SHAPE_MAX_LINES);

  for (let i = 0; i < limit; i++) {
    const ln = lines[i];
    const len = ln.length;
    if (len > maxLine) maxLine = len;
    sumLine += len;
    const trimmed = ln.trim();
    if (trimmed) {
      nonEmpty++;
      if (seen.has(trimmed)) dupCount++;
      else seen.add(trimmed);
    }
  }

  const trimmedSample = sample.trim();
  const looksJson =
    (trimmedSample.startsWith('{') && (trimmedSample.endsWith('}') || text.trimEnd().endsWith('}'))) ||
    (trimmedSample.startsWith('[') && (trimmedSample.endsWith(']') || text.trimEnd().endsWith(']')));

  return {
    lines: totalLines,
    sampled: text.length > SHAPE_SAMPLE_CHARS,
    avgLine: limit > 0 ? Math.round(sumLine / limit) : 0,
    maxLine,
    ansi: ANSI_ESC_RE.test(sample),
    json: looksJson,
    tabs: sample.includes('\t'),
    dupPct: nonEmpty > 0 ? Math.round((dupCount / nonEmpty) * 100) : 0
  };
}

function rotateIfNeeded(file, maxBytes) {
  try {
    const st = fs.statSync(file, { throwIfNoEntry: false });
    if (!st || st.size <= maxBytes) return;
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const kept = lines.slice(-Math.max(1, Math.floor(lines.length / 2))).join('\n') + '\n';
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, kept, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {
    // Fail open — logging must never break command execution.
  }
}

export function recordDebugEvent(event, cfg, env = process.env) {
  if (!cfg?.debugLog?.enabled) return false;
  try {
    const { stateDir, debugLogFile } = resolveRuntimePaths(env);
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const entry = {
      ts: Date.now(),
      host: String(event?.host || 'cli'),
      phase: String(event?.phase || 'exec'),
      tool: String(event?.tool || 'shell'),
      mode: String(event?.mode || cfg.mode || 'smart'),
      bucket: describeCommandBucket(event?.cmd || '', event?.tool || 'shell'),
      action: String(event?.action || 'unknown'),
      reason: String(event?.reason || ''),
      ...(event?.usedRtk ? { usedRtk: true } : {}),
      ...(Number.isFinite(event?.rawChars) ? { rawChars: Number(event.rawChars) } : {}),
      ...(Number.isFinite(event?.outChars) ? { outChars: Number(event.outChars) } : {}),
      ...(Number.isFinite(event?.savedChars) ? { savedChars: Math.max(0, Number(event.savedChars)) } : {}),
      ...(Array.isArray(event?.rules) && event.rules.length ? { rules: event.rules.slice(0, 16) } : {}),
      ...(Number.isFinite(event?.durationMs) ? { durationMs: Math.max(0, Math.round(event.durationMs)) } : {}),
      ...(event?.rawCache && event.rawCache !== 'none' ? { rawCache: String(event.rawCache) } : {}),
      ...(Number.isInteger(event?.exitCode) ? { exitCode: event.exitCode } : {})
    };
    const shape = typeof event?.rawText === 'string' && event.rawText.length > 0
      ? computeOutputShape(event.rawText)
      : null;
    if (shape) entry.shape = shape;

    fs.appendFileSync(debugLogFile, JSON.stringify(entry) + '\n', { encoding: 'utf8', mode: 0o600 });
    const maxBytes = Math.max(64, Number(cfg.debugLog?.maxKb || DEFAULT_MAX_KB)) * 1024;
    rotateIfNeeded(debugLogFile, maxBytes);
    return true;
  } catch {
    return false;
  }
}

export function readDebugEvents(limit = 100, env = process.env) {
  const { debugLogFile } = resolveRuntimePaths(env);
  if (!fs.existsSync(debugLogFile)) return [];
  try {
    const lines = fs.readFileSync(debugLogFile, 'utf8').split('\n').filter(Boolean);
    const rows = [];
    for (const ln of lines.slice(-Math.max(limit * 2, 200))) {
      try {
        rows.push(JSON.parse(ln));
      } catch {}
    }
    return rows.slice(-limit);
  } catch {
    return [];
  }
}

export function getDebugLogStats(env = process.env) {
  const { debugLogFile } = resolveRuntimePaths(env);
  try {
    const st = fs.statSync(debugLogFile, { throwIfNoEntry: false });
    if (!st || !st.isFile()) return { exists: false, file: debugLogFile, entries: 0, bytes: 0 };
    const text = fs.readFileSync(debugLogFile, 'utf8');
    const entries = text ? text.split('\n').filter(Boolean).length : 0;
    return { exists: true, file: debugLogFile, entries, bytes: st.size };
  } catch {
    return { exists: false, file: debugLogFile, entries: 0, bytes: 0 };
  }
}

export function clearDebugLog(env = process.env) {
  const { debugLogFile } = resolveRuntimePaths(env);
  try {
    const st = fs.statSync(debugLogFile, { throwIfNoEntry: false });
    if (!st) return { removed: false, freedBytes: 0, file: debugLogFile };
    fs.unlinkSync(debugLogFile);
    return { removed: true, freedBytes: st.size, file: debugLogFile };
  } catch {
    return { removed: false, freedBytes: 0, file: debugLogFile };
  }
}
