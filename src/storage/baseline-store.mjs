/**
 * Privacy-preserving, fail-open, bounded baseline template store (`state/baselines.json`).
 *
 * Stores ONLY 64-bit template hashes and numeric counters per `(projectHash, commandBucket)`.
 * Zero raw text, zero filenames, zero CLI arguments, zero secrets.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveRuntimePaths } from '../config/paths.mjs';
import { splitTopLevelSegments, stripLeadingEnv } from '../policy/shell-policy.mjs';
import { describeCommandBucket } from './stats-store.mjs';

export const BASELINE_MIN_OK_RUNS = 2;
export const BASELINE_MAX_BUCKETS = 32;
export const BASELINE_MAX_TEMPLATES = 320;
export const BASELINE_MAX_FILE_BYTES = 131_072;
export const BASELINE_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 days

// Commands whose output is inherently high-entropy across runs (every run touches different content).
const INHERENT_HIGH_ENTROPY_BUCKETS = new Set([
  'git diff', 'git log', 'git show', 'diff',
  'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack',
  'cat', 'head', 'tail', 'less', 'more', 'bat',
  'find', 'fd', 'get-childitem', 'dir', 'tree',
  'curl', 'wget', 'http', 'jq', 'sqlite3', 'psql', 'mysql'
]);

const SAFE_SUBTARGET_RE = /^[a-z0-9][a-z0-9:._-]{0,31}$/i;
const SCRIPT_RUNNERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const EXEC_RUNNERS = new Set(['npx', 'bunx', 'make', 'just', 'task', 'gradlew', 'mvnw', 'mvn', 'gradle']);

function refineBaselineBucket(cmd, tool = 'shell') {
  const base = describeCommandBucket(cmd, tool);
  if (!base || base === '(unknown)' || base === '(script)') return base;
  const raw = String(cmd || '').trim();
  if (!raw) return base;

  // Separate distinct sub-targets safely (e.g. `npm run build` vs `npm run test`,
  // `npx vitest` vs `npx tsc`, `python -m pytest` vs `python -m mypy`, `gradlew test` vs `gradlew assemble`)
  // without ever including file paths, URLs, or flag values.
  const segs = splitTopLevelSegments(raw);
  for (const seg of segs) {
    const clean = stripLeadingEnv(seg).replace(/^rtk(?:\.exe)?\s+(?:bypass\s+)?/i, '').trim();
    if (!clean) continue;
    const parts = clean.split(/\s+/);
    const bin = path.basename(parts[0] || '').replace(/^['"(]+|['")]+$/g, '').replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase();
    if (!bin) continue;

    if (SCRIPT_RUNNERS.has(bin) && parts[1]?.toLowerCase() === 'run' && parts[2] && !parts[2].startsWith('-')) {
      const target = parts[2].replace(/^['"]+|['"]+$/g, '').toLowerCase();
      if (SAFE_SUBTARGET_RE.test(target) && !target.includes('/') && !target.includes('\\')) {
        return `${bin} run ${target}`;
      }
    }
    if (EXEC_RUNNERS.has(bin)) {
      const target = parts.slice(1).find((p) => p && !p.startsWith('-'))?.replace(/^['"]+|['"]+$/g, '').toLowerCase() || '';
      if (target && SAFE_SUBTARGET_RE.test(target) && !target.includes('/') && !target.includes('\\')) {
        return `${bin} ${target}`;
      }
    }
    if ((bin === 'python' || bin === 'python3' || bin === 'py') && parts.includes('-m')) {
      const mIdx = parts.indexOf('-m');
      const mod = parts[mIdx + 1]?.replace(/^['"]+|['"]+$/g, '').toLowerCase() || '';
      if (mod && SAFE_SUBTARGET_RE.test(mod) && !mod.includes('/') && !mod.includes('\\')) {
        return `python -m ${mod}`;
      }
    }
  }
  return base;
}

export function makeBaselineKey({ cwd = '', cmd = '', tool = 'shell' } = {}) {
  const bucket = refineBaselineBucket(cmd, tool);
  if (!bucket || bucket === '(unknown)' || bucket === '(script)') return '';
  const projHash = crypto.createHash('sha256').update(String(cwd || '')).digest('hex').slice(0, 10);
  return `${projHash}:${bucket}`;
}

export function isInherentHighEntropyBucket(key) {
  if (!key) return true;
  const idx = key.indexOf(':');
  const bucket = idx >= 0 ? key.slice(idx + 1) : key;
  if (INHERENT_HIGH_ENTROPY_BUCKETS.has(bucket)) return true;
  // Check compound buckets like `push-location + git diff`
  for (const part of bucket.split(' + ')) {
    if (INHERENT_HIGH_ENTROPY_BUCKETS.has(part.trim())) return true;
  }
  return false;
}

function resolveBaselineFile(env = process.env) {
  return path.join(resolveRuntimePaths(env).stateDir, 'baselines.json');
}

function readStoreSafe(file) {
  try {
    if (!fs.existsSync(file)) return { schemaVersion: 1, buckets: {} };
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > BASELINE_MAX_FILE_BYTES * 2) return { schemaVersion: 1, buckets: {} };
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || typeof parsed.buckets !== 'object' || Array.isArray(parsed.buckets)) {
      return { schemaVersion: 1, buckets: {} };
    }
    return { schemaVersion: 1, buckets: parsed.buckets };
  } catch {
    return { schemaVersion: 1, buckets: {} };
  }
}

function renameWithRetry(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      if (attempt >= 2 || !['EBUSY', 'EPERM', 'EACCES'].includes(err.code)) throw err;
    }
  }
}

function writeStoreSafe(file, store) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const payload = JSON.stringify(store);
    if (Buffer.byteLength(payload, 'utf8') > BASELINE_MAX_FILE_BYTES) return false;
    const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmp, payload, { mode: 0o600, flag: 'wx' });
      renameWithRetry(tmp, file);
    } catch {
      try { fs.unlinkSync(tmp); } catch {}
      fs.writeFileSync(file, payload, { mode: 0o600 });
    }
    return true;
  } catch {
    return false;
  }
}

export function loadBaseline(key, env = process.env, now = Date.now()) {
  const empty = { active: false, okRuns: 0, highEntropy: false, knownCounts: new Map() };
  if (!key || isInherentHighEntropyBucket(key)) {
    return { ...empty, highEntropy: true };
  }
  try {
    const store = readStoreSafe(resolveBaselineFile(env));
    const entry = store.buckets[key];
    if (!entry || typeof entry !== 'object') return empty;
    if (!Number.isFinite(entry.lastTs) || now - entry.lastTs > BASELINE_TTL_MS) return empty;
    const okRuns = Number(entry.okRuns || 0);
    const highEntropy = Boolean(entry.highEntropy);
    const knownCounts = new Map();
    if (entry.templates && typeof entry.templates === 'object') {
      for (const [h, c] of Object.entries(entry.templates)) {
        if (/^[0-9a-f]{16}$/.test(h) && Number.isFinite(c) && c > 0) {
          knownCounts.set(h, Number(c));
        }
      }
    }
    return {
      active: !highEntropy && okRuns >= BASELINE_MIN_OK_RUNS && knownCounts.size >= 1,
      okRuns,
      highEntropy,
      knownCounts
    };
  } catch {
    return empty;
  }
}

/**
 * Updates the baseline template dictionary after a successful (`exitCode === 0`) run.
 * Automatically detects and disables high-entropy commands whose templates never stabilize.
 */
export function updateBaseline(key, uniqueHashes, { exitCode = 0, env = process.env, now = Date.now() } = {}) {
  if (!key || exitCode !== 0 || isInherentHighEntropyBucket(key)) return false;
  if (!Array.isArray(uniqueHashes) || uniqueHashes.length < 1) return false;

  try {
    const file = resolveBaselineFile(env);
    const store = readStoreSafe(file);

    // Prune expired buckets
    for (const [k, v] of Object.entries(store.buckets)) {
      if (!v || !Number.isFinite(v.lastTs) || now - v.lastTs > BASELINE_TTL_MS) {
        delete store.buckets[k];
      }
    }

    const prev = store.buckets[key] || { okRuns: 0, highEntropy: false, lastTs: now, templates: {} };
    if (prev.highEntropy) {
      prev.lastTs = now;
      store.buckets[key] = prev;
      writeStoreSafe(file, store);
      return false;
    }

    const templates = prev.templates && typeof prev.templates === 'object' ? { ...prev.templates } : {};
    const prevSize = Object.keys(templates).length;
    let newCount = 0;

    for (const h of uniqueHashes) {
      if (!/^[0-9a-f]{16}$/.test(h)) continue;
      if (templates[h]) templates[h] = Math.min(999, Number(templates[h]) + 1);
      else {
        templates[h] = 1;
        newCount++;
      }
    }

    const nextOkRuns = Number(prev.okRuns || 0) + 1;
    const totalSize = Object.keys(templates).length;
    const newRatio = uniqueHashes.length > 0 ? newCount / uniqueHashes.length : 0;

    // Auto-disable if templates do not stabilize after >=2 successful runs
    let highEntropy = false;
    if (totalSize > BASELINE_MAX_TEMPLATES && nextOkRuns <= 4) {
      highEntropy = true;
    } else if (nextOkRuns >= 3 && prevSize >= 25 && newRatio > 0.55) {
      highEntropy = true;
    }

    // Enforce per-bucket cap via frequency-weighted LRU pruning
    if (!highEntropy && totalSize > BASELINE_MAX_TEMPLATES) {
      const kept = Object.entries(templates)
        .sort((a, b) => b[1] - a[1])
        .slice(0, BASELINE_MAX_TEMPLATES);
      const pruned = {};
      for (const [h, c] of kept) pruned[h] = c;
      store.buckets[key] = { okRuns: nextOkRuns, highEntropy: false, lastTs: now, templates: pruned };
    } else {
      store.buckets[key] = {
        okRuns: nextOkRuns,
        highEntropy,
        lastTs: now,
        templates: highEntropy ? {} : templates
      };
    }

    // Enforce global bucket cap (LRU)
    const keys = Object.keys(store.buckets);
    if (keys.length > BASELINE_MAX_BUCKETS) {
      keys
        .sort((a, b) => (store.buckets[a]?.lastTs || 0) - (store.buckets[b]?.lastTs || 0))
        .slice(0, keys.length - BASELINE_MAX_BUCKETS)
        .forEach((k) => delete store.buckets[k]);
    }

    return writeStoreSafe(file, store);
  } catch {
    return false;
  }
}
