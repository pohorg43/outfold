import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { scratchDir } from '../src/storage/scratch.mjs';
import { buildWrappedCommand } from '../src/core/runner.mjs';
import { spawnCaptured } from '../src/core/spawn-captured.mjs';

const old = new Date(Date.now() - 48 * 3600 * 1000);
const job = JSON.stringify({ cmd: 'example', originalCmd: 'example', host: 'cli', windowsShell: 'auto' });
const stat = JSON.stringify({ rawChars: 5, rawText: 'hello', cleanedText: 'hi' });
const capture = pid => `outfold-capture-${pid}-${randomUUID()}.tmp`;
const dead = process.pid === 900001 ? 900002 : 900001;
const win = process.platform === 'win32';
const wrap = () => buildWrappedCommand('git status', { config: { mode: 'smart' }, outerShell: win ? 'cmd' : 'sh' });

function fixture(fn) {
  return () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold-scratch-'));
    const dir = path.join(root, 'outfold-jobs');
    const tmpdir = os.tmpdir, homedir = os.homedir, kill = process.kill;
    const signals = [];
    try {
      os.tmpdir = os.homedir = () => root;
      process.kill = (pid, signal) => {
        signals.push([pid, signal]);
        if (pid === dead) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
        if (pid === 900003) throw Object.assign(new Error('denied'), { code: 'EPERM' });
        return true;
      };
      const write = (name, data = job, time = old, folder = dir) => {
        const file = path.join(folder, name);
        fs.writeFileSync(file, data, { flag: 'wx', mode: 0o600 });
        fs.utimesSync(file, time, time);
        return file;
      };
      fn({ root, dir, write, signals });
      assert.ok(signals.every(([pid, signal]) => pid > 0 && pid <= 0x7fffffff && signal === 0));
    } finally {
      process.kill = kill;
      os.tmpdir = tmpdir;
      os.homedir = homedir;
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
}

test('a new wrapper removes abandoned handoffs and captures, never a live owner or foreign file', fixture(({ root, dir, write }) => {
  assert.equal(scratchDir(), dir);
  const name = `j-${dead}-${randomUUID()}.json`;
  const payload = `outfold-stat-${dead}-${randomUUID()}.json`;
  const removed = [
    write(name), write(`${name}.${dead}.${randomUUID()}.running`),
    write(capture(dead), 'bytes'), write(payload, stat), write(`j-${dead}-cafebeef.json`),
    write(`outfold-stat-${dead}-${randomUUID()}.json`, JSON.stringify({ rawText: 'x'.repeat(1100000) }))
  ];
  const keep = [
    write(`j-${process.pid}-deadbeef.json`), write(capture(900003)), write(capture(900004)),
    write(`${name}.900004.${randomUUID()}.running`), write(`${name}.${randomUUID()}.running`),
    write(capture(dead), 'fresh', new Date()), write(capture(dead), 'future', new Date(Date.now() + 86400000)),
    write(`j-${dead}-12341234.json`, '{}'), write(`j-${dead}-12341235.json`, 'invalid'),
    write(`outfold-stat-${dead}-00000002.json`, job), write(`${name}.bak`), write('notes.txt'),
    write(`outfold-capture-${randomUUID()}.tmp`), write(capture(0)), write(capture(4294967295)),
    write(capture(dead), 'outside', old, root), write(payload, stat, old, root)
  ];
  const folder = path.join(dir, capture(dead));
  fs.mkdirSync(folder);
  keep.push(write(name, job, old, folder));
  assert.ok(wrap().rewritten);
  for (const file of removed) assert.equal(fs.existsSync(file), false, file);
  for (const file of keep) assert.equal(fs.existsSync(file), true, file);
  const created = fs.readdirSync(dir).find(x => x.startsWith(`j-${process.pid}-`) && x !== `j-${process.pid}-deadbeef.json`);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, created))).cmd, 'git status');
}));

test('capture fallback sweeps the same directory and its own pending output stays readable', fixture(({ dir, write }) => {
  scratchDir();
  const abandoned = write(capture(dead));
  const active = spawnCaptured('unused', [], {}, true, (_bin, _args, opts) => {
    if (opts.stdio[1] === 'pipe') throw Object.assign(new Error('denied'), { code: 'EPERM', syscall: 'spawn' });
    fs.writeSync(opts.stdio[1], 'still here');
    return {};
  });
  assert.ok(!fs.existsSync(abandoned));
  const entries = fs.readdirSync(dir);
  assert.equal(entries.length, 1);
  assert.ok(entries[0].startsWith(`outfold-capture-${process.pid}-`));
  fs.utimesSync(path.join(dir, entries[0]), old, old);
  scratchDir();
  assert.equal(active.readOutput().toString(), 'still here');
  assert.deepEqual(fs.readdirSync(dir), []);
}));

test('no link traversal or deletion of hardlinks and non-private files', { skip: win }, fixture(({ root, dir, write }) => {
  scratchDir();
  const target = write('ordinary', 'safe', old, root);
  const sym = path.join(dir, capture(dead));
  fs.symlinkSync(target, sym);
  const shared = write(capture(dead));
  fs.chmodSync(shared, 0o644);
  // Android may deny link(2) even on our own files. Inject the metadata instead.
  const linked = write(capture(dead)), foreign = write(capture(dead));
  const lstat = fs.lstatSync;
  try {
    fs.lstatSync = (file, ...args) => {
      const st = lstat(file, ...args);
      if (file === linked) st.nlink = 2;
      if (file === foreign) st.uid++;
      return st;
    };
    scratchDir();
  } finally { fs.lstatSync = lstat; }
  assert.ok(fs.lstatSync(sym).isSymbolicLink());
  for (const f of [shared, linked, foreign]) assert.ok(fs.existsSync(f), f);
  assert.equal(fs.readFileSync(target, 'utf8'), 'safe');
}));

test('an explicit temporary environment never sweeps the parent scratch directory', fixture(({ root, write }) => {
  scratchDir();
  const original = write(capture(dead));
  const other = path.join(root, 'child');
  const env = { TMPDIR: other, TMP: other, TEMP: other };
  const result = buildWrappedCommand('git status', { env: { ...process.env, ...env },
    config: { mode: 'smart' }, outerShell: win ? 'cmd' : 'sh' });
  assert.ok(result.rewritten);
  assert.equal(fs.readdirSync(path.join(other, 'outfold-jobs')).filter(f => f.startsWith('j-')).length, 1);
  assert.ok(fs.existsSync(original));
}));

test('a redirected handoff directory is not written or swept', fixture(({ root, dir, write }) => {
  const target = path.join(root, 'other');
  fs.mkdirSync(target, { mode: 0o700 });
  const file = write(capture(dead), 'safe', old, target);
  fs.symlinkSync(target, dir, win ? 'junction' : 'dir');
  assert.equal(wrap().rewritten, null);
  assert.deepEqual(fs.readdirSync(target), [path.basename(file)]);
}));

test('a sweep is bounded; a failed directory scan never prevents a new job', fixture(({ dir, write }) => {
  scratchDir();
  for (let i = 0; i < 80; i++) write(capture(dead), 'stale');
  scratchDir();
  const left = fs.readdirSync(dir).length;
  assert.ok(left >= 16 && left < 80);
  const open = fs.readdirSync;
  try {
    fs.readdirSync = () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); };
    assert.ok(wrap().rewritten);
  } finally { fs.readdirSync = open; }
  assert.equal(fs.readdirSync(dir).length, left + 1);
}));

test('a later sweep reaches stale entries behind a full window of live ones', fixture(({ write }) => {
  scratchDir();
  const names = Array.from({ length: 64 }, () => path.basename(write(capture(process.pid))));
  const stale = write(capture(dead));
  names.push(path.basename(stale));
  const list = fs.readdirSync;
  try {
    fs.readdirSync = () => names;
    scratchDir();
    scratchDir();
  } finally { fs.readdirSync = list; }
  assert.equal(fs.existsSync(stale), false);
}));

test('a legacy group-writable directory is neither swept nor chmodded; the emitted job uses the fallback', { skip: win }, fixture(({ dir, write }) => {
  fs.mkdirSync(dir);
  fs.chmodSync(dir, 0o775);
  const untouched = write(capture(dead));
  const result = wrap();
  const fallback = `${dir}-${process.getuid()}`;
  assert.ok(fs.existsSync(untouched));
  assert.equal(fs.lstatSync(dir).mode & 0o777, 0o775);
  const [file] = fs.readdirSync(fallback);
  assert.match(file, /^j-/);
  assert.ok(result.rewritten.includes(path.join(fallback, file)));
}));

test('a read-only legacy directory is not changed or swept; use the private fallback', { skip: win }, fixture(({ dir, write }) => {
  fs.mkdirSync(dir, { mode: 0o700 });
  const oldFile = write(capture(dead));
  fs.chmodSync(dir, 0o500);
  try {
    const fallback = `${dir}-${process.getuid()}`;
    const result = wrap();
    assert.ok(result.rewritten.includes(fallback));
    assert.equal(fs.statSync(dir).mode & 0o777, 0o500);
    assert.ok(fs.existsSync(oldFile));
    assert.equal(fs.statSync(fallback).mode & 0o077, 0);
  } finally { fs.chmodSync(dir, 0o700); }
}));

test('without UID metadata, a shared temporary directory outside the profile is never swept', fixture(({ root, write }) => {
  scratchDir();
  const oldFile = write(capture(dead));
  const profile = path.join(root, 'profile');
  fs.mkdirSync(profile);
  const getuid = process.getuid;
  try {
    process.getuid = undefined;
    os.homedir = () => profile;
    scratchDir();
    assert.ok(fs.existsSync(oldFile));
  } finally {
    if (getuid) process.getuid = getuid;
    else delete process.getuid;
  }
}));