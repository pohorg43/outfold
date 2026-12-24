import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnCaptured } from '../src/core/spawn-captured.mjs';
import { readRecentRows, readTotals } from '../src/storage/stats-store.mjs';

const worker = fileURLToPath(new URL('../src/metrics/worker.mjs', import.meta.url));
const cli = fileURLToPath(new URL('../bin/outfold.mjs', import.meta.url));
const legacy = `outfold-stat-${process.pid}-deadbeef.json`;
const payload = JSON.stringify({ rawChars: 11, outChars: 5, savedChars: 6, rawText: 'hello world', cleanedText: 'hello' });

function isolated(title, run) {
  test(title, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold-handoff-'));
    const env = { ...process.env, OUTFOLD_HOME: dir, TEMP: dir, TMP: dir, TMPDIR: dir };
    const start = (...args) => spawnSync(process.execPath, args, { env, timeout: 10000, encoding: 'utf8' });
    const write = (name, data = payload) => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, data, { mode: 0o600 });
      return file;
    };
    try { run({ dir, env, start, write, scratch: path.join(dir, 'outfold-jobs') }); }
    finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
}

isolated('an in-flight legacy handoff is claimed once and unlinked despite one EBUSY', ({ dir, start, write, scratch }) => {
  const file = write(legacy);
  const injected = path.join(dir, 'busy');
  const preload = write('busy.cjs', `
    const fs = require('node:fs'), unlink = fs.unlinkSync;
    fs.unlinkSync = file => {
      if (file.includes('outfold-stat-')) {
        fs.unlinkSync = unlink;
        fs.writeFileSync(${JSON.stringify(injected)}, file);
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      unlink(file);
    };`);
  const first = start('--require', preload, worker, file);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(path.dirname(fs.readFileSync(injected, 'utf8')), scratch);
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(fs.readdirSync(scratch), []);
  assert.equal(start(worker, file).status, 0);
  const dbBuf = fs.readFileSync(path.join(dir, 'state', 'outfold.db'));
  assert.equal(dbBuf.includes(Buffer.from('hello world')), false);
  const rows = readRecentRows(10, { ...process.env, OUTFOLD_HOME: dir });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].tokenStatus, 'exact');
  assert.equal(readTotals({ ...process.env, OUTFOLD_HOME: dir }).cmds, 1);
});

isolated('legacy worker leaves unrelated names, locations, content, modes and links alone', ({ dir, write, start }) => {
  fs.mkdirSync(path.join(dir, 'other'));
  const files = [write('notes.txt'), write(path.join('other', legacy)), write(legacy, '{"cmd":"test"}'),
    write('outfold-stat-12-00000012.json', '{')];
  if (process.getuid) {
    const link = path.join(dir, 'outfold-stat-12-00000014.json');
    fs.symlinkSync(files[0], link);
    const shared = write('outfold-stat-12-00000013.json');
    fs.chmodSync(shared, 0o644);
    files.push(shared, link);
  }
  for (const file of files) {
    const before = fs.readFileSync(file);
    assert.equal(start(worker, file).status, 0);
    assert.deepEqual(fs.readFileSync(file), before);
  }
  assert.ok(!fs.existsSync(path.join(dir, 'state', 'stats.jsonl')));
});

isolated('invalid job files are neither claimed nor removed', ({ write, start, dir }) => {
  for (const [name, data] of [['notes.txt', 'notes'], ['bad.json', '{'], ['empty.json', '{}'], ['not-a-command.json', '{"cmd":3}']]) {
    const file = write(name, data);
    assert.equal(start(cli, '_exec-job', file).status, 1);
    assert.equal(fs.readFileSync(file, 'utf8'), data);
  }
  assert.deepEqual(fs.readdirSync(dir).filter(name => name.endsWith('.running')), []);
});

isolated('a replaced capture name cannot supply output or authorize removal', ({ env, scratch }) => {
  const capture = spawnCaptured('unused', [], { env }, true, (_bin, _args, { stdio }) => {
    if (stdio[1] === 'pipe') throw Object.assign(new Error('denied'), { code: 'EPERM', syscall: 'spawn' });
    fs.writeSync(stdio[1], 'original');
    return {};
  });
  const file = path.join(scratch, fs.readdirSync(scratch)[0]);
  fs.renameSync(file, file + '.moved');
  fs.writeFileSync(file, 'replaced');
  assert.equal(capture.readOutput().toString(), 'original');
  capture.cleanup();
  assert.equal(fs.readFileSync(file, 'utf8'), 'replaced');
});