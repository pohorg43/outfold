/** A local interprocess mutex. A live holder is never timed out or replaced. */
import { mkdirSync, lstatSync, readdirSync, realpathSync, renameSync, rmdirSync, unlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const OWNER = /^([1-9]\d{0,9})-[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/;

export function processGone(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff || pid === process.pid) return false;
  try { process.kill(pid, 0); } catch (err) { return err.code === 'ESRCH'; }
  return false; // Alive, inaccessible or reused: leave it alone.
}

function removeEmpty(dir) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try { rmdirSync(dir); return true; } catch (err) {
      if (!['EBUSY', 'EPERM', 'EACCES'].includes(err.code)) return err.code === 'ENOENT';
    }
  }
  return false;
}

function release(dir, owner, holder = false) {
  // A competing reaper can only remove this exact marker, never a successor's.
  if (owner) {
    const marker = path.join(dir, owner);
    if (!removeEmpty(marker) && holder) {
      // A busy marker must not keep a long-running hook's lock forever.
      // Retire just our UUID, never rename the shared lock itself.
      const retired = `${dir}.${owner}`;
      try { renameSync(marker, retired); removeEmpty(retired); } catch {}
    }
  }
  removeEmpty(dir); // never recursive; a successor always has its own marker
}

// On systems without UID checks, never sweep shared TEMP outside the profile.
export function canSweep(dir) {
  const st = lstatSync(dir);
  if (!st.isDirectory()) return false;
  if (process.getuid) return st.uid === process.getuid() && !(st.mode & 0o022);
  const rel = path.relative(realpathSync(os.homedir()), realpathSync(dir));
  return rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

let cursor = process.pid;
// Only called under the corresponding directory lock. The caller knows its
// own staging names and which token results are still referenced by a row.
export function cleanAbandoned(dir, names, lockName, ownerOf) {
  if (!canSweep(dir)) return;
  const cutoff = Date.now() - 86400000;
  for (let i = 0; i < Math.min(names.length, 64); i++) {
    const name = names[cursor++ % names.length];
    const marker = name.startsWith(`${lockName}.`) && OWNER.exec(name.slice(lockName.length + 1));
    try {
      const pid = marker ? Number(marker[1]) : ownerOf(name);
      if (!pid) continue;
      const file = path.join(dir, name);
      const st = lstatSync(file);
      if (st.mtimeMs >= cutoff || (process.getuid && (st.uid !== process.getuid() || st.mode & 0o077))) continue;
      if (!processGone(pid)) continue;
      if (marker && st.isDirectory()) {
        const entries = readdirSync(file);
        if (!entries.length || (entries.length === 1 && entries[0] === marker[0])) release(file, marker[0]);
      } else if (!marker && st.isFile() && st.nlink === 1) {
        const current = lstatSync(file);
        if (current.dev === st.dev && current.ino === st.ino && current.ctimeMs === st.ctimeMs) unlinkSync(file);
      }
    } catch {} // A failed cleanup must not prevent the current operation.
  }
}

// Publish a *non-empty* directory in one rename. No empty-owner window,
// hard links or clock-based lock stealing. Callers decide whether to retry.
export function tryLock(dir, name) {
  const lock = path.join(dir, name);
  const stat = lstatSync(lock, { throwIfNoEntry: false });
  if (stat) {
    if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid())) return;
    let entries;
    try { entries = readdirSync(lock); } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    if (entries) {
      const [previous] = entries;
      if (entries.length > 1 || (previous && !processGone(Number(OWNER.exec(previous)?.[1])))) return;
      release(lock, previous);
    }
  }
  const owner = `${process.pid}-${randomUUID()}`;
  const candidate = `${lock}.${owner}`;
  mkdirSync(candidate, { mode: 0o700 });
  try {
    mkdirSync(path.join(candidate, owner), { mode: 0o700 });
    renameSync(candidate, lock);
    return () => release(lock, owner, true);
  } catch (err) {
    release(candidate, owner);
    if (!['EEXIST', 'ENOTEMPTY', 'EACCES', 'EPERM', 'EBUSY'].includes(err.code)) throw err;
  }
}