/**
 * Raw recall is an exact snapshot or a bounded UTF-8 prefix. A returned path is
 * checked at publication time; later cache writes or a clear can evict it.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { resolveCustomPath, resolveRuntimePaths } from '../config/paths.mjs';
import { cleanAbandoned, tryLock } from './dir-lock.mjs';
import { DEFAULT_CONFIG } from '../config/schema.mjs';

const CACHE_NAME = /^r[0-9a-f]{12}\.(?:zst|txt)$/;
const MiB = 1024 * 1024;
const LOCK_NAME = '.outfold-raw.lock';
const STAGING_NAME = /^r[0-9a-f]{12}\.(?:zst|txt)\.([1-9]\d{0,9})-[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}\.tmp$/;
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const ZSTD_OPTS = Object.freeze({ params: { [zlib.constants.ZSTD_c_compressionLevel]: 3 } });

const stripCacheExt = (name) => name.replace(/\.(?:zst|txt)$/, '');

function stagingOwner(name) {
  const match = STAGING_NAME.exec(name);
  if (match) return Number(match[1]);
}

const owned = st => !process.getuid || st.uid === process.getuid();

export function resolveRawCacheDir(rawCacheCfg = {}, env = process.env) {
  const { defaultRawCacheDir } = resolveRuntimePaths(env);
  const dir = resolveCustomPath(rawCacheCfg?.dir, defaultRawCacheDir, env);
  // Pin a user-configured root link to its actual directory. Never follow an
  // implicit cache link or links inside the cache when scanning or deleting.
  if (typeof rawCacheCfg?.dir === 'string' && rawCacheCfg.dir.trim()) {
    try {
      const link = fs.lstatSync(dir);
      if (link.isSymbolicLink() && owned(link)) {
        const target = fs.realpathSync(dir);
        const st = fs.lstatSync(target);
        if (st.isDirectory() && owned(st)) return target;
      }
    } catch {}
  }
  return dir;
}

function isCacheFile(st) {
  return st.isFile() && st.nlink === 1 && owned(st);
}

function available(file, bytes, identity) {
  try {
    const st = fs.lstatSync(file);
    if (!isCacheFile(st) || st.size !== bytes) return false;
    if (!identity || (sameInode(st, identity) && st.mtimeMs === identity.mtimeMs)) return true;
    // Republishing identical bytes changes the inode. Rehash only when the
    // identity changed, and require the entire digest, not the short cache ID.
    return !!identity.digest && matchesContent(file, st, identity.digest);
  } catch { return false; }
}

// Only published entries participate in accounting or eviction. A configured
// directory may also contain unrelated text files and other writers' staging files.
function cacheEntries(dir, { locked = false, strict = false } = {}) {
  let names;
  try {
    if (!fs.lstatSync(dir).isDirectory()) throw new Error('Invalid raw cache directory');
    names = fs.readdirSync(dir);
  } catch (err) {
    if (strict) throw err;
    return [];
  }
  if (locked) {
    try { cleanAbandoned(dir, names, LOCK_NAME, stagingOwner); } catch {}
  }
  const entries = [];
  for (const name of names) {
    if (!CACHE_NAME.test(name)) continue;
    const file = path.join(dir, name);
    try {
      const st = fs.lstatSync(file);
      if (isCacheFile(st)) entries.push({ id: stripCacheExt(name), path: file, st });
    } catch (err) {
      // Only ENOENT proves that the entry no longer occupies cache space.
      if (strict && err.code !== 'ENOENT') throw err;
    }
  }
  return entries.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function sameInode(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

function sameFile(st, current) {
  return isCacheFile(current) && sameInode(st, current) && st.size === current.size;
}

function checkSnapshot(st, current) {
  if (!sameFile(st, current) || st.ctimeMs !== current.ctimeMs || st.mtimeMs !== current.mtimeMs) {
    throw new Error('Raw cache entry changed');
  }
}

// Only read potential victims, not the whole cache on every save. Name and UID
// alone cannot prove that a text file in a user-selected directory belongs to us.
function matchesContent(file, st, expected) {
  const dir = path.dirname(file);
  if (!isCacheFile(st) || !fs.lstatSync(dir).isDirectory()) return false;
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  checkSnapshot(st, fs.lstatSync(file));
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, flags);
  try {
    checkSnapshot(st, fs.fstatSync(fd));
    const chunk = Buffer.alloc(Math.min(st.size, MiB));
    for (let left = st.size; left > 0;) {
      const n = fs.readSync(fd, chunk, 0, Math.min(left, chunk.length), null);
      if (!n) throw new Error('Short raw cache read');
      hash.update(chunk.subarray(0, n));
      left -= n;
    }
  } finally {
    fs.closeSync(fd);
  }
  if (!hash.digest('hex').startsWith(expected)) return false;
  if (!fs.lstatSync(dir).isDirectory()) throw new Error('Raw cache directory changed');
  checkSnapshot(st, fs.lstatSync(file));
  return true;
}

function removeEntry({ id, path: file, st }) {
  try {
    if (!matchesContent(file, st, id.slice(1))) return 'foreign';
    fs.unlinkSync(file);
    return 'removed';
  } catch (err) {
    return err.code === 'ENOENT' ? 'gone' : 'retained';
  }
}

export function getRawCacheStats(rawCacheCfg = {}, env = process.env) {
  const dir = resolveRawCacheDir(rawCacheCfg, env);
  const entries = cacheEntries(dir);
  return { dir, files: entries.length, bytes: entries.reduce((sum, e) => sum + e.st.size, 0) };
}

// Serialize only the final publication, eviction and explicit clear. Preparing
// the potentially large snapshot stays outside the critical section.
function lockCache(dir) {
  let unlock = tryLock(dir, LOCK_NAME);
  if (!unlock) {
    const wait = new Int32Array(new SharedArrayBuffer(4));
    for (const ms of [1, 2, 4, 8]) {
      Atomics.wait(wait, 0, 0, ms);
      unlock = tryLock(dir, LOCK_NAME);
      if (unlock) break;
    }
  }
  if (!unlock) throw new Error('Raw cache busy');
  return unlock;
}

export function clearRawCache(rawCacheCfg = {}, env = process.env) {
  const dir = resolveRawCacheDir(rawCacheCfg, env);
  let removed = 0;
  let freedBytes = 0;
  let unlock;
  try {
    if (fs.lstatSync(dir).isDirectory()) {
      unlock = lockCache(dir);
      for (const entry of cacheEntries(dir, { locked: true })) {
        if (removeEntry(entry) === 'removed') {
          removed++;
          freedBytes += entry.st.size;
        }
      }
    }
  } catch {} finally { unlock?.(); }
  return { dir, removed, freedBytes };
}

function pruneCacheDir(entries, current, staged, { maxFiles, maxBytes, ttlHours }) {
  // Reserve this write first, even on coarse filesystems or after clock skew.
  let files = 1;
  let bytes = staged.size;
  const cutoff = Date.now() - ttlHours * 3600 * 1000;
  for (const entry of entries) {
    if (entry.path === current) continue;
    const expired = ttlHours > 0 && entry.st.mtimeMs < cutoff;
    const over = files >= maxFiles || bytes + entry.st.size > maxBytes;
    if (expired || over) {
      if (!available(current, staged.size, staged)) return false;
      if (removeEntry(entry) !== 'retained') continue;
      // A busy or refreshed file still consumes quota. Don't issue a link
      // to a new snapshot that we couldn't make room for.
      if (over) return false;
    }
    files++;
    bytes += entry.st.size;
  }
  return true;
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
  return cacheEntries(resolveRawCacheDir(rawCacheCfg, env)).map(({ id, path, st }) => ({
    id, path, bytes: st.size, mtimeMs: st.mtimeMs
  }));
}

export function resolveRawCacheEntry(idOrPath, rawCacheCfg = {}, env = process.env) {
  const raw = String(idOrPath || '').trim();
  if (!raw) return null;
  // Explicit paths still work after switching cache directories.
  if ((raw.endsWith('.zst') || raw.endsWith('.txt')) && (raw.includes('/') || raw.includes('\\'))) {
    const abs = path.resolve(raw);
    try {
      if (fs.lstatSync(abs).isFile()) return { id: stripCacheExt(path.basename(abs)), path: abs };
    } catch {}
    return null;
  }
  const prefix = raw.toLowerCase().replace(/^r/, '').replace(/\.(?:zst|txt)$/, '');
  if (!/^[0-9a-f]{6,12}$/.test(prefix)) return null;
  const matches = listRawCacheEntries(rawCacheCfg, env).filter(e => e.id.slice(1).startsWith(prefix));
  if (matches.length !== 1) return null;
  const { id, path: file, bytes } = matches[0];
  return available(file, bytes) ? { id, path: file } : null;
}

export function readRawCacheFile(filePath) {
  const buf = fs.readFileSync(filePath);
  const isZst = filePath.endsWith('.zst') || (buf.length >= 4 && buf.subarray(0, 4).equals(ZSTD_MAGIC));
  return isZst ? zlib.zstdDecompressSync(buf).toString('utf8') : buf.toString('utf8');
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

function publish(file, data, digest, limits) {
  const dir = path.dirname(file);
  const tmp = `${file}.${process.pid}-${crypto.randomUUID()}.tmp`;
  // Failed exclusive open means the path is not ours to clean up.
  const fd = fs.openSync(tmp, 'wx', 0o600);
  let opened, staged, unlock;
  try {
    try {
      // Identify the inode before the first write: even a partial write can fail.
      opened = fs.fstatSync(fd);
      if (!isCacheFile(opened)) throw new Error('Invalid raw cache staging file');
      fs.writeFileSync(fd, data);
      staged = fs.fstatSync(fd);
      if (!isCacheFile(staged) || !sameInode(opened, staged) || staged.size !== data.length) {
        throw new Error('Invalid raw cache write');
      }
    } finally {
      fs.closeSync(fd);
    }
    unlock = lockCache(dir);
    // Scan once under the lock, before exposing a file we may not be able to account for.
    const entries = cacheEntries(dir, { locked: true, strict: true });
    const previous = fs.lstatSync(file, { throwIfNoEntry: false });
    if (previous) {
      // A successful lstat can be an alias for a different spelling on Windows
      // and case-insensitive macOS volumes. Only replace our exact name and data.
      if (!entries.some(entry => entry.path === file) ||
          previous.size !== data.length || !matchesContent(file, previous, digest)) {
        throw new Error('Not the same raw cache entry');
      }
    }
    if (!sameFile(staged, fs.lstatSync(tmp))) throw new Error('Raw cache staging file changed');
    let activeStat = staged;
    try {
      renameWithRetry(tmp, file);
    } catch (err) {
      // On Windows, an antivirus or active reader can transiently lock an already-identical cache file.
      if (previous && ['EBUSY', 'EPERM', 'EACCES'].includes(err.code)) {
        try { fs.unlinkSync(tmp); } catch {}
        activeStat = previous;
      } else {
        throw err;
      }
    }
    if (!pruneCacheDir(entries, file, activeStat, limits)) {
      // Roll back only our own new entry, never a pre-existing snapshot.
      const st = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!previous && st && sameFile(staged, st)) removeEntry({ id: stripCacheExt(path.basename(file)), path: file, st });
      return false;
    }
    return { dev: activeStat.dev, ino: activeStat.ino, mtimeMs: activeStat.mtimeMs, digest };
  } catch (err) {
    try {
      const now = fs.lstatSync(tmp);
      if (opened && sameInode(opened, now) && isCacheFile(now) && fs.lstatSync(dir).isDirectory()) {
        fs.unlinkSync(tmp);
      }
    } catch {}
    throw err;
  } finally { unlock?.(); }
}

export function saveRawOutput(rawText, rawCacheCfg = {}, env = process.env) {
  const empty = { path: '', id: '', truncated: false, savedBytes: 0, totalBytes: 0 };
  if (rawCacheCfg?.enabled === false) return empty;
  if (rawCacheCfg?.skipSecrets !== false && containsSensitiveSecrets(rawText)) {
    return { ...empty, totalBytes: Buffer.byteLength(rawText, 'utf8'), skippedReason: 'secret' };
  }
  try {
    const defaults = DEFAULT_CONFIG.rawCache;
    const maxFiles = Math.trunc(rawCacheCfg?.maxFiles ?? defaults.maxFiles);
    const ttlHours = rawCacheCfg?.ttlHours ?? defaults.ttlHours;
    const maxBytes = Math.floor((rawCacheCfg?.maxMb ?? defaults.maxMb) * MiB);
    const cap = Math.min(maxBytes, Math.floor((rawCacheCfg?.singleMaxMb ?? defaults.singleMaxMb) * MiB));
    if (!(maxFiles > 0 && cap > 0)) return empty;

    // Buffer.write stops before a partial character and reports the actual byte count.
    const totalBytes = Buffer.byteLength(rawText, 'utf8');
    const buf = Buffer.alloc(Math.min(totalBytes, cap));
    const savedBytes = buf.write(rawText, 'utf8');
    const data = buf.subarray(0, savedBytes);
    const compressed = zlib.zstdCompressSync(data, ZSTD_OPTS);
    if (compressed.length > maxBytes) return empty;
    const digest = crypto.createHash('sha256').update(compressed).digest('hex');
    const id = 'r' + digest.slice(0, 12);
    const dir = resolveRawCacheDir(rawCacheCfg, env);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(dir).isDirectory()) return empty;
    const file = path.join(dir, `${id}.zst`);
    const identity = publish(file, compressed, digest, { maxFiles, maxBytes, ttlHours });
    if (!identity || !available(file, compressed.length, identity)) return empty;
    const info = {
      path: file,
      id,
      truncated: savedBytes < totalBytes,
      savedBytes,
      totalBytes,
      storedBytes: compressed.length,
      compressed: true
    };
    return Object.defineProperty(info, 'isAvailable', { value: available.bind(null, file, compressed.length, identity) });
  } catch {
    return empty;
  }
}

export function formatRecallLabel(info) {
  if (info?.skippedReason === 'secret') {
    return 'raw cache skipped (sensitive pattern detected)';
  }
  if (!info?.path) return '';
  const ref = (info.compressed || info.path.endsWith('.zst')) && info.id ? `outfold get ${info.id}` : info.path;
  if (info.truncated) return `partial raw (${info.savedBytes}/${info.totalBytes} bytes): ${ref}`;
  return `full output: ${ref}`;
}
