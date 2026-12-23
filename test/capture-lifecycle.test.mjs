import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnCaptured, waitForCapture } from '../src/core/spawn-captured.mjs';

const denied = () => Object.assign(new Error('spawn EPERM'), { code: 'EPERM', syscall: 'spawn' });

function fileCapture(start) {
  return spawnCaptured('unused', [], {}, true, (_bin, _args, options) => {
    if (options.stdio[1] === 'pipe') throw denied();
    return start(options);
  });
}

// Inject a single removal failure only during the synchronous operation under test.
function failUnlink(code, check) {
  const unlink = fs.unlinkSync;
  const state = { calls: 0 };
  fs.unlinkSync = (file) => {
    if (!path.basename(file).startsWith('outfold-capture-')) return unlink(file);
    state.file = file;
    if (++state.calls === 1) throw Object.assign(new Error(code), { code });
    return unlink(file);
  };
  try {
    check(state);
    assert.ok(state.file, 'expected capture cleanup');
  } finally {
    fs.unlinkSync = unlink;
    if (state.file) fs.rmSync(state.file, { force: true });
  }
}

test('ordinary exit 1 keeps both pipes without assuming their relative order', async () => {
  const script = "process.stdout.write('out\\n'); process.stderr.write('err\\n'); process.exitCode = 1";
  const capture = spawnCaptured(process.execPath, ['-e', script], {}, true);
  assert.deepEqual(await waitForCapture(capture), { code: 1, signal: null });
  assert.deepEqual(capture.readOutput().toString().split('\n').sort(), ['', 'err', 'out']);
  capture.cleanup();
});

test('inherited stdio needs no cleanup and preserves the close signal', async () => {
  const child = new EventEmitter();
  const done = waitForCapture({ child });
  child.emit('exit', 0, null);
  child.emit('close', null, 'SIGTERM');
  assert.deepEqual(await done, { code: null, signal: 'SIGTERM' });
});

test('async EPERM rejects before close; late close cannot retry, read or clean twice', async () => {
  let starts = 0, reads = 0, cleanups = 0;
  const capture = spawnCaptured('unused', [], {}, true, () => {
    starts++;
    return Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
  });
  const done = waitForCapture({
    child: capture.child,
    readOutput() { reads++; },
    cleanup() { cleanups++; capture.cleanup(); throw new Error('secondary'); }
  });
  const error = denied();
  capture.child.emit('error', error);
  await assert.rejects(done, (err) => err === error);
  assert.equal(cleanups, 1);
  capture.child.emit('close', 0, null);
  assert.deepEqual({ starts, reads, cleanups }, { starts: 1, reads: 0, cleanups: 1 });
});

test('missing fallback binary rejects with ENOENT and removes its capture', async () => {
  const missing = path.join(os.tmpdir(), `missing-${randomUUID()}`);
  const open = fs.openSync;
  let file, capture;
  try {
    fs.openSync = (name, ...args) => {
      if (path.basename(name).startsWith('outfold-capture-')) file = name;
      return open(name, ...args);
    };
    capture = fileCapture((options) => spawn(missing, [], options));
  } finally {
    fs.openSync = open;
  }
  const closed = new Promise((resolve) => capture.child.once('close', resolve));
  await assert.rejects(waitForCapture(capture), { code: 'ENOENT' });
  await closed;
  assert.ok(file);
  assert.equal(fs.existsSync(file), false);
});

test('EBUSY preserves output; subsequent cleanup retries only the unlink', () => {
  failUnlink('EBUSY', (state) => {
    let fd;
    const capture = fileCapture(({ stdio }) => {
      fd = stdio[1];
      fs.writeSync(fd, 'success');
      return {};
    });
    assert.throws(() => fs.fstatSync(fd), { code: 'EBADF' });
    assert.equal(capture.readOutput().toString(), 'success');
    assert.throws(capture.readOutput, { code: 'ENOENT' });
    assert.equal(state.calls, 1);
    capture.cleanup();
    capture.cleanup();
    assert.equal(state.calls, 2);
    assert.equal(fs.existsSync(state.file), false);
  });
});

test('fd close and unlink failures cannot replace the second spawn error', () => {
  const error = Object.assign(new Error('second spawn'), { code: 'ENOENT' });
  failUnlink('EBUSY', () => {
    const close = fs.closeSync;
    try {
      fs.closeSync = (fd) => {
        close(fd);
        throw Object.assign(new Error('close failed'), { code: 'EIO' });
      };
      assert.throws(() => fileCapture(() => { throw error; }), (err) => err === error);
    } finally {
      fs.closeSync = close;
    }
  });
});

test('failed read still cleans up and keeps the original error over unlink EPERM', () => {
  failUnlink('EPERM', () => {
    const capture = fileCapture(() => ({}));
    const error = Object.assign(new Error('read failed'), { code: 'EIO' });
    const read = fs.readFileSync;
    try {
      fs.readFileSync = () => { throw error; };
      assert.throws(capture.readOutput, (err) => err === error);
    } finally {
      fs.readFileSync = read;
    }
    assert.throws(capture.readOutput, { code: 'ENOENT' });
  });
});
