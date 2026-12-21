/**
 * Bounded, self-cleaning raw recall cache for `outfold`.
 * Stores exact original text only when a lossy rule trims output and caching is enabled.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveCustomPath, resolveRuntimePaths } from '../config/paths.mjs';

export function resolveRawCacheDir(rawCacheCfg = {}, env = process.env) {
  const { defaultRawCacheDir } = resolveRuntimePaths(env);
  return resolveCustomPath(rawCacheCfg?.dir, defaultRawCacheDir);
}

export function getRawCacheStats(rawCacheCfg = {}, env = process.env) {
  const dir = resolveRawCacheDir(rawCacheCfg, env);
  if (!fs.existsSync(dir)) return { dir, files: 0, bytes: 0 };
  let files = 0;
  let bytes = 0;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.txt')) continue;
      try {
        const st = fs.statSync(path.join(dir, name));
        if (st.isFile()) {
          files++;
          bytes += st.size;
        }
      } catch {}
    }
  } catch {}
  return { dir, files, bytes };
}

export function clearRawCache(rawCacheCfg = {}, env = process.env) {
  const dir = resolveRawCacheDir(rawCacheCfg, env);
  if (!fs.existsSync(dir)) return { dir, removed: 0, freedBytes: 0 };
  let removed = 0;
  let freedBytes = 0;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.txt')) continue;
      const fp = path.join(dir, name);
      try {
        const st = fs.statSync(fp);
        if (st.isFile()) {
          fs.unlinkSync(fp);
          removed++;
          freedBytes += st.size;
        }
      } catch {}
    }
  } catch {}
  return { dir, removed, freedBytes };
}

function pruneCacheDir(dir, { maxFiles = 30, maxMb = 50, ttlHours = 24 }) {
  const maxBytes = maxMb * 1024 * 1024;
  const ttlMs = ttlHours > 0 ? ttlHours * 3600 * 1000 : 0;
  const now = Date.now();
  const entries = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.txt')) continue;
    const fp = path.join(dir, name);
    try {
      const st = fs.statSync(fp);
      if (!st.isFile()) continue;
      if (ttlMs > 0 && now - st.mtimeMs > ttlMs) {
        fs.unlinkSync(fp);
        continue;
      }
      entries.push({ fp, mtime: st.mtimeMs, size: st.size });
    } catch {}
  }
  entries.sort((a, b) => b.mtime - a.mtime);
  let totalBytes = 0;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (i >= maxFiles || (totalBytes + e.size > maxBytes && i > 0)) {
      try { fs.unlinkSync(e.fp); } catch {}
    } else {
      totalBytes += e.size;
    }
  }
}

const SECRET_PATTERNS = [
  /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/,
  /Authorization:\s*Bearer\s+[A-Za-z0-9._~+/=-]{20,}/i
];

const SECRET_ASSIGN_RE =
  /(?:^|\n)\s*(?:export\s+)?[A-Z0-9_]*(?:SECRET|TOKEN|API_KEY|PASSWORD|PASSWD|PRIVATE_KEY)[A-Z0-9_]*\s*=\s*['"]?([^\s'"#]{12,})/g;

const PLACEHOLDER_RE = /(?:YOUR_|EXAMPLE|DUMMY|TEST_|<|\$\{|\*\*\*|xxxx)/i;

export function containsSensitiveSecrets(text) {
  if (!text || text.length < 16) return false;
  for (const re of SECRET_PATTERNS) {
    if (re.test(text)) return true;
  }
  SECRET_ASSIGN_RE.lastIndex = 0;
  let m;
  while ((m = SECRET_ASSIGN_RE.exec(text)) !== null) {
    const val = m[1] || '';
    if (!PLACEHOLDER_RE.test(val)) return true;
  }
  return false;
}

export function listRawCacheEntries(rawCacheCfg = {}, env = process.env) {
  const dir = resolveRawCacheDir(rawCacheCfg, env);
  if (!fs.existsSync(dir)) return [];
  const entries = [];
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.txt') || !/^r[0-9a-f]{12}\.txt$/i.test(name)) continue;
      const fp = path.join(dir, name);
      try {
        const st = fs.statSync(fp);
        if (st.isFile()) {
          entries.push({ id: name.slice(0, -4), path: fp, bytes: st.size, mtimeMs: st.mtimeMs });
        }
      } catch {}
    }
  } catch {}
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return entries;
}

export function resolveRawCacheEntry(idOrPath, rawCacheCfg = {}, env = process.env) {
  const raw = String(idOrPath || '').trim();
  if (!raw) return null;
  if (raw.endsWith('.txt') && (raw.includes('/') || raw.includes('\\'))) {
    const abs = path.resolve(raw);
    try {
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        return { id: path.basename(abs, '.txt'), path: abs };
      }
    } catch {}
    return null;
  }
  const normalized = raw.replace(/^r/i, '').replace(/\.txt$/i, '');
  if (!/^[0-9a-f]{6,12}$/i.test(normalized)) return null;
  const entries = listRawCacheEntries(rawCacheCfg, env);
  const exact = entries.find((e) => e.id.toLowerCase() === `r${normalized.toLowerCase()}`);
  if (exact) return { id: exact.id, path: exact.path };
  const matches = entries.filter((e) => e.id.slice(1).toLowerCase().startsWith(normalized.toLowerCase()));
  if (matches.length === 1) return { id: matches[0].id, path: matches[0].path };
  return null;
}

export function queryRawOutput(rawText, { range = '', queries = [], context = 2 } = {}) {
  const text = typeof rawText === 'string' ? rawText : '';
  const hasRange = Boolean(range && String(range).trim());
  const terms = Array.isArray(queries) ? queries.map((q) => String(q || '').toLowerCase()).filter(Boolean) : [];
  if (!hasRange && terms.length === 0) {
    const totalLines = text.length ? text.replace(/\r\n/g, '\n').split('\n').length : 0;
    return { text, totalLines, shownLines: totalLines, matches: 0 };
  }

  const allLines = text.replace(/\r\n/g, '\n').split('\n');
  const totalLines = allLines.length;
  let start = 1;
  let end = totalLines;

  if (hasRange) {
    const m = String(range).trim().match(/^(\d*):(\d*)$/);
    if (!m || (!m[1] && !m[2])) {
      throw new Error('Invalid range. Use 1-based START:END (e.g. 10:40, 10:, :40).');
    }
    start = m[1] ? Number(m[1]) : 1;
    end = m[2] ? Number(m[2]) : totalLines;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) {
      throw new Error('Invalid range. START must be >= 1 and <= END.');
    }
    start = Math.min(start, totalLines + 1);
    end = Math.min(end, totalLines);
  }

  if (terms.length === 0) {
    const sliced = start <= end ? allLines.slice(start - 1, end) : [];
    return { text: sliced.join('\n'), totalLines, shownLines: sliced.length, matches: 0 };
  }

  const ctx = Math.max(0, Math.min(20, Math.trunc(Number(context) || 0)));
  const hitIdxs = [];
  for (let i = start - 1; i < end; i++) {
    const lower = allLines[i].toLowerCase();
    if (terms.some((t) => lower.includes(t))) hitIdxs.push(i);
  }

  const out = [`[outfold get: ${hitIdxs.length} match${hitIdxs.length === 1 ? '' : 'es'} across ${totalLines} lines]`];
  if (hitIdxs.length === 0) {
    return { text: out.join('\n') + '\n', totalLines, shownLines: 0, matches: 0 };
  }

  const ranges = [];
  for (const idx of hitIdxs) {
    const s = Math.max(start - 1, idx - ctx);
    const e = Math.min(end - 1, idx + ctx);
    if (ranges.length && s <= ranges[ranges.length - 1][1] + 1) {
      ranges[ranges.length - 1][1] = Math.max(ranges[ranges.length - 1][1], e);
    } else {
      ranges.push([s, e]);
    }
  }

  let shownLines = 0;
  for (let r = 0; r < ranges.length; r++) {
    if (r > 0) out.push('--');
    const [s, e] = ranges[r];
    for (let i = s; i <= e; i++) {
      out.push(`L${i + 1}: ${allLines[i]}`);
      shownLines++;
    }
  }
  return { text: out.join('\n') + '\n', totalLines, shownLines, matches: hitIdxs.length };
}

export function saveRawOutput(rawText, rawCacheCfg = {}, env = process.env) {
  if (rawCacheCfg?.enabled === false) {
    return { path: '', id: '', truncated: false, savedBytes: 0, totalBytes: 0 };
  }
  if (rawCacheCfg?.skipSecrets !== false && containsSensitiveSecrets(rawText)) {
    return {
      path: '',
      id: '',
      truncated: false,
      savedBytes: 0,
      totalBytes: Buffer.byteLength(rawText, 'utf8'),
      skippedReason: 'secret'
    };
  }
  try {
    const dir = resolveRawCacheDir(rawCacheCfg, env);
    fs.mkdirSync(dir, { recursive: true });
    const singleMaxBytes = Math.max(1, Number(rawCacheCfg?.singleMaxMb || 25)) * 1024 * 1024;
    const rawBuf = Buffer.from(rawText, 'utf8');
    const truncated = rawBuf.length > singleMaxBytes;
    const toWrite = truncated ? rawBuf.subarray(0, singleMaxBytes) : rawBuf;

    const id = crypto.createHash('sha256').update(toWrite).digest('hex').slice(0, 12);
    const cacheId = `r${id}`;
    const fp = path.join(dir, `${cacheId}.txt`);
    fs.writeFileSync(fp, toWrite, { mode: 0o600 });
    pruneCacheDir(dir, rawCacheCfg || {});
    return { path: fp, id: cacheId, truncated, savedBytes: toWrite.length, totalBytes: rawBuf.length };
  } catch {
    return { path: '', id: '', truncated: false, savedBytes: 0, totalBytes: 0 };
  }
}

export function formatRecallLabel(info) {
  if (info?.skippedReason === 'secret') {
    return 'raw cache skipped (sensitive pattern detected)';
  }
  if (!info?.path) return '';
  if (info.truncated) {
    const savedMb = (info.savedBytes / (1024 * 1024)).toFixed(1);
    const totalMb = (info.totalBytes / (1024 * 1024)).toFixed(1);
    return `partial raw (${savedMb}/${totalMb} MB): ${info.path}`;
  }
  return `full output: ${info.path}`;
}
