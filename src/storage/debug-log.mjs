/**
 * Optional, local-only detailed decision logger (`debugLog.enabled`, off by default)
 * backed by `state/outfold.db` (`node:sqlite`).
 *
 * Privacy guarantee:
 * - Never writes raw command outputs, raw CLI arguments, file paths, usernames, or secrets.
 * - Commands are reduced immediately to anonymized buckets (`describeCommandBucket`).
 * - Output structure is summarized strictly as numeric/boolean `shape` metrics.
 */

import fs from 'node:fs';
import { resolveRuntimePaths } from '../config/paths.mjs';
import { runTx, withStateDb } from './db.mjs';
import { describeCommandBucket } from './stats-store.mjs';

const OUTFOLD_VERSION = (() => {
  try {
    return String(JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version || '');
  } catch {
    return '';
  }
})();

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

export function recordDebugEvent(event, cfg, env = process.env) {
  if (!cfg?.debugLog?.enabled) return false;
  try {
    const ts = Date.now();
    const entry = {
      ts,
      ...(OUTFOLD_VERSION ? { v: OUTFOLD_VERSION } : {}),
      host: String(event?.host || 'cli'),
      phase: String(event?.phase || 'exec'),
      tool: String(event?.tool || 'shell'),
      mode: String(event?.mode || cfg.mode || 'smart'),
      bucket: describeCommandBucket(event?.cmd || '', event?.tool || 'shell'),
      action: String(event?.action || 'unknown'),
      reason: String(event?.reason || ''),
      ...(event?.detail ? { detail: String(event.detail).slice(0, 48) } : {}),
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

    const maxEntries = Math.max(256, Math.round(Math.max(64, Number(cfg.debugLog?.maxKb || DEFAULT_MAX_KB)) * 4));
    withStateDb(env, (db) => runTx(db, () => {
      db.prepare('INSERT INTO debug_events (ts, payload_json) VALUES (?, ?)').run(ts, JSON.stringify(entry));
      const count = db.prepare('SELECT COUNT(*) AS n FROM debug_events').get()?.n || 0;
      if (count > maxEntries + 128) {
        db.prepare(`
          DELETE FROM debug_events WHERE id IN (
            SELECT id FROM debug_events ORDER BY id ASC LIMIT ?
          )
        `).run(count - maxEntries);
      }
    }));
    return true;
  } catch {
    return false;
  }
}

export function readDebugEvents(limit = 100, env = process.env) {
  try {
    const cap = Math.max(1, Math.min(2000, Number(limit) || 100));
    return withStateDb(env, (db) => {
      const rows = db.prepare('SELECT payload_json FROM debug_events ORDER BY id DESC LIMIT ?').all(cap);
      const out = [];
      for (const r of rows.reverse()) {
        try { out.push(JSON.parse(r.payload_json)); } catch {}
      }
      return out;
    }, { create: false, fallback: [] });
  } catch {
    return [];
  }
}

export function getDebugLogStats(env = process.env) {
  const { stateDbFile } = resolveRuntimePaths(env);
  try {
    return withStateDb(env, (db) => {
      const row = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(payload_json)), 0) AS bytes FROM debug_events').get();
      const entries = Number(row?.n || 0);
      const bytes = Number(row?.bytes || 0);
      return { exists: entries > 0, file: stateDbFile, entries, bytes };
    }, { create: false, fallback: { exists: false, file: stateDbFile, entries: 0, bytes: 0 } });
  } catch {
    return { exists: false, file: stateDbFile, entries: 0, bytes: 0 };
  }
}

export function clearDebugLog(env = process.env) {
  const { stateDbFile } = resolveRuntimePaths(env);
  try {
    return withStateDb(env, (db) => runTx(db, () => {
      const row = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(payload_json)), 0) AS bytes FROM debug_events').get();
      const entries = Number(row?.n || 0);
      const freedBytes = Number(row?.bytes || 0);
      if (entries > 0) db.prepare('DELETE FROM debug_events').run();
      return { removed: entries > 0, freedBytes, file: stateDbFile };
    }), { create: false, fallback: { removed: false, freedBytes: 0, file: stateDbFile } });
  } catch {
    return { removed: false, freedBytes: 0, file: stateDbFile };
  }
}
