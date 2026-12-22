import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { spawnCaptured } from '../src/core/spawn-captured.mjs';

const denied = () => Object.assign(new Error('spawn EPERM'), { code: 'EPERM', syscall: 'spawn' });

test('Codex fallback captures both streams, preserves exit status and removes the file', async () => {
  let attempts = 0;
  const start = (bin, args, options) => {
    if (++attempts === 1) {
      assert.deepEqual(options.stdio, ['inherit', 'pipe', 'pipe']);
      throw denied();
    }
    assert.equal(options.stdio[1], options.stdio[2]);
    return spawn(bin, args, options);
  };
  const script = "const fs = require('fs'); fs.writeSync(1, 'one'); fs.writeSync(2, 'two'); process.exitCode = 7";
  const { child, readOutput } = spawnCaptured(process.execPath, ['-e', script], {}, true, start);
  const [code] = await once(child, 'close');
  assert.equal(readOutput().toString(), 'onetwo');
  assert.equal(code, 7);
  assert.equal(attempts, 2);
  assert.throws(readOutput, { code: 'ENOENT' });
});

test('other hosts and unrelated errors never retry', () => {
  for (const [enabled, error] of [
    [false, denied()],
    [true, Object.assign(denied(), { code: 'ENOENT' })],
    [true, Object.assign(denied(), { syscall: 'open' })]
  ]) {
    let attempts = 0;
    assert.throws(() => spawnCaptured('unused', [], {}, enabled, () => {
      attempts++;
      throw error;
    }), error);
    assert.equal(attempts, 1);
  }
});

test('a failed fallback closes the file descriptor and propagates the error', () => {
  let fd;
  const start = (_bin, _args, { stdio }) => {
    if (stdio[1] === 'pipe') throw denied();
    fd = stdio[1];
    throw new Error('second spawn failed');
  };
  assert.throws(() => spawnCaptured('unused', [], {}, true, start), /second spawn failed/);
  assert.throws(() => fs.fstatSync(fd), { code: 'EBADF' });
});
