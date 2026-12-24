import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  clearRawCache, formatRecallLabel, getRawCacheStats, listRawCacheEntries, readRawCacheFile, resolveRawCacheDir, resolveRawCacheEntry, saveRawOutput
} from '../src/storage/raw-cache.mjs';

const MiB = 1024 * 1024;
const old = new Date(Date.now() - 48 * 3600 * 1000);
const future = new Date(Date.now() + 60 * 1000);
const ZSTD_OPTS = { params: { [zlib.constants.ZSTD_c_compressionLevel]: 3 } };
const zstdBuf = (data) => zlib.zstdCompressSync(Buffer.isBuffer(data) ? data : Buffer.from(data), ZSTD_OPTS);
const rawName = (data) => 'r' + createHash('sha256').update(zstdBuf(data)).digest('hex').slice(0, 12) + '.zst';
const legacyTxtName = (data) => 'r' + createHash('sha256').update(data).digest('hex').slice(0, 12) + '.txt';

function fixture(fn) {
  return (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold-raw-'));
    const write = (name, data, time = old) => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, data);
      fs.utimesSync(file, time, time);
      return file;
    };
    write.entry = (data, time) => write(rawName(data), zstdBuf(data), time);
    write.legacyEntry = (data, time) => write(legacyTxtName(data), data, time);
    try { fn({ dir }, write, t); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  };
}

// Only intercept fs during the synchronous cache operation, including its cleanup.
function intercept(method, replacement, run) {
  const original = fs[method];
  fs[method] = (...args) => replacement(original, ...args);
  try { return run(); } finally { fs[method] = original; }
}

test('the smaller byte cap keeps the longest complete UTF-8 prefix, including exact fits', fixture((cfg) => {
  for (const [maxMb, singleMaxMb] of [[1, 2], [2, 1]]) {
    for (const [last, next, spare] of [['é', 'é', 1], ['界', '界', 2], ['🧪', '🧪', 3], ['🧪', 'x', 0]]) {
      const prefix = 'a'.repeat(MiB - Buffer.byteLength(last) - spare) + last;
      const text = prefix + next;
      const info = saveRawOutput(text, { ...cfg, maxMb, singleMaxMb });
      assert.equal(info.truncated, true);
      assert.equal(info.savedBytes, MiB - spare);
      assert.equal(info.totalBytes, Buffer.byteLength(text));
      assert.equal(readRawCacheFile(info.path), prefix);
      assert.equal(formatRecallLabel(info), `partial raw (${info.savedBytes}/${info.totalBytes} bytes): outfold get ${info.id}`);
      assert.ok(getRawCacheStats(cfg).bytes <= maxMb * MiB);
    }
  }
  const exact = '🧪'.repeat(MiB / 4);
  const full = saveRawOutput(exact, { ...cfg, maxMb: 1 });
  assert.equal(full.truncated, false);
  assert.equal(full.savedBytes, MiB);
  assert.equal(readRawCacheFile(full.path), exact);
  assert.equal(formatRecallLabel(full), `full output: outfold get ${full.id}`);
  assert.ok(full.storedBytes < full.savedBytes);
}));

test('disabled saves and secrets beyond the byte cap never publish an entry', fixture((cfg) => {
  const text = 'x'.repeat(MiB) + '\nAPI_KEY=real_secret_token_987654321';
  const skipped = saveRawOutput(text, { ...cfg, maxMb: 1 });
  assert.equal(skipped.skippedReason, 'secret');
  assert.equal(skipped.path, '');
  assert.match(formatRecallLabel(skipped), /sensitive/);
  assert.equal(saveRawOutput('disabled', { ...cfg, enabled: false }).path, '');
  assert.deepEqual(fs.readdirSync(cfg.dir), []);
}));

test('ties use the ID, while the current file wins even over future mtimes', fixture((cfg, write) => {
  const [a, b] = [write.entry('b', future), write.entry('a', future)].sort();
  const first = intercept('readdirSync', (read, ...args) => read(...args).sort().reverse(), () => {
    assert.deepEqual(listRawCacheEntries(cfg).map(e => e.path), [a, b]);
    return saveRawOutput('first', { ...cfg, maxFiles: 2 });
  });
  assert.deepEqual(listRawCacheEntries(cfg).map(e => e.path), [a, first.path]);
  const next = saveRawOutput('next', { ...cfg, maxFiles: 1 });
  assert.equal(readRawCacheFile(next.path), 'next');
  assert.equal(resolveRawCacheEntry(first.id, cfg), null);
  assert.deepEqual(getRawCacheStats(cfg), { dir: cfg.dir, files: 1, bytes: next.storedBytes });
}));

test('byte eviction does not spend a file slot; TTL zero keeps old entries until bounded cleanup', fixture((cfg, write) => {
  const tooBig = write.legacyEntry('a'.repeat(MiB + 1), future);
  const small = write.entry('b', old);
  const current = saveRawOutput('c', { ...cfg, maxFiles: 2, maxMb: 1, ttlHours: 0 });
  assert.equal(fs.existsSync(tooBig), false);
  assert.deepEqual(listRawCacheEntries(cfg).map(e => e.path), [current.path, small]);
  const latest = saveRawOutput('d', { ...cfg, ttlHours: 24 });
  assert.equal(fs.existsSync(small), false);
  assert.ok(fs.existsSync(current.path) && fs.existsSync(latest.path));
}));

test('stats, list, pruning and clear share the exact cache namespace; get keeps ID and path lookup', fixture((cfg, write) => {
  const foreign = ['notes.txt', 'rabcdef.txt', 'rabcdef01234g.txt', 'rabcdef0123456.txt', 'xabcdef012345.txt',
    'R0123456789AB.txt', 'rdcba98765432.TXT', 'rabcdef012345.txt.tmp', '.pending.txt'].map(name => write(name, 'keep'));
  const folder = path.join(cfg.dir, 'rcccccccccccc.txt');
  fs.mkdirSync(folder);
  const one = write.legacyEntry('one');
  write.legacyEntry('two');
  assert.deepEqual(getRawCacheStats(cfg), { dir: cfg.dir, files: 2, bytes: 6 });
  assert.equal(listRawCacheEntries(cfg).length, 2);
  assert.equal(resolveRawCacheEntry(path.basename(one).toUpperCase(), cfg).path, one);
  assert.equal(resolveRawCacheEntry(one, cfg).id, path.basename(one, '.txt'));
  assert.equal(readRawCacheFile(one), 'one');
  const saved = saveRawOutput('one left', { ...cfg, maxFiles: 1 });
  assert.equal(resolveRawCacheEntry(saved.id.slice(1, 7), cfg).path, saved.path);
  assert.deepEqual(clearRawCache(cfg), { dir: cfg.dir, removed: 1, freedBytes: saved.storedBytes });
  assert.equal(resolveRawCacheEntry(saved.path, cfg), null);
  for (const file of foreign) assert.equal(fs.readFileSync(file, 'utf8'), 'keep');
  assert.ok(fs.statSync(folder).isDirectory());
}));

test('cleanup skips a refreshed file, and only counts successful unlinks', fixture((cfg, write) => {
  const expired = write.entry('old', new Date(old.getTime() + 60000));
  const refreshed = write.entry('renewed');
  const busy = write.entry('busy');
  let current;
  const cleared = intercept('unlinkSync', (unlink, file) => {
    if (file === expired) fs.utimesSync(refreshed, future, future);
    if (file === busy) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    unlink(file);
  }, () => {
    current = saveRawOutput('fresh', cfg);
    assert.equal(readRawCacheFile(current.path), 'fresh');
    assert.equal(fs.existsSync(expired), false);
    assert.equal(readRawCacheFile(refreshed), 'renewed');
    return clearRawCache(cfg);
  });
  const expectedFreed = current.storedBytes + zstdBuf('renewed').length;
  assert.deepEqual(cleared, { dir: cfg.dir, removed: 2, freedBytes: expectedFreed });
  assert.deepEqual(getRawCacheStats(cfg), { dir: cfg.dir, files: 1, bytes: zstdBuf('busy').length });
}));

test('shared and foreign-owned files are not cache entries even with a matching name', fixture((cfg, write) => {
  const linked = write.entry('linked');
  const foreign = process.getuid && write.entry('foreign');
  // Some Android filesystems deny hard link creation; simulate only the metadata.
  intercept('lstatSync', (lstat, file, ...args) => {
    const st = lstat(file, ...args);
    if (file === linked) st.nlink = 2;
    if (file === foreign) st.uid++;
    return st;
  }, () => {
    const current = saveRawOutput('current', { ...cfg, maxFiles: 1 });
    assert.deepEqual(listRawCacheEntries(cfg).map(e => e.path), [current.path]);
    assert.equal(clearRawCache(cfg).removed, 1);
  });
  assert.equal(readRawCacheFile(linked), 'linked');
  if (foreign) assert.equal(readRawCacheFile(foreign), 'foreign');
}));

test('a link posing as the current entry is neither followed nor replaced', fixture((cfg, write, t) => {
  const target = write('keep.txt', 'original');
  const info = saveRawOutput('payload', cfg);
  fs.unlinkSync(info.path);
  try { fs.symlinkSync(target, info.path, 'file'); } catch (err) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes(err.code)) return t.skip('file symlinks unavailable');
    throw err;
  }
  assert.equal(saveRawOutput('payload', cfg).path, '');
  assert.equal(resolveRawCacheEntry(info.id, cfg), null);
  assert.equal(getRawCacheStats(cfg).files, 0);
  assert.equal(clearRawCache(cfg).removed, 0);
  assert.ok(fs.lstatSync(info.path).isSymbolicLink());
  assert.equal(fs.readFileSync(target, 'utf8'), 'original');
}));

test('overlapping saves publish only complete files and never sweep an active staging file', fixture((cfg) => {
  const seen = [];
  // Interleave immediately after staging, before the serialized publish/prune.
  const outer = intercept('writeFileSync', (write, fd, data) => {
    write(fd, data);
    const tmp = fs.readdirSync(cfg.dir).map(name => path.join(cfg.dir, name))
      .find(file => file.endsWith('.tmp') && !seen.some(e => e.tmp === file));
    const dest = tmp.slice(0, tmp.lastIndexOf('.zst.') + 4);
    seen.push({ tmp, dest, content: readRawCacheFile(tmp), visible: fs.existsSync(dest) });
    if (seen.length === 1) {
      clearRawCache(cfg);
      saveRawOutput('other', cfg);
      saveRawOutput('shared', cfg);
    }
  }, () => saveRawOutput('shared', cfg));
  assert.deepEqual(seen.map(e => e.content), ['shared', 'other', 'shared']);
  assert.equal(new Set(seen.map(e => e.tmp)).size, 3);
  assert.ok(seen.every(e => !e.visible && path.dirname(e.tmp) === cfg.dir));
  assert.ok(seen.every(e => e.tmp.startsWith(`${e.dest}.${process.pid}-`)));
  assert.equal(readRawCacheFile(outer.path), 'shared');
  assert.equal(readRawCacheFile(seen[1].dest), 'other');
  assert.equal(fs.readdirSync(cfg.dir).length, 2);
}));

test('failed writes or publication keep the prior snapshot and clean only this attempt', fixture((cfg) => {
  const initial = saveRawOutput('stable', cfg);
  for (const method of ['writeFileSync', 'closeSync', 'renameSync']) {
    const failed = intercept(method, (original, file) => {
      if (method === 'writeFileSync') original(file, 's');
      if (method === 'closeSync') original(file);
      throw new Error('injected I/O failure');
    }, () => saveRawOutput('stable', cfg));
    assert.equal(failed.path, '', method);
    assert.equal(failed.id, '');
    assert.equal(formatRecallLabel(failed), '');
    assert.deepEqual(fs.readdirSync(cfg.dir), [path.basename(initial.path)]);
    assert.equal(readRawCacheFile(initial.path), 'stable');
  }
}));

test('exclusive-create collision leaves the competing temporary file alone', fixture((cfg) => {
  let occupied;
  const failed = intercept('openSync', (open, file, ...args) => {
    occupied = file;
    const fd = open(file, 'wx');
    try { fs.writeFileSync(fd, 'live'); } finally { fs.closeSync(fd); }
    return open(file, ...args);
  }, () => saveRawOutput('other', cfg));
  assert.equal(failed.path, '');
  clearRawCache(cfg);
  assert.equal(fs.readFileSync(occupied, 'utf8'), 'live');
}));

test('an evicted writer stops pruning and never returns a dead path', fixture((cfg, write) => {
  const first = write.entry('first', new Date(future.getTime() + 60000));
  const survivor = write.entry('survivor', future);
  const result = intercept('unlinkSync', (unlink, file) => {
    unlink(file);
    if (file === first) {
      for (const entry of listRawCacheEntries(cfg)) if (entry.path !== survivor) unlink(entry.path);
    }
  }, () => saveRawOutput('racing', { ...cfg, maxFiles: 1 }));
  assert.equal(result.path, '');
  assert.equal(result.id, '');
  assert.equal(result.savedBytes, 0);
  assert.equal(formatRecallLabel(result), '');
  assert.equal(readRawCacheFile(survivor), 'survivor');
}));

test('lookup requires an unambiguous prefix even for legacy filenames', fixture((cfg, write) => {
  // Synthetic names for lookup only. These fixtures must never be eviction targets.
  const one = write('rabcdef012345.txt', 'one');
  write('rabcdef012346.txt', 'two');
  assert.equal(resolveRawCacheEntry('abcdef', cfg), null);
  assert.equal(resolveRawCacheEntry('RABCDEF012345.TXT', cfg).path, one);
  assert.equal(resolveRawCacheEntry(one, cfg).id, 'rabcdef012345');
}));

test('same-UID text masquerading as an entry survives pruning, clear and attempted replacement', fixture((cfg, write) => {
  const fake = write('raaaaaaaaaaaa.txt', 'foreign');
  const clash = write(rawName('abc'), 'xyz');
  const limited = { ...cfg, maxFiles: 1 };
  const fresh = saveRawOutput('fresh', limited);
  assert.equal(readRawCacheFile(fresh.path), 'fresh');
  assert.equal(saveRawOutput('abc', limited).path, '');
  assert.deepEqual(clearRawCache(cfg), { dir: cfg.dir, removed: 1, freedBytes: fresh.storedBytes });
  assert.equal(fs.readFileSync(fake, 'utf8'), 'foreign');
  assert.equal(fs.readFileSync(clash, 'utf8'), 'xyz');
}));

test('an existing case alias is not replaced even if its contents match', fixture((cfg, write) => {
  const name = rawName('same');
  const file = write(name, zstdBuf('same'));
  const before = fs.statSync(file).mtimeMs;
  // Simulate case-insensitive lookup: lstat succeeds but the directory spells the name differently.
  const result = intercept('readdirSync', (read, ...args) => read(...args).map(n => n === name ? n.toUpperCase() : n),
    () => saveRawOutput('same', cfg));
  assert.equal(result.path, '');
  assert.equal(fs.statSync(file).mtimeMs, before);
  assert.deepEqual(fs.readdirSync(cfg.dir), [name]);
}));

test('ordinary inserts do not read existing content; eviction hashes only its victim in chunks', fixture((cfg, write) => {
  const big = write.legacyEntry('x'.repeat(2 * MiB + 1), future);
  const reads = [];
  const track = (read, fd, buf, ...args) => {
    reads.push(buf.length);
    return read(fd, buf, ...args);
  };
  const fresh = intercept('readSync', track, () => saveRawOutput('fresh', cfg));
  assert.ok(fresh.path);
  assert.deepEqual(reads, []);
  const next = intercept('readSync', track, () => saveRawOutput('next', { ...cfg, maxMb: 1 }));
  assert.ok(next.path && !fs.existsSync(big) && fs.existsSync(fresh.path));
  assert.ok(reads.length >= 3 && reads.every(n => n <= MiB));
}));

test('a busy old entry counts toward both byte and file caps; failed inserts roll back', fixture((cfg, write) => {
  const busy = write.legacyEntry('x'.repeat(MiB));
  for (const limits of [{ maxFiles: 1 }, { maxMb: 1 }]) {
    const failed = intercept('unlinkSync', (unlink, file) => {
      if (file === busy) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      unlink(file);
    }, () => saveRawOutput('extra', { ...cfg, ...limits }));
    assert.deepEqual(failed, { path: '', id: '', truncated: false, savedBytes: 0, totalBytes: 0 });
    assert.deepEqual(fs.readdirSync(cfg.dir), [path.basename(busy)]);
  }
}));

test('staging metadata is verified before publication, including UID where supported', fixture((cfg) => {
  for (const field of process.getuid ? ['nlink', 'uid'] : ['nlink']) {
    let renamed = false;
    const failed = intercept('renameSync', (rename, ...args) => {
      renamed = true;
      return rename(...args);
    }, () => intercept('fstatSync', (stat, fd) => {
      const st = stat(fd);
      st[field]++;
      return st;
    }, () => saveRawOutput('payload', cfg)));
    assert.equal(renamed, false);
    assert.equal(failed.path, '');
    assert.deepEqual(fs.readdirSync(cfg.dir), []);
  }
}));

test('isAvailable is private to the live result and checks size, owner and eviction', fixture((cfg) => {
  const info = saveRawOutput('abc', cfg);
  const { isAvailable } = info;
  assert.equal(isAvailable(), true);
  assert.equal(Object.hasOwn(info, 'isAvailable'), true);
  assert.equal(Object.keys(info).includes('isAvailable'), false);
  assert.deepEqual(JSON.parse(JSON.stringify(info)), {
    path: info.path, id: info.id, truncated: false, savedBytes: 3, totalBytes: 3, storedBytes: info.storedBytes, compressed: true
  });
  if (process.getuid) {
    const live = intercept('lstatSync', (lstat, ...args) => {
      const st = lstat(...args);
      st.uid++;
      return st;
    }, isAvailable);
    assert.equal(live, false);
  }
  fs.writeFileSync(info.path, 'x');
  assert.equal(isAvailable(), false);
  fs.unlinkSync(info.path);
  assert.equal(isAvailable(), false);
}));

test('an explicit root link is resolved once, without redirecting a saved path', fixture((cfg, write, t) => {
  const alias = path.join(cfg.dir, 'alias');
  const real = path.join(cfg.dir, 'real');
  fs.mkdirSync(real);
  try { fs.symlinkSync(real, alias, process.platform === 'win32' ? 'junction' : 'dir'); } catch (err) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes(err.code)) return t.skip('directory links unavailable');
    throw err;
  }
  const via = { dir: alias };
  const info = saveRawOutput('root', via);
  assert.equal(info.path, path.join(fs.realpathSync(real), rawName('root')));
  assert.equal(resolveRawCacheEntry(info.id, via).path, info.path);
  assert.equal(clearRawCache(via).removed, 1);
  assert.equal(info.isAvailable(), false);
}));

test('scan errors abort before publication; a vanished candidate does not spend quota', fixture((cfg, write) => {
  const oldFile = write.entry('old', future);
  const limited = { ...cfg, maxFiles: 1 };
  let published = false;
  const failed = intercept('renameSync', (rename, src, dest) => {
    if (dest.endsWith('.zst')) published = true;
    return rename(src, dest);
  }, () => intercept('lstatSync', (stat, file, ...args) => {
    if (file === oldFile) throw Object.assign(new Error('I/O error'), { code: 'EIO' });
    return stat(file, ...args);
  }, () => saveRawOutput('new', limited)));
  assert.equal(failed.path, '');
  assert.equal(published, false);
  assert.deepEqual(fs.readdirSync(cfg.dir), [path.basename(oldFile)]);
  const current = intercept('lstatSync', (stat, file, ...args) => {
    if (file === oldFile) fs.unlinkSync(oldFile);
    return stat(file, ...args);
  }, () => saveRawOutput('new', limited));
  assert.equal(readRawCacheFile(current.path), 'new');
  assert.deepEqual(fs.readdirSync(cfg.dir), [path.basename(current.path)]);
}));

test('a failed write cannot clean up a replacement at the staging path', fixture((cfg, write) => {
  const replacement = write('replacement', 'foreign');
  let tmp;
  const result = intercept('writeFileSync', (original, fd) => {
    original(fd, 'partial');
    tmp = path.join(cfg.dir, fs.readdirSync(cfg.dir).find(name => name.endsWith('.tmp')));
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  }, () => intercept('closeSync', (close, fd) => {
    close(fd);
    // Swap after close so the test also works on Windows.
    if (tmp) fs.renameSync(replacement, tmp);
  }, () => saveRawOutput('original', cfg)));
  assert.equal(result.path, '');
  assert.equal(fs.existsSync(replacement), false);
  assert.equal(fs.readFileSync(tmp, 'utf8'), 'foreign');
}));

test('an identical republication keeps a prior recall handle valid without accepting different bytes', fixture((cfg) => {
  const saved = saveRawOutput('original', cfg);
  const second = saveRawOutput('original', cfg);
  assert.ok(saved.path);
  assert.equal(second.path, saved.path);
  assert.equal(saved.isAvailable(), true);
  fs.writeFileSync(second.path, 'replaced');
  fs.utimesSync(second.path, future, future);
  assert.equal(saved.isAvailable(), false);
  assert.equal(second.isAvailable(), false);
}));

test('a file of the same size cannot take over a live recall handle', fixture((cfg, write) => {
  const info = saveRawOutput('abc', cfg);
  assert.equal(info.isAvailable(), true);
  const replacement = write('replacement', 'xyz');
  fs.renameSync(replacement, info.path);
  assert.equal(info.isAvailable(), false);
  assert.equal(fs.readFileSync(info.path, 'utf8'), 'xyz');
}));

test('custom and default cache directories follow the supplied environment, not the process', fixture(({ dir }) => {
  for (const name of ['one', 'two']) {
    const home = path.join(dir, name, 'home');
    const tmp = path.join(dir, name, 'tmp');
    const env = { HOME: home, USERPROFILE: home, TMPDIR: tmp, TEMP: tmp, TMP: tmp };
    for (const [cfg, expected] of [[{ dir: '~/raw' }, path.join(home, 'raw')], [{}, path.join(tmp, 'outfold-raw-cache')]]) {
      assert.equal(resolveRawCacheDir(cfg, env), expected);
      const saved = saveRawOutput('isolated', cfg, env);
      assert.equal(path.dirname(saved.path), expected);
      assert.equal(resolveRawCacheEntry(saved.id, cfg, env).path, saved.path);
      assert.equal(clearRawCache(cfg, env).removed, 1);
    }
  }
}));

test('staging is rechecked after writing, including a late owner change', fixture((cfg) => {
  let changed = false;
  const failed = intercept('fstatSync', (stat, fd) => {
    const st = stat(fd);
    if (st.size) {
      changed = true;
      if (process.getuid) st.uid++;
      else st.nlink++;
    }
    return st;
  }, () => saveRawOutput('written', cfg));
  assert.ok(changed);
  assert.equal(failed.path, '');
  assert.deepEqual(fs.readdirSync(cfg.dir), []);
}));

test('only lock holders sweep abandoned raw stages and lock candidates, never live or unrelated files', fixture(({ dir: root }) => {
  const dir = path.join(root, 'private');
  fs.mkdirSync(dir, { mode: 0o700 });
  const lock = path.join(dir, '.outfold-raw.lock');
  const dead = process.pid === 900001 ? 900002 : 900001;
  const stage = pid => `${rawName('partial')}.${pid}-${randomUUID()}.tmp`;
  const leave = (name, time = old) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, 'partial', { flag: 'wx', mode: 0o600 });
    fs.utimesSync(file, time, time);
    return file;
  };
  const abandoned = leave(stage(dead));
  const owner = `${dead}-${randomUUID()}`;
  const candidate = `${lock}.${owner}`;
  fs.mkdirSync(candidate, { mode: 0o700 });
  fs.mkdirSync(path.join(candidate, owner), { mode: 0o700 });
  fs.utimesSync(candidate, old, old);
  const keep = [
    leave(stage(process.pid)), leave(stage(dead), new Date()), leave(stage(0)),
    leave(`notes.txt.${owner}.tmp`), leave(`${rawName('partial')}.${dead}-bad.tmp`),
    leave(`${stage(dead)}.bak`), leave(`${rawName('partial')}.${randomUUID()}.tmp`)
  ];
  const kill = process.kill, home = os.homedir;
  const probes = [];
  try {
    os.homedir = () => root; // Windows: exercise the private-profile branch even with external TEMP.
    process.kill = (pid, signal) => {
      probes.push([pid, signal, fs.existsSync(lock)]);
      if (pid === dead) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      return true;
    };
    assert.equal(getRawCacheStats({ dir }).files, 0);
    assert.deepEqual(listRawCacheEntries({ dir }), []);
    assert.deepEqual(probes, []);
    const saved = saveRawOutput('published', { dir });
    assert.equal(readRawCacheFile(saved.path), 'published');
    assert.equal(fs.existsSync(abandoned), false);
    assert.equal(fs.existsSync(candidate), false);
    const another = leave(stage(dead));
    assert.equal(clearRawCache({ dir }).removed, 1);
    assert.equal(fs.existsSync(another), false);
    assert.ok(probes.length >= 3 && probes.every(([pid, signal, locked]) => pid === dead && signal === 0 && locked));
    for (const file of keep) assert.equal(fs.readFileSync(file, 'utf8'), 'partial');
  } finally {
    process.kill = kill;
    os.homedir = home;
  }
}));
