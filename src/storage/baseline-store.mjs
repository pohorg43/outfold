/**
 * Privacy-preserving, fail-open, bounded baseline template store in `state/outfold.db` (`node:sqlite`).
 *
 * Stores ONLY 64-bit template hashes and numeric counters per `(projectHash, commandBucket)`.
 * Zero raw text, zero filenames, zero CLI arguments, zero secrets.
 */

import crypto from 'node:crypto';
import path from 'node:path';
import { splitTopLevelSegments, stripLeadingEnv } from '../policy/shell-policy.mjs';
import { runTx, withStateDb } from './db.mjs';
import { describeCommandBucket } from './stats-store.mjs';

export const BASELINE_MIN_OK_RUNS = 2;
export const BASELINE_MAX_BUCKETS = 32;
export const BASELINE_MAX_TEMPLATES = 320;
export const BASELINE_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 days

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
  for (const part of bucket.split(' + ')) {
    if (INHERENT_HIGH_ENTROPY_BUCKETS.has(part.trim())) return true;
  }
  return false;
}

export function loadBaseline(key, env = process.env, now = Date.now()) {
  const empty = { active: false, okRuns: 0, highEntropy: false, knownCounts: new Map() };
  if (!key || isInherentHighEntropyBucket(key)) {
    return { ...empty, highEntropy: true };
  }
  try {
    return withStateDb(env, (db) => {
      const entry = db.prepare('SELECT ok_runs, high_entropy, last_ts, templates_json FROM baselines WHERE key = ?').get(key);
      if (!entry) return empty;
      if (!Number.isFinite(entry.last_ts) || now - Number(entry.last_ts) > BASELINE_TTL_MS) return empty;
      const okRuns = Number(entry.ok_runs || 0);
      const highEntropy = Boolean(entry.high_entropy);
      const knownCounts = new Map();
      let parsed = {};
      try { parsed = JSON.parse(entry.templates_json || '{}'); } catch {}
      if (parsed && typeof parsed === 'object') {
        for (const [h, c] of Object.entries(parsed)) {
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
    }, { create: false, fallback: empty });
  } catch {
    return empty;
  }
}

export function updateBaseline(key, uniqueHashes, { exitCode = 0, env = process.env, now = Date.now() } = {}) {
  if (!key || exitCode !== 0 || isInherentHighEntropyBucket(key)) return false;
  if (!Array.isArray(uniqueHashes) || uniqueHashes.length < 1) return false;

  try {
    return withStateDb(env, (db) => runTx(db, () => {
      db.prepare('DELETE FROM baselines WHERE last_ts < ?').run(now - BASELINE_TTL_MS);

      const prev = db.prepare('SELECT ok_runs, high_entropy, templates_json FROM baselines WHERE key = ?').get(key);
      if (prev?.high_entropy) {
        db.prepare('UPDATE baselines SET last_ts = ? WHERE key = ?').run(now, key);
        return false;
      }

      let templates = {};
      if (prev?.templates_json) {
        try {
          const parsed = JSON.parse(prev.templates_json);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) templates = { ...parsed };
        } catch {}
      }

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

      const nextOkRuns = Number(prev?.ok_runs || 0) + 1;
      const totalSize = Object.keys(templates).length;
      const newRatio = uniqueHashes.length > 0 ? newCount / uniqueHashes.length : 0;

      let highEntropy = false;
      if (totalSize > BASELINE_MAX_TEMPLATES && nextOkRuns <= 4) {
        highEntropy = true;
      } else if (nextOkRuns >= 3 && prevSize >= 25 && newRatio > 0.55) {
        highEntropy = true;
      }

      let finalTemplates = {};
      if (!highEntropy) {
        if (totalSize > BASELINE_MAX_TEMPLATES) {
          for (const [h, c] of Object.entries(templates).sort((a, b) => b[1] - a[1]).slice(0, BASELINE_MAX_TEMPLATES)) {
            finalTemplates[h] = c;
          }
        } else {
          finalTemplates = templates;
        }
      }

      db.prepare(`
        INSERT INTO baselines (key, ok_runs, high_entropy, last_ts, templates_json)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
          ok_runs = excluded.ok_runs,
          high_entropy = excluded.high_entropy,
          last_ts = excluded.last_ts,
          templates_json = excluded.templates_json
      `).run(key, nextOkRuns, highEntropy ? 1 : 0, now, JSON.stringify(finalTemplates));

      const bucketCount = db.prepare('SELECT COUNT(*) AS n FROM baselines').get()?.n || 0;
      if (bucketCount > BASELINE_MAX_BUCKETS) {
        db.prepare(`
          DELETE FROM baselines WHERE key IN (
            SELECT key FROM baselines ORDER BY last_ts ASC LIMIT ?
          )
        `).run(bucketCount - BASELINE_MAX_BUCKETS);
      }
      return true;
    }));
  } catch {
    return false;
  }
}
