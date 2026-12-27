import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, loadConfigReport, saveGlobalConfig } from '../src/config/loader.mjs';

const bin = fileURLToPath(new URL('../bin/outfold.mjs', import.meta.url));

const limits = options => loadConfigReport(options).effectiveLimits;

function sandbox(global, project, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold limits-'));
  const cwd = path.join(dir, 'child');
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(SystemRoot|windir|LD_LIBRARY_PATH|LD_PRELOAD)$/i.test(k))),
    HOME: dir, USERPROFILE: dir, TMPDIR: dir, TEMP: dir, TMP: dir, PATH: dir, RTK_BIN: '',
    OUTFOLD_HOME: path.join(dir, 'home'), OUTFOLD_CONFIG_DIR: dir, OUTFOLD_RAW_CACHE_DIR: path.join(dir, 'raw'),
    OUTFOLD_NO_PROJECT_CONFIG: '1', OUTFOLD_RTK: '0', OUTFOLD_SYNC_TOKENIZER: '1'
  };
  try {
    fs.mkdirSync(cwd);
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(global));
    fs.writeFileSync(path.join(dir, '.outfold.json'), JSON.stringify(project));
    run({ env, cwd });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('a global 75 lines loses to all seven host presets; saving equal values makes them explicit', () => {
  sandbox({ budgets: { maxLines: 75 } }, { budgets: { maxLines: 55 } }, options => {
    const { budgets } = limits(options);
    const lines = { cli: 75, agy: 220, opencode: 400, pi: 400, claude: 300, dsh: 400, codex: 300, hermes: 400 };
    assert.deepEqual(Object.keys(budgets).sort(), Object.keys(lines).sort());
    for (const [host, value] of Object.entries(lines)) {
      assert.deepEqual(budgets[host].maxLines, { value, source: host === 'cli' ? 'global' : 'host-preset' });
      assert.equal(budgets[host].maxChars.source, host === 'cli' ? 'default' : 'host-preset');
      const cfg = loadConfig({ ...options, host });
      assert.equal(budgets[host].maxChars.value, cfg.budgets.maxChars);
      assert.equal(value, cfg.budgets.maxLines);
      assert.ok(!('effectiveLimits' in cfg));
    }
    saveGlobalConfig({}, options);
    const saved = limits(options);
    assert.deepEqual(saved.budgets.cli.maxLines, { value: 400, source: 'global' });
    assert.deepEqual(saved.budgets.agy.maxLines, { value: 220, source: 'global.host' });
  });
});

test('each key retains its layer and scope, including hosts.cli and shared raw-cache and anomaly limits', () => {
  const global = {
    budgets: { maxLines: 75 }, rawCache: { maxFiles: 30, maxMb: 3, skipSecrets: false },
    hosts: { agy: { budgets: { maxLines: 85, maxChars: 8000 } }, cli: { budgets: { maxChars: 24000 } } }
  };
  const project = {
    budgets: { maxLines: 400, maxChars: 13000 }, rawCache: { maxMb: 50, singleMaxMb: 6, ttlHours: 0 }, anomalies: { maxRare: 99 },
    hosts: { agy: { budgets: { maxLines: 220 }, rawCache: { maxFiles: 1 } }, pi: { budgets: null } }
  };
  sandbox(global, project, ({ cwd, env }) => {
    const options = { cwd, env: { ...env, OUTFOLD_NO_PROJECT_CONFIG: '0' } };
    const { budgets, rawCache, anomalies } = limits(options);
    assert.deepEqual(budgets.cli.maxLines, { value: 400, source: 'project' });
    assert.deepEqual(budgets.cli.maxChars, { value: 24000, source: 'global.host' });
    assert.deepEqual(budgets.agy.maxLines, { value: 220, source: 'project.host' });
    assert.deepEqual(budgets.agy.maxChars, { value: 8000, source: 'global.host' });
    assert.deepEqual(budgets.pi.maxLines, budgets.cli.maxLines);
    assert.deepEqual(anomalies.maxRare, { value: 20, source: 'project' });
    assert.deepEqual(rawCache, {
      enabled: { value: true, source: 'default' }, skipSecrets: { value: false, source: 'global' },
      maxFiles: { value: 30, source: 'global' }, maxMb: { value: 50, source: 'project' },
      singleMaxMb: { value: 6, source: 'project' }, ttlHours: { value: 0, source: 'project' },
      fileCapMb: { value: 6, source: 'project', limitedBy: 'singleMaxMb' }
    });
  });
});

test('the per-file ceiling tracks both normalized raw-cache limits and the winning layer', () => {
  sandbox({ rawCache: { maxMb: 1, singleMaxMb: 2 } }, { rawCache: { maxMb: 10 } }, ({ env, cwd }) => {
    const { rawCache } = limits({ env, cwd });
    assert.deepEqual(rawCache.fileCapMb, { value: 1, source: 'global', limitedBy: 'maxMb' });
    assert.deepEqual(rawCache.singleMaxMb, { value: 2, source: 'global' });
    const local = limits({ env: { ...env, OUTFOLD_NO_PROJECT_CONFIG: '0' }, cwd });
    assert.deepEqual(local.rawCache.fileCapMb, { value: 2, source: 'global', limitedBy: 'singleMaxMb' });
  });
});

test('invalid settings fall back, file values clamp, accepted env values truncate without a ceiling', () => {
  const global = {
    budgets: { maxLines: 2, maxChars: 999999 }, hosts: { agy: { budgets: { maxLines: 'bad' } } },
    rawCache: { enabled: 'false', maxMb: 'bad', maxFiles: 0 }
  };
  sandbox(global, {}, ({ cwd, env }) => {
    const invalid = { ...env, OUTFOLD_MAX_LINES: '19.9', OUTFOLD_MAX_CHARS: 'NaN', OUTFOLD_RAW_CACHE: '?' };
    const { budgets, rawCache, ignored } = limits({ env: invalid, cwd });
    assert.deepEqual(budgets.agy.maxLines, { value: 400, source: 'default' });
    assert.deepEqual(budgets.cli.maxLines, { value: 20, source: 'global' });
    assert.deepEqual(budgets.cli.maxChars, { value: 500000, source: 'global' });
    assert.deepEqual(rawCache.enabled, { value: true, source: 'default' });
    assert.deepEqual(rawCache.maxMb, { value: 50, source: 'default' });
    assert.deepEqual(rawCache.maxFiles, { value: 1, source: 'global' });
    assert.ok(ignored.includes('global.hosts.agy.budgets.maxLines') && ignored.includes('env.OUTFOLD_MAX_LINES'));
    const valid = { ...env, OUTFOLD_MAX_LINES: '400', OUTFOLD_MAX_CHARS: '700001.9', OUTFOLD_RAW_CACHE: 'off' };
    const report = limits({ env: valid, cwd });
    for (const host of Object.values(report.budgets)) {
      assert.deepEqual(host.maxLines, { value: 400, source: 'env' });
      assert.deepEqual(host.maxChars, { value: 700001, source: 'env' });
    }
    assert.deepEqual(report.rawCache.enabled, { value: false, source: 'env' });
    assert.deepEqual(report.anomalies.maxChars, { value: 1600, source: 'default' });
  });
});

test('invalid object coercion in a host limit does not break diagnostics for any host', () => {
  const bad = { toString: 'PRIVATE_value' };
  sandbox({}, { hosts: { agy: { budgets: { maxLines: bad } } } }, ({ env, cwd }) => {
    const options = { cwd, env: { ...env, OUTFOLD_NO_PROJECT_CONFIG: '0' } };
    const report = limits(options);
    assert.deepEqual(report.budgets.agy.maxLines, { value: 400, source: 'default' });
    assert.deepEqual(report.budgets.codex.maxLines, { value: 300, source: 'host-preset' });
    assert.equal(loadConfig({ ...options, host: 'agy' }).budgets.maxLines, 400);
    assert.deepEqual(report.ignored, ['project.hosts.agy.budgets.maxLines']);
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE_/);
  });
});

test('a malformed project is ignored without disclosing it; a disabled project is never diagnosed', () => {
  sandbox({ budgets: { maxLines: 75 } }, {}, ({ cwd, env }) => {
    fs.writeFileSync(path.join(cwd, '.outfold.json'), '{PRIVATE_broken');
    assert.deepEqual(limits({ cwd, env }).ignored, []);
    const report = limits({ cwd, env: { ...env, OUTFOLD_NO_PROJECT_CONFIG: '0' } });
    assert.deepEqual(report.ignored, ['project']);
    assert.deepEqual(report.budgets.cli.maxLines, { value: 75, source: 'global' });
  });
});

test('config limits and doctor agree in both formats without echoing settings, directories or unknown hosts', () => {
  const global = {
    patterns: { error: ['PRIVATE_pattern'] }, hosts: { PRIVATE_name: { budgets: { maxLines: 42 } } },
    rawCache: { dir: 'PRIVATE_dir', maxMb: 'PRIVATE_value' }
  };
  sandbox(global, {}, ({ cwd, env }) => {
    function cli(...args) {
      const result = spawnSync(process.execPath, [bin, ...args], {
        cwd, env: { ...env, OUTFOLD_MAX_LINES: 'PRIVATE_env', OUTFOLD_RAW_CACHE_DIR: 'PRIVATE_cache' }, encoding: 'utf8'
      });
      assert.equal(result.status, args[0] === 'doctor' ? 1 : 0, result.error?.message || result.stderr);
      assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE_/);
      return result.stdout;
    }
    const json = JSON.parse(cli('config', 'limits', '--json'));
    const doctor = JSON.parse(cli('doctor', '--json'));
    assert.equal(doctor.ok, false); // No installed runtime in this sandbox.
    assert.deepEqual(doctor.effectiveLimits, json);
    const text = cli('config', 'limits');
    assert.match(text, /agy\s+maxChars=9200 \[host-preset\].*maxLines=220/);
    assert.match(text, /maxMb=50 \[default\]/);
    assert.match(text, /Ignored invalid setting: env.OUTFOLD_MAX_LINES/);
    assert.ok(cli('doctor').includes(text));
    assert.equal(fs.existsSync(env.OUTFOLD_HOME), false);
  });
});
