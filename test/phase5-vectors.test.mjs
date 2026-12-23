import test from 'node:test';
import assert from 'node:assert/strict';
import { createEngine } from '../src/core/engine.mjs';
import { DEFAULT_CONFIG } from '../src/config/schema.mjs';

const mk = (mode = 'smart') => createEngine({ ...DEFAULT_CONFIG, mode, rawCache: { enabled: false } });

function assertIdempotent(engine, input, ctx = {}) {
  const r1 = engine.process(input, ctx);
  const r2 = engine.process(r1.text, ctx);
  assert.equal(r2.text, r1.text, 'must be idempotent');
  return r1;
}

test('package managers: pip, poetry, uv, bun, npm deprecated & yarn peer warnings fold while preserving errors', () => {
  const eng = mk();

  const pip = [
    ...Array.from({ length: 12 }, (_, i) => `Collecting pkg-${i + 1}==1.0.0\n  Using cached pkg_${i + 1}-1.0.0-py3-none-any.whl (12 kB)`),
    'ERROR: Could not find a version for missing-core==0.0.1'
  ].join('\n') + '\n';
  const rPip = assertIdempotent(eng, pip);
  assert.ok(rPip.rules.includes('pip-satisfied'));
  assert.ok(rPip.text.includes('ERROR: Could not find a version for missing-core==0.0.1'));
  assert.ok(rPip.text.length < pip.length * 0.35);

  const poetry = [
    ...Array.from({ length: 10 }, (_, i) => `  - Installing pkg-${i + 1} (1.2.0)`),
    'SolverProblemError for broken-dep==2.0'
  ].join('\n') + '\n';
  const rPoetry = assertIdempotent(eng, poetry);
  assert.ok(rPoetry.rules.includes('pip-satisfied'));
  assert.ok(rPoetry.text.includes('SolverProblemError for broken-dep==2.0'));

  const uv = [
    ...Array.from({ length: 12 }, (_, i) => ` + dep-${i + 1}==1.3.0`),
    '× No solution found for missing==9.9.9'
  ].join('\n') + '\n';
  const rUv = assertIdempotent(eng, uv);
  assert.ok(rUv.rules.includes('pip-satisfied'));
  assert.ok(rUv.text.includes('No solution found for missing==9.9.9'));

  const bun = [
    'bun install v1.1.0',
    ...Array.from({ length: 12 }, (_, i) => `+ @app/mod-${i + 1}@1.0.${i}`),
    '12 packages installed [120.00ms]'
  ].join('\n') + '\n';
  const rBun = assertIdempotent(eng, bun);
  assert.ok(rBun.rules.includes('pip-satisfied'));
  assert.ok(rBun.text.includes('12 packages installed'));

  const npm = [
    ...Array.from({ length: 8 }, (_, i) => `npm warn deprecated legacy-${i + 1}@0.9.0: No longer supported`),
    'npm error ERESOLVE unable to resolve dependency tree'
  ].join('\n') + '\n';
  const rNpm = assertIdempotent(eng, npm);
  assert.ok(rNpm.rules.includes('pip-satisfied'));
  assert.ok(rNpm.text.includes('npm error ERESOLVE'));

  const yarn = [
    'yarn install v1.22.22',
    ...Array.from({ length: 8 }, (_, i) => `warning "ws-${i + 1} > ui@1.0.0" has unmet peer dependency "react@^18".`),
    'Done in 2.10s.'
  ].join('\n') + '\n';
  const rYarn = assertIdempotent(eng, yarn);
  assert.ok(rYarn.rules.includes('pip-satisfied'));
  assert.ok(rYarn.text.includes('Done in 2.10s.'));
});

test('builds & tests: Maven passing classes, Docker BuildKit apt noise in failed steps, and Vite/Next asset walls', () => {
  const eng = mk();

  const maven = [
    ...Array.from({ length: 10 }, (_, i) => `[INFO] Tests run: 5, Failures: 0, Errors: 0, Skipped: 0, Time elapsed: 0.02 s - in org.acme.Unit${i + 1}Test`),
    '[INFO] Tests run: 3, Failures: 1, Errors: 0, Skipped: 0, Time elapsed: 0.04 s - in org.acme.PriceTest',
    '[ERROR]   PriceTest.round:37 expected:<2> but was:<3>',
    '[INFO] BUILD FAILURE'
  ].join('\n') + '\n';
  const rMvn = assertIdempotent(eng, maven);
  assert.ok(rMvn.rules.includes('test-runners'));
  assert.ok(rMvn.text.includes('10 test classes passed (50 tests'));
  assert.ok(rMvn.text.includes('Failures: 1'));
  assert.ok(rMvn.text.includes('PriceTest.round:37'));

  const bk = [
    ...Array.from({ length: 12 }, (_, i) => `#7 ${i + 1}.1 Get:${i + 1} http://deb.example.org/stable main amd64 pkg${i + 1} 1.0 [50 kB]`),
    '#7 ERROR: process "/bin/sh -c apt-get install" did not complete successfully: exit code: 100'
  ].join('\n') + '\n';
  const rBk = assertIdempotent(eng, bk);
  assert.ok(rBk.rules.includes('docker-buildkit'));
  assert.ok(rBk.text.includes('#7 ERROR:'));

  // Vite asset list must NOT be corrupted by grep-group (`feature-1-a7cb3e.js`)
  const vite = [
    ...Array.from({ length: 12 }, (_, i) => `dist/assets/feature-${i + 1}-a7cb3e.js   ${i + 1}.20 kB │ gzip: 0.5 kB`),
    'ERROR in ./src/views/Chart.tsx',
    "Module not found: Can't resolve './axis'"
  ].join('\n') + '\n';
  const rVite = assertIdempotent(eng, vite);
  assert.ok(rVite.rules.includes('build-progress'));
  assert.ok(!rVite.rules.includes('grep-group'));
  assert.ok(rVite.text.includes('dist/assets/feature-1-a7cb3e.js'));
  assert.ok(rVite.text.includes('ERROR in ./src/views/Chart.tsx'));

  const next = [
    ...Array.from({ length: 12 }, (_, i) => `├ ○ /catalog/item-${i + 1}              3.21 kB        129 kB`),
    'Failed to compile.'
  ].join('\n') + '\n';
  const rNext = assertIdempotent(eng, next);
  assert.ok(rNext.rules.includes('build-progress'));
  assert.ok(rNext.text.includes('Failed to compile.'));
});

test('space tables (lossless): kubectl pods & top hoist const/default columns and highlight anomalies', () => {
  const pods = [
    'NAME                       READY   STATUS             RESTARTS   AGE   IP             NODE',
    ...Array.from({ length: 12 }, (_, i) =>
      i === 5
        ? `web-59c9c5996c-00006       0/1     CrashLoopBackOff   5          3h    10.0.2.6       node-4`
        : `web-59c9c5996c-0000${i + 1}       1/1     Running            0          3h    10.0.2.${i + 1}       node-4`
    )
  ].join('\n') + '\n';

  for (const mode of ['lossless', 'smart']) {
    const r = assertIdempotent(mk(mode), pods);
    assert.ok(r.rules.includes('ascii-table'), mode);
    assert.ok(r.text.includes('const: AGE=3h, NODE=node-4'));
    assert.ok(r.text.includes('default: READY=1/1, STATUS=Running, RESTARTS=0'));
    assert.ok(r.text.includes('! READY=0/1 STATUS=CrashLoopBackOff RESTARTS=5'));
    assert.ok(r.text.includes('10.0.2.1') && r.text.includes('10.0.2.12'));
  }
});

test('linter & compiler diagnostics group repeated messages losslessly across ESLint, Ruff, Go & Windows tsc', () => {
  const eng = mk();

  const eslint = [
    ...Array.from({ length: 6 }, (_, i) => `/work/app/src/views/view${i + 1}.tsx\n  8:7  warning  'test' is defined but never used  no-unused-vars`),
    '✖ 6 problems (0 errors, 6 warnings)'
  ].join('\n') + '\n';
  const rEs = assertIdempotent(eng, eslint);
  assert.ok(rEs.rules.includes('compiler-diag'));
  assert.ok(rEs.text.includes('[diag ×6]'));
  for (let i = 1; i <= 6; i++) assert.ok(rEs.text.includes(`view${i}.tsx:8:7`));

  const ruff = Array.from({ length: 6 }, (_, i) => `src/${i + 1}.py:11:5: F841 Local variable 'temp' is assigned to but never used`).join('\n') + '\n';
  const rRuff = assertIdempotent(eng, ruff);
  assert.ok(rRuff.rules.includes('compiler-diag'));
  for (let i = 1; i <= 6; i++) assert.ok(rRuff.text.includes(`src/${i}.py:11:5`));

  const goBuild = Array.from({ length: 6 }, (_, i) => `# example.org/repo/pkg/p${i + 1}\npkg/p${i + 1}/http.go:17:8: undefined: Serve`).join('\n') + '\n';
  const rGo = assertIdempotent(eng, goBuild);
  assert.ok(rGo.rules.includes('compiler-diag'));
  for (let i = 1; i <= 6; i++) assert.ok(rGo.text.includes(`pkg/p${i}/http.go:17:8`));

  // Windows path with spaces preserves `(line,col)` syntax
  const tsc = Array.from({ length: 6 }, (_, i) =>
    `C:\\Program Files\\My App\\dir${i + 1}\\item${i + 1}.ts(15,9): error TS2322: Type 'string' is not assignable to type 'number'.`
  ).join('\n') + '\n';
  const rTsc = assertIdempotent(eng, tsc);
  assert.ok(rTsc.rules.includes('compiler-diag'));
  for (let i = 1; i <= 6; i++) assert.ok(rTsc.text.includes(`item${i}.ts(15,9)`));
});

test('CI tab-prefixed ISO logs, Windows extended/UNC paths, cross-query batch dedup & single-item JSON wrapper arrays', () => {
  const eng = mk();

  // GitHub Actions log
  const ghLog = Array.from({ length: 8 }, (_, i) =>
    `windows-latest (Node 22)\tRun npm test\t2026-12-19T12:07:16.${5400000 + i}Z AssertionError line ${i + 1}`
  ).join('\n') + '\n';
  const rGh = assertIdempotent(eng, ghLog);
  assert.ok(rGh.rules.includes('iso-log-hdr'));
  assert.ok(rGh.text.includes('[iso-log ci job=windows-latest (Node 22) | step=Run npm test | date=2026-12-19T12:07Z]'));
  assert.ok(rGh.text.includes('AssertionError line 8'));

  // Windows extended path (`\\?\C:\...`)
  const extPaths = Array.from({ length: 6 }, (_, i) =>
    `\\\\?\\C:\\Users\\Dev\\Workspace\\Project\\src\\module${i + 1}.ts:10: const x = ${i};`
  ).join('\n') + '\n';
  const rExt = assertIdempotent(eng, extPaths);
  assert.ok(rExt.rules.includes('path-prefix'));
  assert.ok(rExt.text.includes('$P\\module6.ts:10:'));

  // Cross-query duplicate line hit in batch_search
  const dupLine = "import { CATEGORIES, OPT_IN_RULES, DEFAULT_RULE_COUNT } from '../src/core/registry.mjs';";
  const batch = [
    '## Query 1 [text] DEFAULT_RULE_COUNT',
    'test/rules.test.mjs',
    `4: ${dupLine}`,
    '12: assert.equal(DEFAULT_RULE_COUNT, 67);',
    '',
    '## Query 2 [text] OPT_IN_RULES',
    'test/rules.test.mjs',
    `4: ${dupLine}`,
    '13: assert.equal(OPT_IN_RULES.length, 3);'
  ].join('\n') + '\n';
  const rBatch = assertIdempotent(eng, batch);
  assert.ok(rBatch.rules.includes('search-compact'));
  assert.ok(rBatch.text.includes('4: (= see Q1)'));

  // Single-element wrapper array containing a homogeneous array (`jobs[0].steps`)
  const ghJobs = JSON.stringify({
    status: 'in_progress',
    jobs: [{
      name: 'Build & Test',
      status: 'in_progress',
      steps: Array.from({ length: 8 }, (_, i) => ({
        number: i + 1,
        name: `Step ${i + 1}`,
        status: i < 6 ? 'completed' : 'pending',
        conclusion: i < 6 ? 'success' : ''
      }))
    }]
  });
  const rJson = assertIdempotent(eng, ghJobs);
  assert.ok(rJson.rules.includes('json-table'));
  assert.ok(rJson.text.includes('JSON.jobs.0.steps -> TSV: 8 rows'));
  assert.ok(rJson.text.includes('Step 8'));
});
