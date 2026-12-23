import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../bin/outfold.mjs', import.meta.url));
const win = process.platform === 'win32';

function runTest(name, body, options = {}) {
  test(name, options, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold argv '));
    try {
      const env = {
        ...process.env, OUTFOLD_HOME: dir, OUTFOLD_CONFIG_DIR: dir,
        PATH: [path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
        OUTFOLD_NO_PROJECT_CONFIG: '1', OUTFOLD_RTK: '0', OUTFOLD_RAW_CACHE: '0',
        OUTFOLD_MODE: 'smart', OUTFOLD_SYNC_TOKENIZER: '1'
      };
      const cli = (...args) => spawnSync(process.execPath, [bin, ...args], {
        cwd: dir, env, encoding: 'utf8', timeout: 15000
      });
      await body({ cli, dir, env });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

runTest('run sends exact argv to the program, including empty strings and child flags', ({ cli }) => {
  const args = ['', 'a b', '   padded  ', '"quoted"', "it's", 'C:\\two words\\', '$HOME', '%PATH%',
    '>', '<%s>', '&', '|', '!', 'a\nb', '--host', 'not-an-outfold-host', '--argv', '--', '🧪'];
  const r = cli('run', '--host', 'cli', '--', process.execPath, '-e',
    'process.stdout.write(JSON.stringify(process.argv.slice(1))); process.exitCode = 7', '--', ...args);
  assert.equal(r.status, 7, r.stderr || r.stdout);
  assert.deepEqual(JSON.parse(r.stdout), args);
});

runTest('run does not reinterpret argv as shell operators or fall back to a shell on failure', ({ cli, dir }) => {
  const r = cli('run', '--', process.execPath, '-e', 'console.log(42)', '>', 'result.txt');
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.equal(r.stdout.trim(), '42');
  assert.equal(fs.existsSync(path.join(dir, 'result.txt')), false);
  const missing = cli('run', '--argv', '--', 'missing executable', 'argument');
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /ENOENT/);
  assert.equal(missing.stderr.trim().split('\n').length, 1);
});

runTest('run preserves shell strings and supports --argv for a single path with spaces', ({ cli, dir }) => {
  assert.equal(cli('run', '--', 'exit 7').status, 7);
  assert.equal(cli('run', '--').status, 2);
  assert.equal(cli('run', '--argv', '--', '').status, 2);
  if (win) return;
  const program = path.join(dir, 'one program');
  fs.writeFileSync(program, '#!/bin/sh\nprintf "one program"\n', { mode: 0o700 });
  const r = cli('run', '--argv', '--', program);
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.equal(r.stdout, 'one program');
  const here = cli('run', '--', "cat <<'END'\n$HOME ; literal\nEND\n");
  assert.equal(here.status, 0, here.stderr);
  assert.equal(here.stdout, '$HOME ; literal\n');
});

runTest('run preserves program arguments without a separator in the legacy string form', ({ cli }) => {
  const r = cli('run', 'node', '--version');
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.equal(r.stdout.trim(), process.version);
});

runTest('a recognised stream inherits stdout and stderr instead of merging and folding', ({ cli, dir }) => {
  // A finite stand-in: never start a real follower in the tests.
  const program = path.join(dir, 'tail');
  fs.writeFileSync(program, '#!/bin/sh\nprintf "stdout\\n"\nprintf "stderr\\n" >&2\nexit 7\n', { mode: 0o700 });
  const r = cli('run', '--', program, '-f', 'file');
  assert.equal(r.status, 7, r.stderr || r.stdout);
  assert.equal(r.stdout, 'stdout\n');
  assert.equal(r.stderr, 'stderr\n');
}, { skip: win });

runTest('argv filtering preserves nonzero exit and emits stdout and stderr content', ({ cli }) => {
  const script = "process.stdout.write('out\\n'); process.stderr.write('err\\n'); process.exitCode = 9";
  const result = cli('run', '--', process.execPath, '-e', script);
  assert.equal(result.status, 9, result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/).sort(), ['err', 'out']);
});

runTest('a job can be consumed once even if removal fails after the claim', async ({ cli, dir, env }) => {
  const job = path.join(dir, 'one.json');
  const { execJobFile } = await import('../src/core/runner.mjs');
  fs.writeFileSync(job, JSON.stringify({ cmd: 'exit 7' }));
  const unlink = fs.unlinkSync;
  const busy = [];
  try {
    fs.unlinkSync = file => {
      if (path.dirname(file) !== dir) return unlink(file);
      busy.push(file);
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    };
    assert.equal(await execJobFile(job, { ...env, OUTFOLD_MODE: 'off' }), 7);
    assert.equal(fs.existsSync(job), false);
    assert.equal(busy.length, 1);
  } finally {
    fs.unlinkSync = unlink;
  }
  const retry = cli('_exec-job', job);
  assert.equal(retry.status, 1);
  assert.match(retry.stderr, /missing job file/);
});

runTest('a pending job does nothing until claimed; concurrent consumers run it exactly once', async ({ dir, env }) => {
  const file = path.join(dir, 'one.json');
  const calls = path.join(dir, 'calls');
  fs.writeFileSync(path.join(dir, 'record.mjs'),
    "import fs from 'node:fs'; fs.appendFileSync('calls', 'x'); process.exitCode = 7;\n");
  fs.writeFileSync(file, JSON.stringify({ cmd: 'node record.mjs', windowsShell: 'cmd' }));
  assert.equal(fs.existsSync(calls), false);
  const consume = () => {
    const child = spawn(process.execPath, [bin, '_exec-job', file], {
      cwd: dir, env, stdio: 'ignore', timeout: 15000
    });
    return once(child, 'close').then(([code]) => code);
  };
  assert.deepEqual((await Promise.all([consume(), consume()])).sort(), [1, 7]);
  assert.equal(fs.readFileSync(calls, 'utf8'), 'x');
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(fs.readdirSync(dir).filter(f => f.endsWith('.running')), []);
});
