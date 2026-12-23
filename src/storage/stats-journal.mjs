/** Serialized local commits. Only command metadata and token counts go here. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { tryLock, processGone, cleanAbandoned } from './dir-lock.mjs';

const STATS_MAX_BYTES = 512 * 1024;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const ROW = new RegExp(`^(\\d+-${UUID})\\.(\\d+)(\\.starting)?\\.json$`);
const TOKEN = new RegExp(`^(\\d+-${UUID})\\.([1-9]\\d{0,9})\\.tokens$`);
const TEMP = new RegExp(`^(?:stage|bad)-([1-9]\\d{0,9})-${UUID}\\.tmp$`);
const queueDir = paths => path.join(paths.stateDir, 'stats-pending');
const checkpoint = paths => path.join(paths.stateDir, 'stats-checkpoint.json');
const size = file => fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;

// Never process or sweep a queue redirected to another directory.
function isQueue(dir) {
  const st = fs.lstatSync(dir, { throwIfNoEntry: false });
  return st?.isDirectory() && (!process.getuid || (st.uid === process.getuid() && !(st.mode & 0o022)));
}

function move(from, to) {
  for (let attempt = 0; ; attempt++) {
    try { fs.renameSync(from, to); return; } catch (err) {
      if (attempt >= 2 || !['EBUSY', 'EPERM', 'EACCES'].includes(err.code)) throw err;
    }
  }
}

function atomic(dir, file, data) {
  const tmp = path.join(dir, `stage-${process.pid}-${crypto.randomUUID()}.tmp`);
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, data); } finally { fs.closeSync(fd); }
    move(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

// Treat a syntax error as a corrupt snapshot, not as an I/O failure. The latter
// must stop a writer rather than allow it to replace a good checkpoint.
function snapshot(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err) {
    if (err.code === 'ENOENT' || err instanceof SyntaxError) return null;
    throw err;
  }
}

function validTotals(totals) {
  return Number.isSafeInteger(totals?.cmds) && totals.cmds >= 0;
}

// Never reconstruct lifetime totals from the rotated JSONL. Older installations
// can still update the public mirror between our commits (and copy its marker).
export function loadCheckpoint(paths) {
  const saved = snapshot(checkpoint(paths));
  const mirror = snapshot(paths.totalsFile);
  const { _commit, ...totals } = validTotals(mirror) ? mirror : {};
  if (!validTotals(saved?.totals)) {
    return { totals: validTotals(totals) ? totals : null, event: _commit?.event, offset: _commit?.offset, end: _commit?.end };
  }
  if (ROW.test(saved.event) && fs.existsSync(path.join(queueDir(paths), saved.event))) {
    // Our commit was interrupted. If a legacy writer advanced the *previous*
    // mirror in the meantime, it has not counted our pending command yet.
    if (totals.cmds >= saved.totals.cmds && _commit?.event !== saved.event) return { ...saved, legacy: totals };
    return totals.cmds > saved.totals.cmds ? { ...saved, totals } : saved;
  }
  return totals.cmds > saved.totals.cmds ? { totals } : saved;
}

export function enqueueStat(paths, row, startWorker) {
  const dir = queueDir(paths);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!isQueue(dir)) return false;
  const id = `${row.ts}-${crypto.randomUUID()}`;
  // Publish a recoverable skipped row BEFORE starting the worker. While the
  // parent is alive only it can change .starting to the final worker PID.
  const file = path.join(dir, `${id}.${startWorker ? `${process.pid}.starting` : 0}.json`);
  atomic(dir, file, JSON.stringify(row));
  if (!startWorker) return false;
  let pid;
  try { pid = startWorker(id); } finally {
    move(file, path.join(dir, `${id}.${pid || 0}.json`));
  }
  return !!pid;
}

export function publishTokens(paths, id, metrics) {
  if (!/^\d+-[\da-f-]{36}$/.test(id)) return;
  const dir = queueDir(paths);
  if (!isQueue(dir)) return;
  atomic(dir, path.join(dir, `${id}.${process.pid}.tokens`), JSON.stringify(metrics));
}

// A legacy or externally shortened log may end in a fragment. Keep complete
// lines and ensure the next append starts on its own line.
function alignTail(file, expectedEnd) {
  const length = size(file);
  if (!length || length === expectedEnd) return;
  const data = fs.readFileSync(file);
  const start = data.lastIndexOf(10) + 1;
  if (start === data.length) return;
  try { JSON.parse(data.toString('utf8', start)); } catch {
    fs.truncateSync(file, start);
    return;
  }
  fs.appendFileSync(file, '\n');
}

function rotate(file, dir) {
  if (size(file) <= STATS_MAX_BYTES) return;
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  atomic(dir, file, lines.slice(-Math.floor(lines.length / 2)).join('\n') + '\n');
}

// Interrupted appends are idempotent only when the bytes at the recorded
// position match. Never trim a complete line written by a different writer.
function replayOffset(file, offset, line) {
  const length = size(file);
  if (length && Number.isSafeInteger(offset) && offset >= 0 && offset < length) {
    const expected = Buffer.from(line);
    const tail = fs.readFileSync(file).subarray(offset, offset + expected.length);
    if (expected.subarray(0, tail.length).equals(tail)) {
      if (tail.length === expected.length) return null; // already appended
      fs.truncateSync(file, offset);
      return offset;
    }
  }
  alignTail(file);
  return size(file);
}

function pending(dir, event, cleanup = false) {
  const files = fs.readdirSync(dir);
  const tokens = new Map();
  const rows = new Set();
  for (const name of files) {
    const m = TOKEN.exec(name);
    if (m) tokens.set(m[1], name);
  }
  const names = files.filter(name => {
    const m = ROW.exec(name);
    if (!m) return false;
    rows.add(m[1]);
    if (name === event) return false;
    if (m[2] === '0' || (!m[3] && tokens.has(m[1]))) return true;
    if (!processGone(Number(m[2]))) return false;
    // A worker may have published and exited *after* readdir. Its PID is now
    // gone, so the final lookup cannot race another publication by that worker.
    if (!m[3]) {
      const result = `${m[1]}.${m[2]}.tokens`;
      if (fs.lstatSync(path.join(dir, result), { throwIfNoEntry: false })) tokens.set(m[1], result);
    }
    return true;
  }).sort();
  if (files.includes(event) && ROW.test(event)) names.unshift(event);
  if (cleanup) {
    try {
      cleanAbandoned(dir, files, 'lock', name => {
        const token = TOKEN.exec(name);
        if (token && !rows.has(token[1])) return Number(token[2]);
        return Number(TEMP.exec(name)?.[1]);
      });
    } catch {}
  }
  return { names, tokens };
}

function validRow(row) {
  return Number.isFinite(row?.ts) && Number.isFinite(row.rawChars) && row.rawChars > 0 &&
    (!row.rules || (Array.isArray(row.rules) && row.rules.every(r => typeof r === 'string')));
}

function drain(paths, dir, addRow) {
  const { statsFile, totalsFile } = paths;
  const saved = loadCheckpoint(paths);
  let { totals } = saved;
  const { names, tokens } = pending(dir, saved.event, true);
  if (!saved.event || names[0] !== saved.event) {
    if (names.length) alignTail(statsFile, saved.end);
    rotate(statsFile, dir);
  }
  for (const name of names) {
    const file = path.join(dir, name);
    const token = tokens.get(ROW.exec(name)[1]);
    const replay = name === saved.event;
    const row = replay && saved.row ? saved.row : snapshot(file);
    if (!validRow(row)) {
      // Isolate malformed JSON, but do not mistake a read failure for corruption.
      fs.renameSync(file, path.join(dir, `bad-${process.pid}-${crypto.randomUUID()}.tmp`));
      continue;
    }
    if (token && !(replay && saved.row)) {
      const metrics = snapshot(path.join(dir, token));
      if (metrics?.tokenStatus) {
        for (const key of ['tokenizer', 'tokenStatus', 'rawTokens', 'outTokens', 'savedTokens']) row[key] = metrics[key];
      }
    }
    const line = JSON.stringify(row) + '\n';
    if (!replay || saved.legacy) totals = addRow(saved.legacy && replay ? saved.legacy : totals, row);
    const dest = replay ? replayOffset(statsFile, saved.offset, line) : size(statsFile);
    const offset = dest ?? saved.offset;
    const commit = { event: name, offset, end: offset + Buffer.byteLength(line) };
    // Commit point: redo this append, never count it again. If a legacy writer
    // moved the tail, publish the corrected offset before retrying the append.
    atomic(dir, checkpoint(paths), JSON.stringify({ totals, ...commit, row }));
    if (dest !== null) fs.appendFileSync(statsFile, line, { mode: 0o600 });
    atomic(dir, totalsFile, JSON.stringify({ ...totals, _commit: commit }));
    fs.unlinkSync(file);
    if (token) try { fs.unlinkSync(path.join(dir, token)); } catch {}
    rotate(statsFile, dir);
  }
}

export function flushStats(paths, addRow) {
  const dir = queueDir(paths);
  const start = performance.now();
  try {
    if (!isQueue(dir) || (!fs.readdirSync(dir).length && size(paths.statsFile) <= STATS_MAX_BYTES)) return;
    for (let pass = 0; ; pass++) {
      const unlock = tryLock(dir, 'lock');
      if (!unlock) return;
      try { drain(paths, dir, addRow); } finally { unlock(); }
      // Check *after* unlock: any later producer can acquire the lock for itself.
      // Give arrivals one last pass even when the first batch ran over budget.
      if (!pending(dir).names.length) return;
      if (pass && performance.now() - start >= 250) {
        setImmediate(() => flushStats(paths, addRow));
        return;
      }
    }
  } catch {
    // Fail open. A later reader or writer retries the published command.
  }
}
