/**
 * Fail-open, bounded recent-output fingerprint ring buffer for the
 * experimental opt-in `cross-output-dedup` rule.
 * No locks, no SQLite, zero external dependencies.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveRuntimePaths } from '../config/paths.mjs';

export const RECENT_TTL_MS = 5 * 60 * 1000;
const MAX_NS_ENTRIES = 16;
const MAX_TOTAL_ENTRIES = 64;
const MAX_LINES = 1200;
const MAX_FILE_BYTES = 131072;

export function makeRecentNamespace({ host = 'cli', sessionId = '', cwd = '' } = {}) {
  return crypto
    .createHash('sha256')
    .update(`${host}\0${sessionId}\0${cwd}`)
    .digest('hex')
    .slice(0, 16);
}

export function hashLine(line) {
  return crypto.createHash('sha256').update(String(line)).digest('hex').slice(0, 12);
}

function resolveRecentFile(env = process.env) {
  return path.join(resolveRuntimePaths(env).stateDir, 'recent-window.json');
}

function readStoreSafe(file) {
  try {
    if (!fs.existsSync(file)) return {};
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > MAX_FILE_BYTES * 2) return {};
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function loadRecentFingerprints(ns, env = process.env, now = Date.now()) {
  if (!ns) return [];
  try {
    const store = readStoreSafe(resolveRecentFile(env));
    const list = Array.isArray(store[ns]) ? store[ns] : [];
    return list.filter((e) => e && Number.isFinite(e.ts) && now - e.ts <= RECENT_TTL_MS && Array.isArray(e.hashes));
  } catch {
    return [];
  }
}

export function saveRecentFingerprints(ns, hashes, env = process.env, now = Date.now()) {
  if (!ns || !Array.isArray(hashes) || hashes.length < 6) return;
  try {
    const file = resolveRecentFile(env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const store = readStoreSafe(file);

    // Prune expired entries across all namespaces
    const flat = [];
    for (const [k, list] of Object.entries(store)) {
      if (!Array.isArray(list)) {
        delete store[k];
        continue;
      }
      const alive = list
        .filter((e) => e && Number.isFinite(e.ts) && now - e.ts <= RECENT_TTL_MS && Array.isArray(e.hashes))
        .slice(-MAX_NS_ENTRIES);
      if (alive.length) {
        store[k] = alive;
        for (const item of alive) flat.push({ k, ts: item.ts });
      } else {
        delete store[k];
      }
    }

    const clippedHashes = hashes.slice(0, MAX_LINES);
    if (!Array.isArray(store[ns])) store[ns] = [];
    store[ns].push({ ts: now, hashes: clippedHashes });
    if (store[ns].length > MAX_NS_ENTRIES) {
      store[ns] = store[ns].slice(-MAX_NS_ENTRIES);
    }

    // Enforce global entry cap
    let total = Object.values(store).reduce((acc, arr) => acc + arr.length, 0);
    while (total > MAX_TOTAL_ENTRIES) {
      let oldestNs = '';
      let oldestTs = Infinity;
      for (const [k, arr] of Object.entries(store)) {
        if (arr.length && arr[0].ts < oldestTs) {
          oldestTs = arr[0].ts;
          oldestNs = k;
        }
      }
      if (!oldestNs) break;
      store[oldestNs].shift();
      if (!store[oldestNs].length) delete store[oldestNs];
      total--;
    }

    const payload = JSON.stringify(store);
    if (Buffer.byteLength(payload, 'utf8') > MAX_FILE_BYTES) return;
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, payload, { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch {
      try { fs.unlinkSync(tmp); } catch {}
      fs.writeFileSync(file, payload, { mode: 0o600 });
    }
  } catch {
    // Strictly fail-open
  }
}
