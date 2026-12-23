import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { syncSharedRuntime } from '../src/adapters/runtime.mjs';
import { cmdDoctor, VERSION } from '../src/cli/commands.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const CAPTURE = 'src/core/spawn-captured.mjs';
const RUNNER = 'src/core/runner.mjs';
const TOKENIZER = 'src/metrics/vendor/gpt-tokenizer/cjs/encoding/cl100k_base.js';

function sandbox(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold delivery-'));
  const env = {
    HOME: dir, USERPROFILE: dir, TMPDIR: dir, TMP: dir, TEMP: dir, PATH: '', RTK_BIN: '',
    OUTFOLD_HOME: path.join(dir, 'outfold'), OUTFOLD_CONFIG_DIR: path.join(dir, 'config'),
    OUTFOLD_NO_PROJECT_CONFIG: '1'
  };
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot;
  const runtime = path.join(env.OUTFOLD_HOME, 'runtime');
  try {
    run(env, runtime, path.join(runtime, 'runtime-manifest.json'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function delivery(doc) {
  const check = doc.checks.find((c) => c.name === 'runtime');
  assert.equal(doc.ok, check.ok);
  return check;
}

function installedDoctor(env, runtime, status) {
  const cli = path.join(runtime, 'bin', 'outfold.mjs');
  const res = spawnSync(process.execPath, [cli, 'doctor', '--json'], { cwd: runtime, env, encoding: 'utf8' });
  assert.equal(res.status, status, res.error?.message || res.stderr || res.stdout);
  return delivery(JSON.parse(res.stdout));
}

test('doctor and dry-run never create a runtime; a fresh install agrees with the source and its saved reference', () => {
  sandbox((env, runtime) => {
    syncSharedRuntime(ROOT, { env, dryRun: true });
    const absent = delivery(cmdDoctor(env));
    assert.equal(absent.ok, false);
    assert.equal(absent.installed, null);
    assert.equal(fs.existsSync(env.OUTFOLD_HOME), false);

    syncSharedRuntime(ROOT, { env });
    const source = delivery(cmdDoctor(env));
    assert.equal(source.ok, true, source.detail);
    assert.equal(source.reference, 'source');
    assert.equal(source.expected.version, VERSION);
    assert.match(source.expected.id, /^[a-f0-9]{64}$/);
    assert.deepEqual(source.installed, source.expected);
    const self = installedDoctor(env, runtime, 0);
    assert.equal(self.reference, 'manifest');
    assert.deepEqual(self.expected, source.expected);
    assert.deepEqual(self.installed, source.installed);
    assert.equal(fs.existsSync(env.OUTFOLD_CONFIG_DIR), false);
  });
});

test('same-version drift: installed doctor starts without spawn-captured and names missing, changed and extra files', () => {
  sandbox((env, runtime, manifest) => {
    syncSharedRuntime(ROOT, { env });
    const saved = fs.readFileSync(manifest, 'utf8');
    fs.unlinkSync(path.join(runtime, CAPTURE));
    fs.unlinkSync(path.join(runtime, TOKENIZER));
    fs.appendFileSync(path.join(runtime, RUNNER), '\n// stale runner\n');
    fs.writeFileSync(path.join(runtime, 'src/extra.mjs'), '');
    syncSharedRuntime(runtime, { env }); // Re-running init from inside the runtime must not re-baseline it.

    const source = delivery(cmdDoctor(env));
    const self = installedDoctor(env, runtime, 1);
    for (const check of [source, self]) {
      assert.equal(check.ok, false);
      assert.equal(check.installed.version, check.expected.version);
      assert.notEqual(check.installed.id, check.expected.id);
      assert.deepEqual(check.missing, [CAPTURE, TOKENIZER]);
      assert.deepEqual(check.changed, [RUNNER]);
      assert.deepEqual(check.unexpected, ['src/extra.mjs']);
      assert.ok(check.detail.includes(CAPTURE) && check.detail.includes(RUNNER));
    }
    assert.deepEqual(self.expected, source.expected);
    assert.deepEqual(self.installed, source.installed);
    assert.equal(fs.readFileSync(manifest, 'utf8'), saved);
    assert.equal(fs.existsSync(path.join(runtime, CAPTURE)), false);
  });
});

test('installed doctor reports version drift and never substitutes the live tree for a missing or invalid reference', () => {
  sandbox((env, runtime, manifest) => {
    syncSharedRuntime(ROOT, { env });
    const saved = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    fs.writeFileSync(path.join(runtime, 'package.json'), JSON.stringify({ version: '0.0.1' }));
    const drift = installedDoctor(env, runtime, 1);
    assert.equal(drift.expected.version, VERSION);
    assert.equal(drift.installed.version, '0.0.1');
    assert.deepEqual(drift.changed, ['package.json']);

    fs.unlinkSync(manifest);
    const legacy = installedDoctor(env, runtime, 1);
    assert.equal(legacy.manifest, 'missing');
    assert.equal(legacy.reference, null);
    assert.equal(legacy.expected, null);
    assert.deepEqual(legacy.installed, drift.installed);
    assert.equal(fs.existsSync(manifest), false);
    assert.deepEqual(delivery(cmdDoctor(env)).changed, ['package.json']);

    saved.files['src/../../unrelated'] = saved.files[RUNNER];
    fs.writeFileSync(manifest, JSON.stringify(saved));
    const invalid = installedDoctor(env, runtime, 1);
    assert.equal(invalid.manifest, 'invalid');
    assert.equal(invalid.expected, null);
    assert.ok(!invalid.detail.includes('unrelated'));
  });
});
