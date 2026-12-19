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

export function saveRawOutput(rawText, rawCacheCfg = {}, env = process.env) {
  if (rawCacheCfg?.enabled === false) {
    return { path: '', truncated: false, savedBytes: 0, totalBytes: 0 };
  }
  try {
    const dir = resolveRawCacheDir(rawCacheCfg, env);
    fs.mkdirSync(dir, { recursive: true });
    const singleMaxBytes = Math.max(1, Number(rawCacheCfg?.singleMaxMb || 25)) * 1024 * 1024;
    const rawBuf = Buffer.from(rawText, 'utf8');
    const truncated = rawBuf.length > singleMaxBytes;
    const toWrite = truncated ? rawBuf.subarray(0, singleMaxBytes) : rawBuf;

    const id = crypto.createHash('sha256').update(toWrite).digest('hex').slice(0, 12);
    const fp = path.join(dir, `r${id}.txt`);
    fs.writeFileSync(fp, toWrite, { mode: 0o600 });
    pruneCacheDir(dir, rawCacheCfg || {});
    return { path: fp, truncated, savedBytes: toWrite.length, totalBytes: rawBuf.length };
  } catch {
    return { path: '', truncated: false, savedBytes: 0, totalBytes: 0 };
  }
}

export function formatRecallLabel(info) {
  if (!info?.path) return '';
  if (info.truncated) {
    const savedMb = (info.savedBytes / (1024 * 1024)).toFixed(1);
    const totalMb = (info.totalBytes / (1024 * 1024)).toFixed(1);
    return `partial raw (${savedMb}/${totalMb} MB): ${info.path}`;
  }
  return `full output: ${info.path}`;
}
