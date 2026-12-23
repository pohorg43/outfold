import test from 'node:test';
import assert from 'node:assert/strict';
import buffer from 'node:buffer';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isBinaryBuffer } from '../src/core/classify.mjs';

const BIN = fileURLToPath(new URL('../bin/outfold.mjs', import.meta.url));
const win = process.platform === 'win32';
// Preserve byte streams via cmd.exe on Windows. POSIX exec exposes the child's signal.
const testNode = win ? '"%OUTFOLD_TEST_NODE%"' : 'exec "$OUTFOLD_TEST_NODE"';
const echo = 'process.stdin.pipe(process.stdout)';
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('OUTFOLD_')));

function environment(dir, mode) {
  return {
    ...baseEnv,
    OUTFOLD_TEST_NODE: process.execPath,
    OUTFOLD_HOME: dir,
    OUTFOLD_CONFIG_DIR: dir,
    OUTFOLD_NO_PROJECT_CONFIG: '1',
    OUTFOLD_RAW_CACHE: '0',
    OUTFOLD_RTK: '0',
    OUTFOLD_SYNC_TOKENIZER: '1',
    OUTFOLD_MODE: mode
  };
}

async function checkCli(action, input, {
  mode = 'smart', script = echo, expected = input, status = 0, slow = false, closePipe = false
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold-runner-'));
  try {
    const cmd = `${testNode} -e "${script}"`;
    const job = path.join(dir, 'job.json');
    const args = [BIN, action];
    if (action === 'filter') args.push('--mode', mode);
    if (action === 'run') args.push('--', cmd);
    if (action === '_exec-job') {
      fs.writeFileSync(job, JSON.stringify({ cmd }));
      args.push(job);
    }

    const child = spawn(process.execPath, args, { env: environment(dir, mode) });
    const done = once(child, 'close');
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    if (closePipe) child.stdout.destroy();
    child.stdin.end(input);
    const chunks = [];
    if (!closePipe) {
      for await (const chunk of child.stdout) {
        chunks.push(chunk);
        if (slow) await delay(2);
      }
    }
    const [code, signal] = await done;
    assert.equal(stderr, '');
    assert.equal(signal, null);
    assert.equal(code, status);
    if (action === '_exec-job') assert.equal(fs.existsSync(job), false);
    if (!closePipe) {
      const output = Buffer.concat(chunks);
      assert.equal(output.length, expected.length);
      assert.ok(output.equals(expected), 'stdout bytes differ');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const largeText = Buffer.alloc(1024 * 1024, 'abcdefghij');
const largeBinary = Buffer.alloc(1024 * 1024, Buffer.from([0, 0xff, 1, 2, 3]));
// Existing spill markers keep the text path independent of folding/budget settings.
const largeSpill = Buffer.from('Full output saved: log.txt\n' + '🧪'.repeat(256 * 1024));
for (const action of ['filter', 'run', '_exec-job']) {
  test(`${action}: slow reader receives every byte in off mode`, () =>
    checkCli(action, largeText, { mode: 'off', slow: true }));
  test(`${action}: slow reader receives every binary byte`, () =>
    checkCli(action, largeBinary, { slow: true }));
  test(`${action}: slow reader receives the complete UTF-8 text result`, () =>
    checkCli(action, largeSpill, { slow: true }));
}

test('filter: a closed output pipe is quiet', () =>
  checkCli('filter', largeText, { mode: 'off', closePipe: true }));

test('run: a closed output pipe preserves the child exit code', () =>
  checkCli('run', largeBinary, { script: `${echo}; process.exitCode = 7`, status: 7, closePipe: true }));

test('filter: a non-pipe stdout error is reported', { skip: win }, () => {
  const fd = fs.openSync(os.devNull, 'r');
  try {
    const res = spawnSync(process.execPath, [BIN, 'filter', '--mode', 'off'], {
      input: 'cannot write', stdio: ['pipe', fd, 'pipe'], env: environment(os.devNull, 'off')
    });
    assert.equal(res.status, 1);
    assert.match(res.stderr.toString(), /EBADF/);
  } finally {
    fs.closeSync(fd);
  }
});

test('run: ordinary exit 7 survives text filtering', () =>
  checkCli('run', Buffer.from('\x1b[32mready\x1b[0m\n'), {
    script: `${echo}; process.exitCode = 7`, status: 7, expected: Buffer.from('ready\n')
  }));

test('run: failed detached metrics spawn cannot override exit 7 or leave a payload', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold-no-worker-'));
  try {
    const env = { ...environment(dir, 'smart'), OUTFOLD_SYNC_TOKENIZER: '0', TMPDIR: dir, TMP: dir, TEMP: dir };
    // The command uses the real Node binary. Only the detached worker gets ENOENT.
    const cli = new URL('../bin/outfold.mjs', import.meta.url);
    const start = `process.execPath = ${JSON.stringify(path.join(dir, 'missing'))}; import(${JSON.stringify(cli.href)})`;
    const cmd = `${testNode} -e "${echo}; process.exitCode = 7"`;
    const result = spawnSync(process.execPath, ['-e', start, BIN, 'run', '--', cmd], {
      env, input: '\x1b[32mready\x1b[0m\n'
    });
    assert.equal(result.status, 7, result.stderr.toString());
    assert.equal(result.stdout.toString(), 'ready\n');
    assert.deepEqual(fs.readdirSync(dir).filter(f => f.startsWith('outfold-stat-')), []);
    const scratch = path.join(dir, 'outfold-jobs');
    assert.deepEqual(fs.readdirSync(scratch).filter(f => f.startsWith('outfold-stat-')), []);
    const state = path.join(dir, 'state');
    const rows = fs.readFileSync(path.join(state, 'stats.jsonl'), 'utf8').trim().split('\n');
    assert.deepEqual(rows.map(line => JSON.parse(line).tokenStatus), ['skipped']);
    assert.equal(JSON.parse(fs.readFileSync(path.join(state, 'totals.json'), 'utf8')).cmds, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

for (const mode of ['smart', 'off']) {
  test(`run: POSIX SIGTERM yields 143 after ${mode} output`, { skip: win }, () =>
    checkCli('run', '', {
      mode, status: 143, expected: Buffer.from('ready\n'),
      script: "process.stdout.write('ready\\n', () => process.kill(process.pid, 'SIGTERM'))"
    }));
}

const late = Buffer.from('\x1b[31mwarning\x1b[0m\n' + 'x'.repeat(8192));
for (const action of ['filter', 'run']) {
  for (const [label, bytes] of [
    ['CP866', Buffer.from('8fe0a8a2a5e20d0a', 'hex')],
    ['CP1251', Buffer.from('cff0e8e2e5f20d0a', 'hex')],
    ['UTF-16 BOM without NUL', Buffer.from('fffe604f7d59', 'hex')],
    ['truncated UTF-8 after valid text', Buffer.concat([late, Buffer.from([0xe2, 0x82])])],
    ['NUL beyond the sample', Buffer.concat([late, Buffer.from([0])])],
    ['UTF-8 BOM', Buffer.from('\uFEFFПривет 🧪\n')]
  ]) {
    test(`${action}: preserves ${label} byte-for-byte`, () => checkCli(action, bytes));
  }
  test(`${action}: valid UTF-8 including literal U+FFFD is still filtered`, () =>
    checkCli(action, Buffer.from('\x1b[32mПривет � 🧪\x1b[0m\n'), { expected: Buffer.from('Привет � 🧪\n') }));
}

function checkUtf8Boundaries() {
  for (const offset of [0, 1, 2, 3]) {
    const prefix = Buffer.alloc(65536 - offset, 0x61);
    assert.equal(isBinaryBuffer(Buffer.concat([prefix, Buffer.from('🧪�')])), false);
    for (const hex of ['80', 'c080', 'eda080', 'f4908080', 'f09fa7']) {
      assert.equal(isBinaryBuffer(Buffer.concat([prefix, Buffer.from(hex, 'hex')])), true, hex);
    }
  }
}

test('UTF-8 checks span boundaries and reject malformed scalars', checkUtf8Boundaries);

test('UTF-8 checks also work without the native validator on early Node 18', () => {
  const native = buffer.isUtf8;
  if (!native) return checkUtf8Boundaries();
  try {
    buffer.isUtf8 = undefined;
    checkUtf8Boundaries();
  } finally {
    buffer.isUtf8 = native;
  }
});
