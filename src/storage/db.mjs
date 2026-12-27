/**
 * Unified local SQLite state database (`state/outfold.db`) powered by Node >= 24 built-in `node:sqlite`.
 *
 * Replaces multi-file JSON/JSONL journals and custom directory locks with ACID WAL transactions for:
 *   - lifetime stats totals, rule counts & bounded recent rows
 *   - privacy-preserving baseline template hashes
 *   - cross-output dedup recent-window fingerprints
 *   - optional anonymized decision log events
 *
 * Performs a one-time, fail-open migration from legacy v1.0-v1.8 JSON/JSONL state files.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { resolveRuntimePaths } from '../config/paths.mjs';

const DB_TIMEOUT_MS = 10000;
const BUSY_RETRIES = 12;
const BUSY_WAIT = new Int32Array(new SharedArrayBuffer(4));
const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS stats_totals (
  scope TEXT PRIMARY KEY,
  cmds INTEGER NOT NULL DEFAULT 0,
  compressed_cmds INTEGER NOT NULL DEFAULT 0,
  rtk_cmds INTEGER NOT NULL DEFAULT 0,
  raw_chars INTEGER NOT NULL DEFAULT 0,
  out_chars INTEGER NOT NULL DEFAULT 0,
  saved_chars INTEGER NOT NULL DEFAULT 0,
  tokenized_rows INTEGER NOT NULL DEFAULT 0,
  raw_tokens INTEGER NOT NULL DEFAULT 0,
  out_tokens INTEGER NOT NULL DEFAULT 0,
  saved_tokens INTEGER NOT NULL DEFAULT 0,
  first_ts INTEGER,
  last_ts INTEGER
);

CREATE TABLE IF NOT EXISTS stats_rules (
  rule TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS stats_rows (
  id TEXT PRIMARY KEY,
  ts INTEGER NOT NULL,
  host TEXT NOT NULL,
  mode TEXT NOT NULL,
  tool TEXT NOT NULL,
  raw_chars INTEGER NOT NULL,
  out_chars INTEGER NOT NULL,
  saved_chars INTEGER NOT NULL,
  token_status TEXT,
  tokenizer TEXT,
  raw_tokens INTEGER,
  out_tokens INTEGER,
  saved_tokens INTEGER,
  rules_json TEXT NOT NULL DEFAULT '[]',
  used_rtk INTEGER NOT NULL DEFAULT 0,
  cmd TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_stats_rows_ts ON stats_rows(ts);

CREATE TABLE IF NOT EXISTS baselines (
  key TEXT PRIMARY KEY,
  ok_runs INTEGER NOT NULL DEFAULT 0,
  high_entropy INTEGER NOT NULL DEFAULT 0,
  last_ts INTEGER NOT NULL DEFAULT 0,
  templates_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS recent_window (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ns TEXT NOT NULL,
  ts INTEGER NOT NULL,
  hashes_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_recent_window_ns_ts ON recent_window(ns, ts);

CREATE TABLE IF NOT EXISTS debug_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_debug_events_ts ON debug_events(ts);
`;

function isBusyError(err) {
  const base = Number.isInteger(err?.errcode) ? (err.errcode & 0xff) : -1;
  if (base === 5 || base === 6) return true;
  const msg = String(err?.message || '').toLowerCase();
  return msg.includes('database is locked') || msg.includes('database is busy') || msg.includes('schema is locked');
}

function sleepBusyJitter(attempt) {
  const ms = Math.min(35, 3 + attempt * 3 + (process.pid % 7));
  try { Atomics.wait(BUSY_WAIT, 0, 0, ms); } catch {}
}

function runBusyRetry(fn) {
  for (let attempt = 0; ; attempt++) {
    try {
      return fn();
    } catch (err) {
      if (attempt < BUSY_RETRIES && isBusyError(err)) {
        sleepBusyJitter(attempt);
        continue;
      }
      throw err;
    }
  }
}

export function runTx(db, fn) {
  for (let attempt = 0; ; attempt++) {
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (err) {
      if (attempt < BUSY_RETRIES && isBusyError(err)) {
        sleepBusyJitter(attempt);
        continue;
      }
      throw err;
    }
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      if (attempt < BUSY_RETRIES && isBusyError(err)) {
        sleepBusyJitter(attempt);
        continue;
      }
      throw err;
    }
  }
}

function readJsonQuiet(file) {
  try {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function migrateLegacyFiles(db, paths) {
  const done = runBusyRetry(() => db.prepare("SELECT value FROM meta WHERE key = 'migrated_legacy'").get());
  if (done?.value === '1') return;

  runTx(db, () => {
    const again = db.prepare("SELECT value FROM meta WHERE key = 'migrated_legacy'").get();
    if (again?.value === '1') return;

    const upsertTotal = db.prepare(`
      INSERT OR IGNORE INTO stats_totals (
        scope, cmds, compressed_cmds, rtk_cmds, raw_chars, out_chars, saved_chars,
        tokenized_rows, raw_tokens, out_tokens, saved_tokens, first_ts, last_ts
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const upsertRule = db.prepare('INSERT OR IGNORE INTO stats_rules (rule, count) VALUES (?, ?)');
    const insertRow = db.prepare(`
      INSERT OR IGNORE INTO stats_rows (
        id, ts, host, mode, tool, raw_chars, out_chars, saved_chars,
        token_status, tokenizer, raw_tokens, out_tokens, saved_tokens, rules_json, used_rtk, cmd
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const totals = readJsonQuiet(paths.totalsFile);
    if (totals && Number.isSafeInteger(totals.cmds) && totals.cmds > 0) {
      upsertTotal.run(
        'global',
        totals.cmds,
        Number(totals.compressedCmds || 0),
        Number(totals.rtkCmds || 0),
        Number(totals.rawChars || 0),
        Number(totals.outChars || 0),
        Number(totals.savedChars || 0),
        Number(totals.tokenizedRows || 0),
        Number(totals.rawTokens || 0),
        Number(totals.outTokens || 0),
        Number(totals.savedTokens || 0),
        Number.isFinite(totals.firstTs) ? Number(totals.firstTs) : null,
        Number.isFinite(totals.lastTs) ? Number(totals.lastTs) : null
      );
      for (const [rule, cnt] of Object.entries(totals.rules || {})) {
        if (rule && Number(cnt) > 0) upsertRule.run(rule, Number(cnt));
      }
      for (const [host, hb] of Object.entries(totals.byHost || {})) {
        if (!host || !hb) continue;
        upsertTotal.run(
          `host:${host}`,
          Number(hb.cmds || 0),
          Number(hb.compressed || 0),
          Number(hb.rtkCmds || 0),
          Number(hb.raw || 0),
          Number(hb.out || 0),
          Number(hb.saved || 0),
          Number(hb.tokenized || 0),
          Number(hb.rawTokens || 0),
          Number(hb.outTokens || 0),
          Number(hb.savedTokens || 0),
          null,
          null
        );
      }
      for (const [tool, tb] of Object.entries(totals.byTool || {})) {
        if (!tool || !tb) continue;
        upsertTotal.run(
          `tool:${tool}`,
          Number(tb.cmds || 0),
          Number(tb.compressed || 0),
          0,
          Number(tb.raw || 0),
          Number(tb.out || 0),
          Number(tb.saved || 0),
          0, 0, 0, 0, null, null
        );
      }
    }

    if (fs.existsSync(paths.statsFile)) {
      try {
        const lines = fs.readFileSync(paths.statsFile, 'utf8').split('\n').filter(Boolean).slice(-2000);
        for (let i = 0; i < lines.length; i++) {
          let r;
          try { r = JSON.parse(lines[i]); } catch { continue; }
          if (!Number.isFinite(r?.rawChars) || r.rawChars <= 0) continue;
          const id = `legacy-${Number(r.ts || 0)}-${i}-${crypto.randomUUID().slice(0, 8)}`;
          insertRow.run(
            id,
            Number(r.ts || 0),
            String(r.host || 'cli'),
            String(r.mode || 'smart'),
            String(r.tool || 'shell'),
            Number(r.rawChars || 0),
            Number(r.outChars || 0),
            Math.max(0, Number(r.savedChars || 0)),
            r.tokenStatus ?? null,
            r.tokenizer ?? null,
            r.rawTokens ?? null,
            r.outTokens ?? null,
            r.savedTokens ?? null,
            JSON.stringify(Array.isArray(r.rules) ? r.rules : []),
            r.usedRtk ? 1 : 0,
            String(r.cmd || '').slice(0, 90)
          );
        }
      } catch {}
    }

    const legacyBaselines = readJsonQuiet(path.join(paths.stateDir, 'baselines.json'));
    if (legacyBaselines?.buckets && typeof legacyBaselines.buckets === 'object') {
      const insBl = db.prepare(`
        INSERT OR IGNORE INTO baselines (key, ok_runs, high_entropy, last_ts, templates_json)
        VALUES (?, ?, ?, ?, ?)
      `);
      for (const [k, v] of Object.entries(legacyBaselines.buckets)) {
        if (!k || !v || typeof v !== 'object') continue;
        insBl.run(
          k,
          Number(v.okRuns || 0),
          v.highEntropy ? 1 : 0,
          Number(v.lastTs || 0),
          JSON.stringify(v.templates && typeof v.templates === 'object' ? v.templates : {})
        );
      }
    }

    if (fs.existsSync(paths.debugLogFile)) {
      try {
        const lines = fs.readFileSync(paths.debugLogFile, 'utf8').split('\n').filter(Boolean).slice(-2000);
        const insDbg = db.prepare('INSERT INTO debug_events (ts, payload_json) VALUES (?, ?)');
        for (const ln of lines) {
          let e;
          try { e = JSON.parse(ln); } catch { continue; }
          if (e && typeof e === 'object') insDbg.run(Number(e.ts || 0), JSON.stringify(e));
        }
      } catch {}
    }

    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '1')").run();
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('migrated_legacy', '1')").run();
  });
}

function hasLegacyFiles(paths) {
  return (
    fs.existsSync(paths.totalsFile) ||
    fs.existsSync(paths.statsFile) ||
    fs.existsSync(paths.debugLogFile) ||
    fs.existsSync(path.join(paths.stateDir, 'baselines.json'))
  );
}

function isSymlinkPath(file) {
  try {
    return fs.lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Safely deletes the SQLite state database and its WAL/SHM/journal sidecars,
 * refusing to touch symlinks or unrelated files.
 */
export function purgeStateDb(env = process.env) {
  const paths = resolveRuntimePaths(env);
  const targets = [
    paths.stateDbFile,
    `${paths.stateDbFile}-wal`,
    `${paths.stateDbFile}-shm`,
    `${paths.stateDbFile}-journal`
  ];
  let removed = 0;
  let skippedSymlinks = 0;
  for (const file of targets) {
    if (isSymlinkPath(file)) {
      skippedSymlinks++;
      continue;
    }
    try {
      if (fs.existsSync(file) && fs.lstatSync(file).isFile()) {
        fs.unlinkSync(file);
        removed++;
      }
    } catch {}
  }
  return { removed, skippedSymlinks, dbFile: paths.stateDbFile };
}

/**
 * Opens the local SQLite state database, runs `fn(db, paths)`, and always closes the handle
 * so Windows file locks and temporary test directories release cleanly.
 * When `create` is false and neither the DB nor legacy files exist, returns `fallback` without creating disk files.
 */
export function withStateDb(env, fn, { create = true, fallback = null } = {}) {
  const paths = resolveRuntimePaths(env);
  if (isSymlinkPath(paths.stateDbFile)) {
    return fallback;
  }
  if (!create && !fs.existsSync(paths.stateDbFile) && !hasLegacyFiles(paths)) {
    return fallback;
  }
  fs.mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  if (isSymlinkPath(paths.stateDir)) return fallback;
  const existed = fs.existsSync(paths.stateDbFile);
  const db = new DatabaseSync(paths.stateDbFile, { timeout: DB_TIMEOUT_MS });
  try {
    runBusyRetry(() => db.exec('PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY;'));
    const ready = existed && runBusyRetry(() => {
      try {
        const rows = db.prepare("SELECT key, value FROM meta WHERE key IN ('schema_version', 'migrated_legacy')").all();
        let hasSchema = false;
        let hasMigrated = false;
        for (const r of rows) {
          if (r.key === 'schema_version' && r.value === '1') hasSchema = true;
          if (r.key === 'migrated_legacy' && r.value === '1') hasMigrated = true;
        }
        return hasSchema && hasMigrated;
      } catch (err) {
        if (isBusyError(err)) throw err;
        return false;
      }
    });
    if (!ready) {
      runBusyRetry(() => db.exec('PRAGMA journal_mode = WAL;'));
      runBusyRetry(() => db.exec(SCHEMA_SQL));
      if (!existed) {
        try { fs.chmodSync(paths.stateDbFile, 0o600); } catch {}
      }
      migrateLegacyFiles(db, paths);
    }
    return fn(db, paths);
  } finally {
    try { db.close(); } catch {}
  }
}
