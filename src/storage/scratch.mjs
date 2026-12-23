/** Opportunistic cleanup for the private hand-off directory, never for the system temp root. */
import fs from 'node:fs';
import path from 'node:path';
import { canSweep, processGone } from './dir-lock.mjs';
import { resolveRuntimePaths } from '../config/paths.mjs';

const DAY = 24 * 60 * 60 * 1000;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const PID = '([1-9][0-9]{0,9})';
const LEGACY_JOB = new RegExp(`^j-${PID}-[0-9a-f]{8}\\.json$`);
const HANDOFF = new RegExp(`^(?:j|outfold-stat)-${PID}-${UUID}\\.json(?:\\.${PID}\\.${UUID}\\.running)?$`);
const CAPTURE = new RegExp(`^outfold-capture-${PID}-${UUID}\\.tmp$`);

function owned(st, forbiddenMode) {
  return !process.getuid || (st.uid === process.getuid() && !(st.mode & forbiddenMode));
}

export function sameHandoff(st, original) {
  return st.isFile() && st.nlink === 1 && owned(st, 0) && st.dev === original.dev && st.ino === original.ino;
}

// Validate before moving an arbitrary input. Only the winner of the rename
// may use the decoded job/result; losers never start a command or count a row.
export function claimJson(file, claimed, valid, legacyStat = false) {
  const st = fs.lstatSync(file);
  if (!sameHandoff(st, st) || (legacyStat && !owned(st, 0o077))) return;
  const matches = current => sameHandoff(current, st) && current.size === st.size && current.mtimeMs === st.mtimeMs;
  let data;
  const fd = fs.openSync(file, 'r');
  try {
    if (!matches(fs.fstatSync(fd))) return;
    data = JSON.parse(fs.readFileSync(fd, 'utf8'));
  } finally { fs.closeSync(fd); }
  if (!valid(data) || !matches(fs.lstatSync(file))) return;
  fs.renameSync(file, claimed);
  if (!matches(fs.lstatSync(claimed))) return;
  try { fs.unlinkSync(claimed); } catch (err) {
    if (legacyStat && ['EBUSY', 'EPERM', 'EACCES'].includes(err.code)) {
      try { if (matches(fs.lstatSync(claimed))) fs.unlinkSync(claimed); } catch {}
    }
  }
  return data;
}

function staleFile(dir, name, cutoff) {
  const legacy = LEGACY_JOB.exec(name);
  const handoff = HANDOFF.exec(name);
  // Once claimed, the reader owns the file, not the original (often short-lived) hook.
  const pid = handoff?.[2] || handoff?.[1] || legacy?.[1] || CAPTURE.exec(name)?.[1];
  if (!pid) return;
  const file = path.join(dir, name);
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.nlink !== 1 || !owned(st, 0o077) || st.mtimeMs >= cutoff || !processGone(Number(pid))) return;

  // Older jobs have only an eight-hex nonce. Don't remove arbitrary JSON with a similar name.
  if (legacy) {
    if (st.size > 64 * 1024) return;
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof data?.cmd !== 'string' || typeof data.originalCmd !== 'string' || typeof data.host !== 'string') return;
  }
  const current = fs.lstatSync(file);
  if (current.dev !== st.dev || current.ino !== st.ino || current.ctimeMs !== st.ctimeMs || current.mtimeMs !== st.mtimeMs) return;
  fs.unlinkSync(file);
}

function prepare(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(dir);
    if (!st.isDirectory()) throw new Error('Unsafe outfold temporary directory');
    return owned(st, 0o022) && (!process.getuid || (st.mode & 0o300) === 0o300);
  } catch (err) {
    if (process.getuid && ['EACCES', 'EPERM'].includes(err.code)) return false;
    throw err;
  }
}

let cursor = process.pid;
export function scratchDir(env = process.env) {
  let { jobsDir } = resolveRuntimePaths(env);
  // Never change permissions on an old group-writable or another user's directory.
  if (!prepare(jobsDir)) {
    jobsDir += `-${process.getuid()}`;
    if (!prepare(jobsDir)) throw new Error('Unsafe outfold temporary directory');
  }
  try {
    if (!canSweep(jobsDir)) return jobsDir;
    const cutoff = Date.now() - DAY;
    // List names only in our own directory. Rotate the bounded metadata/cleanup
    // window so persistent live jobs cannot permanently hide abandoned ones.
    const names = fs.readdirSync(jobsDir);
    for (let i = 0; i < Math.min(names.length, 64); i++) {
      const name = names[cursor++ % names.length];
      try { staleFile(jobsDir, name, cutoff); } catch {} // Concurrent claim, removal or busy file.
    }
  } catch {}
  return jobsDir;
}