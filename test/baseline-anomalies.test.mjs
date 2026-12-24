import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/config/loader.mjs';
import { createEngine } from '../src/core/engine.mjs';
import { extractLineTemplates, hashTemplate64, normalizeLineTemplate, resolvePrefixStateAt } from '../src/rules/line-template.mjs';
import { isInherentHighEntropyBucket, loadBaseline, makeBaselineKey, updateBaseline } from '../src/storage/baseline-store.mjs';

test('line-template normalizer collapses variables while preserving semantic status codes', () => {
  const a = normalizeLineTemplate('2026-12-24T10:01:02.123Z INFO gateway status=200 path=src/auth/login.ts id=550e8400-e29b-41d4-a716-446655440000 dur=14ms');
  const b = normalizeLineTemplate('2026-12-24T10:09:55.999Z INFO gateway status=200 path=src/cart/pay.ts id=123e4567-e89b-12d3-a456-426614174000 dur=98ms');
  const c = normalizeLineTemplate('2026-12-24T10:09:55.999Z INFO gateway status=503 path=src/cart/pay.ts id=123e4567-e89b-12d3-a456-426614174000 dur=98ms');

  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.equal(hashTemplate64(a), hashTemplate64(b));
  assert.notEqual(hashTemplate64(a), hashTemplate64(c));

  // Underscore-separated numbers collapse cleanly
  assert.equal(
    normalizeLineTemplate('= unchanged resource aws_s3_object.asset_12 (etag=412)'),
    normalizeLineTemplate('= unchanged resource aws_s3_object.asset_99 (etag=999)')
  );

  // Prefix-group state reconstruction across boundary
  const lines = [
    '[prefix (4 lines) | REJECTED record ]',
    '  #1: bad schema',
    '  #2: bad schema',
    '  #3: bad schema',
    '  #4: bad schema',
    'normal tail line'
  ];
  const st = resolvePrefixStateAt(lines, 2);
  assert.equal(st.initialPrefix, 'REJECTED record ');
  assert.equal(st.initialRemain, 3);
  const ex = extractLineTemplates(lines.slice(2), st);
  assert.equal(ex.reconstructed[0], 'REJECTED record #2: bad schema');
  assert.equal(ex.reconstructed[3], 'normal tail line');
});

test('baseline-store: privacy-only hashes, activation threshold, and high-entropy auto-disable', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold-bstore-'));
  try {
    const env = { ...process.env, OUTFOLD_HOME: path.join(tmp, 'home'), OUTFOLD_CONFIG_DIR: path.join(tmp, 'cfg') };
    assert.equal(isInherentHighEntropyBucket(makeBaselineKey({ cwd: '/p', cmd: 'git diff HEAD' })), true);
    assert.equal(isInherentHighEntropyBucket(makeBaselineKey({ cwd: '/p', cmd: 'rg foo src/' })), true);
    assert.equal(isInherentHighEntropyBucket(makeBaselineKey({ cwd: '/p', cmd: 'cargo test' })), false);

    const key = makeBaselineKey({ cwd: '/secret/children_db_project', cmd: 'verify-tool --secret=ghp_12345' });
    assert.equal(key.includes('children_db'), false);
    assert.equal(key.includes('ghp_12345'), false);

    const h1 = hashTemplate64('ok chunk #');
    const h2 = hashTemplate64('summary # passed');

    // Run 1 (exitCode=0): not yet active (< 2 okRuns)
    assert.equal(updateBaseline(key, [h1, h2], { exitCode: 0, env }), true);
    assert.equal(loadBaseline(key, env).active, false);

    // Non-zero exitCode never trains baseline
    const badHash = hashTemplate64('mismatch #');
    assert.equal(updateBaseline(key, [badHash], { exitCode: 1, env }), false);
    assert.equal(loadBaseline(key, env).knownCounts.has(badHash), false);

    // Run 2 (exitCode=0): now active
    assert.equal(updateBaseline(key, [h1, h2], { exitCode: 0, env }), true);
    const active = loadBaseline(key, env);
    assert.equal(active.active, true);
    assert.equal(active.okRuns, 2);
    assert.equal(active.knownCounts.get(h1), 2);

    // Privacy check on disk SQLite database
    const rawFile = fs.readFileSync(path.join(tmp, 'home', 'state', 'outfold.db'));
    assert.equal(rawFile.includes(Buffer.from('children_db')), false);
    assert.equal(rawFile.includes(Buffer.from('ghp_12345')), false);
    assert.equal(rawFile.includes(Buffer.from('ok chunk')), false);

    // Dynamic high-entropy command auto-disables itself after 3 unstable runs
    const dynKey = makeBaselineKey({ cwd: '/p', cmd: 'custom-random-dumper' });
    for (let r = 1; r <= 3; r++) {
      const batch = Array.from({ length: 40 }, (_, i) => hashTemplate64(`unique_${r}_${i}_${Math.imul(r, 997)}`));
      updateBaseline(dynKey, batch, { exitCode: 0, env });
    }
    const dynState = loadBaseline(dynKey, env);
    assert.equal(dynState.highEntropy, true);
    assert.equal(dynState.active, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('hybrid baseline-anomalies is enabled by default, respects rules.disabled, and passes edge-case guards', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold-hybrid-'));
  try {
    const env = { ...process.env, OUTFOLD_HOME: path.join(tmp, 'home'), OUTFOLD_CONFIG_DIR: path.join(tmp, 'cfg') };
    // Enabled by default without opt-in flag
    const cfg = loadConfig({ host: 'agy', env });
    const engine = createEngine(cfg, {
      homeDir: os.homedir(),
      loadBaseline: (key) => loadBaseline(key, env),
      updateBaseline: (key, hashes, opts) => updateBaseline(key, hashes, { ...opts, env })
    });

    // Sub-target isolation
    assert.notEqual(
      makeBaselineKey({ cwd: '/proj', cmd: 'npm run build' }),
      makeBaselineKey({ cwd: '/proj', cmd: 'npm run test' })
    );
    assert.notEqual(
      makeBaselineKey({ cwd: '/proj', cmd: 'npx vitest run' }),
      makeBaselineKey({ cwd: '/proj', cmd: 'npx tsc --noEmit' })
    );
    assert.notEqual(
      makeBaselineKey({ cwd: '/proj', cmd: 'python -m pytest' }),
      makeBaselineKey({ cwd: '/proj', cmd: 'python -m mypy' })
    );

    const cmd = 'sync-records --batch';
    const baselineKey = makeBaselineKey({ cwd: '/proj', cmd });
    const makeClean = (run) => {
      const arr = Array.from({ length: 320 }, (_, i) => `2026-12-24T10:0${run}:${String(i % 60).padStart(2, '0')}.000Z INFO worker processed row=${run * 1000 + i} dur=${10 + (i % 6)}ms`);
      arr.splice(120, 0, '=== Init TLS engine OpenSSL 3.2 ===', 'Loaded plugin: simd', 'Cache warmed');
      return arr;
    };

    // Train 2 clean runs (also inject a diagnostic ERROR on exitCode=0 to verify poisoning guard)
    for (let r = 1; r <= 2; r++) {
      const withDiag = [...makeClean(r)];
      withDiag.splice(160, 0, 'ERROR: transient socket reset');
      engine.process(withDiag.join('\n') + '\n', { cmd, persistRaw: false, baselineKey, exitCode: 0 });
    }
    const trained = loadBaseline(baselineKey, env);
    assert.equal(trained.active, true);
    assert.equal(trained.knownCounts.has(hashTemplate64(normalizeLineTemplate('ERROR: transient socket reset'))), false);

    // 1) Clean run #3 suppresses known banners (0 rare/novel noise)
    const clean3 = engine.process(makeClean(3).join('\n') + '\n', { cmd, persistRaw: false, baselineKey, exitCode: 0 });
    assert.equal(/^  [+*] L\d+:/m.test(clean3.text), false);

    // 2) Run #4 with 100%-failure middle slice (normal lines only in head/tail) surfaces full reconstructed line with (×N)
    const bad4 = [
      ...makeClean(4).slice(0, 95),
      ...Array.from({ length: 240 }, (_, k) => `REJECTED record #${k}: schema version 7 incompatible`),
      ...makeClean(4).slice(245)
    ];
    const fail4 = engine.process(bad4.join('\n') + '\n', { cmd, persistRaw: false, baselineKey, exitCode: 1 });
    assert.match(fail4.text, /^\s+\+ L\d+: REJECTED record #0: schema version 7 incompatible \(×\d+\)/m);

    // 3) Run #5 with total format drift suppresses novel spam
    const drift5 = Array.from({ length: 320 }, (_, i) => `V2-FORMAT | item=${i} | state=ok | elapsed=12ms`).join('\n') + '\n';
    const driftRes = engine.process(drift5, { cmd, persistRaw: false, baselineKey, exitCode: 0 });
    assert.equal(/^  \+ L\d+:/m.test(driftRes.text), false);

    // 4) Explicitly disabling baseline-anomalies via rules.disabled never writes baseline rows
    const tmpOff = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold-hybrid-off-'));
    try {
      const envOff = { ...process.env, OUTFOLD_HOME: path.join(tmpOff, 'home'), OUTFOLD_CONFIG_DIR: path.join(tmpOff, 'cfg') };
      const cfgOff = loadConfig({ host: 'agy', env: envOff });
      cfgOff.rules.disabled = ['baseline-anomalies'];
      const engOff = createEngine(cfgOff, {
        homeDir: os.homedir(),
        loadBaseline: (key) => loadBaseline(key, envOff),
        updateBaseline: (key, hashes, opts) => updateBaseline(key, hashes, { ...opts, env: envOff })
      });
      engOff.process(makeClean(1).join('\n') + '\n', { cmd, persistRaw: false, baselineKey, exitCode: 0 });
      assert.equal(fs.existsSync(path.join(tmpOff, 'home', 'state', 'outfold.db')), false);
    } finally {
      fs.rmSync(tmpOff, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
