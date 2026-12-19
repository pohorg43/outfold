import test from 'node:test';
import assert from 'node:assert/strict';
import { createEngine } from '../src/core/engine.mjs';
import { normalizeConfig } from '../src/config/schema.mjs';

const pad = (fn, n, start = 0) => Array.from({ length: n }, (_, i) => fn(start + i));
const bury = (head, filler, reason, tail = []) => [...head, ...filler, ...reason, ...filler, ...tail].join('\n') + '\n';

/**
 * Original failure-preservation contract suite for `outfold`.
 * Every case embeds real diagnostic failure text in the middle of verbose output
 * (where naive head+tail truncation or overly aggressive folding would drop it).
 * Every critical substring MUST survive in both `smart` and `lossless` modes.
 */
const FAILURE_CASES = [
  {
    name: 'cargo build buried E0308 type mismatch',
    cmd: 'cargo build',
    output: bury(
      [],
      pad((i) => `   Compiling crate_mod_${i} v0.1.${i} (/workspace/crates/m${i})`, 45),
      [
        'error[E0308]: mismatched types',
        '  --> src/parser/expr.rs:142:18',
        '   |',
        '142|     let count: u64 = raw_token;',
        '   |                ---   ^^^^^^^^^ expected `u64`, found `&str`'
      ],
      ['error: could not compile `core_engine` (lib) due to 1 previous error']
    ),
    critical: ['E0308', 'src/parser/expr.rs:142:18', 'expected `u64`, found `&str`']
  },
  {
    name: 'cargo nextest buried FAIL with panic stderr',
    cmd: 'cargo nextest run',
    output: bury(
      ['    Starting 120 tests across 8 binaries'],
      pad((i) => `        PASS [  0.014s] (${String(i + 1).padStart(3)}/120) app::tests::case_ok_${i}`, 25),
      [
        '        FAIL [  0.029s] ( 26/120) app::config::tests::rejects_empty_dsn',
        '── stderr ───',
        "thread 'config::tests::rejects_empty_dsn' panicked at src/config.rs:88:9:",
        'DATABASE_URL must not be blank'
      ],
      ['     Summary [  3.120s] 120 tests run: 119 passed, 1 failed']
    ),
    critical: ['FAIL', 'rejects_empty_dsn', 'src/config.rs:88:9', 'DATABASE_URL must not be blank']
  },
  {
    name: 'pytest buried AssertionError amidst passed tests',
    cmd: 'pytest -v',
    output: bury(
      ['============================= test session starts =============================='],
      pad((i) => `tests/unit/test_service_${i}.py::test_valid_case_${i} PASSED`, 35),
      [
        'tests/unit/test_billing.py::test_refund_idempotency FAILED',
        'E       AssertionError: duplicate charge 9900 != 0',
        'tests/unit/test_billing.py:74: AssertionError'
      ],
      ['========================= 1 failed, 70 passed in 2.41s =========================']
    ),
    critical: ['test_refund_idempotency FAILED', 'duplicate charge 9900 != 0', 'test_billing.py:74']
  },
  {
    name: 'node --test buried failure between passing suites',
    cmd: 'node --test',
    output: bury(
      [],
      pad((i) => `✔ suite_ok_${i} (1.234ms)`, 30),
      [
        '✖ rejects expired JWT token (4.100ms)',
        '  AssertionError [ERR_ASSERTION]: Expected 401, got 200',
        '      at test/auth.test.mjs:51:12'
      ],
      ['ℹ tests 61', 'ℹ pass 60', 'ℹ fail 1', 'ℹ duration_ms 412.5']
    ),
    critical: ['rejects expired JWT token', 'Expected 401, got 200', 'test/auth.test.mjs:51:12']
  },
  {
    name: 'go test -v buried FAIL between passing packages',
    cmd: 'go test -v ./...',
    output: bury(
      [],
      pad((i) => `=== RUN   TestWorker_${i}\n--- PASS: TestWorker_${i} (0.00s)`, 20),
      [
        '=== RUN   TestDeadlockRecovery',
        '    worker_test.go:219: context deadline exceeded waiting for lock',
        '--- FAIL: TestDeadlockRecovery (0.50s)'
      ],
      ['FAIL\tgithub.com/acme/svc/worker\t0.521s']
    ),
    critical: ['TestDeadlockRecovery', 'worker_test.go:219', 'context deadline exceeded']
  },
  {
    name: 'gradle build buried kotlin compilation error',
    cmd: './gradlew assembleDebug',
    output: bury(
      [],
      pad((i) => `> Task :feature-${i}:compileDebugKotlin UP-TO-DATE`, 35),
      [
        '> Task :app:compileDebugKotlin FAILED',
        'e: file:///workspace/app/src/MainActivity.kt:91:17 Unresolved reference: NavController'
      ],
      ['FAILURE: Build failed with an exception.', 'BUILD FAILED in 14s']
    ),
    critical: [':app:compileDebugKotlin FAILED', 'MainActivity.kt:91:17', 'Unresolved reference: NavController']
  },
  {
    name: 'dotnet msbuild buried CS0103 error',
    cmd: 'dotnet build',
    output: bury(
      ['MSBuild version 17.10.4+10fbfbf2e for .NET'],
      pad((i) => `  Project${i} -> /src/Project${i}/bin/Debug/net8.0/Project${i}.dll`, 30),
      [
        "/src/Api/Handlers/OrderHandler.cs(47,13): error CS0103: The name 'ValidateTaxId' does not exist in the current context [/src/Api/Api.csproj]"
      ],
      ['Build FAILED.', '    1 Error(s)']
    ),
    critical: ['CS0103', 'OrderHandler.cs(47,13)', 'ValidateTaxId']
  },
  {
    name: 'docker buildkit buried non-zero exit step',
    cmd: 'docker build .',
    output: bury(
      ['#0 building with "default" instance using docker driver'],
      pad((i) => `#${i + 1} [stage-0 ${i + 1}/40] RUN echo step_${i}\n#${i + 1} CACHED`, 20),
      [
        '#25 [stage-0 25/40] RUN npm ci --omit=dev',
        '#25 4.210 npm ERR! ERESOLVE unable to resolve dependency tree for react@19.0.0',
        '#25 ERROR: process "/bin/sh -c npm ci --omit=dev" did not complete successfully: exit code: 1'
      ],
      ['ERROR: failed to solve: exit code: 1']
    ),
    critical: ['ERESOLVE', 'react@19.0.0', 'exit code: 1']
  },
  {
    name: 'eslint buried error amidst grouped identical warnings',
    cmd: 'eslint src/',
    output: bury(
      [],
      pad((i) => `src/components/Widget${i}.tsx    warning  Unexpected console statement (no-console)`, 30),
      ['src/auth/session.ts:63:11    error    Unsafe assignment of an `any` value (@typescript-eslint/no-unsafe-assignment)'],
      ['✖ 61 problems (1 error, 60 warnings)']
    ),
    critical: ['src/auth/session.ts:63:11', 'no-unsafe-assignment']
  },
  {
    name: 'tsc buried TS2322 error amidst long diagnostic list',
    cmd: 'tsc --noEmit',
    output: bury(
      [],
      pad((i) => `src/generated/dto_${i}.ts(12,5): warning TS6133: 'unused_${i}' is declared but never read.`, 35),
      ["src/core/router.ts(108,22): error TS2322: Type 'string | undefined' is not assignable to type 'RouteKey'."],
      ['Found 1 error in src/core/router.ts:108']
    ),
    critical: ['TS2322', 'src/core/router.ts(108,22)', "not assignable to type 'RouteKey'"]
  },
  {
    name: 'syslog / journalctl buried OOM killer amidst noisy heartbeats',
    cmd: 'journalctl -u worker',
    output: bury(
      [],
      pad((i) => `Dec 18 12:00:${String(i % 60).padStart(2, '0')} prod-node-01 worker[4210]: INFO heartbeat queue_depth=0 latency_ms=2`, 40),
      [
        'Dec 18 12:01:05 prod-node-01 kernel: Out of memory: Killed process 4210 (worker) total-vm:8192000kB, anon-rss:7900120kB'
      ],
      ['Dec 18 12:01:06 prod-node-01 systemd[1]: worker.service: Main process exited, code=killed, status=9/KILL']
    ),
    critical: ['Out of memory: Killed process 4210', 'status=9/KILL']
  },
  {
    name: 'android logcat buried Fatal Exception amidst info spam',
    cmd: 'adb logcat -d',
    output: bury(
      [],
      pad((i) => `12-18 14:10:${String(i % 60).padStart(2, '0')}.123  1234  1234 I SensorService: poll ok seq=${i}`, 40),
      [
        '12-18 14:11:01.400  5678  5678 E AndroidRuntime: FATAL EXCEPTION: main',
        '12-18 14:11:01.401  5678  5678 E AndroidRuntime: java.lang.IllegalStateException: Fragment CheckoutDialog not attached to a context.'
      ],
      []
    ),
    critical: ['FATAL EXCEPTION: main', 'IllegalStateException', 'CheckoutDialog not attached']
  },
  {
    name: 'python traceback buried user frame and exception message',
    cmd: 'python3 run.py',
    output: [
      'Traceback (most recent call last):',
      '  File "/workspace/app/pipeline.py", line 83, in execute_batch',
      '    db.commit_chunk(chunk)',
      ...pad((i) => `  File "/usr/lib/python3.12/site-packages/sqlalchemy/orm/session_${i}.py", line ${100 + i}, in _flush\n    self._step()`, 12),
      'sqlalchemy.exc.IntegrityError: UNIQUE constraint failed: invoices.external_id'
    ].join('\n') + '\n',
    critical: ['pipeline.py', 'line 83', 'IntegrityError', 'invoices.external_id']
  },
  {
    name: 'node stacktrace preserves app frame while folding node_modules',
    cmd: 'node server.mjs',
    output: [
      'TypeError: Cannot read properties of undefined (reading \'tenantId\')',
      '    at resolveTenant (/workspace/src/middleware/tenant.mjs:27:19)',
      ...pad((i) => `    at Layer.handle (/workspace/node_modules/express/lib/router/layer_${i}.js:${10 + i}:5)`, 12),
      '    at Server.<anonymous> (/workspace/src/index.mjs:14:3)'
    ].join('\n') + '\n',
    critical: ['tenantId', 'tenant.mjs:27:19', 'src/index.mjs:14:3']
  },
  {
    name: 'find permission-denied flood preserves real match buried inside',
    cmd: 'find / -name nginx.conf',
    output: bury(
      [],
      pad((i) => `find: '/proc/${1000 + i}/fd': Permission denied`, 40),
      ['/etc/nginx/nginx.conf'],
      []
    ),
    critical: ['/etc/nginx/nginx.conf']
  },
  {
    name: 'unified diff preserves every +/- hunk line verbatim',
    cmd: 'git diff',
    output: [
      'diff --git a/src/billing.ts b/src/billing.ts',
      'index 1111111..2222222 100644',
      '--- a/src/billing.ts',
      '+++ b/src/billing.ts',
      '@@ -40,6 +40,6 @@ export function computeTotal(cents: number) {',
      '   const tax = Math.round(cents * 0.2);',
      '-  return cents - tax;',
      '+  return cents + tax;',
      '   // keep    spacing',
      '}'
    ].join('\n') + '\n',
    critical: ['-  return cents - tax;', '+  return cents + tax;', '   // keep    spacing']
  },
  {
    name: 'pip install buried ResolutionImpossible amidst satisfied lines',
    cmd: 'pip install -r requirements.txt',
    output: bury(
      [],
      pad((i) => `Requirement already satisfied: dep-pkg-${i}==1.${i}.0 in /usr/local/lib/python3.12/site-packages`, 35),
      [
        'ERROR: ResolutionImpossible: pydantic==2.9.0 conflicts with fastapi-legacy==0.88.0'
      ],
      []
    ),
    critical: ['ResolutionImpossible', 'pydantic==2.9.0', 'fastapi-legacy==0.88.0']
  },
  {
    name: 'oversized JSON lint report preserves summary error count',
    cmd: 'biome check --reporter=json',
    output: JSON.stringify({
      command: 'check',
      summary: { errors: 3, warnings: 412, infos: 15 },
      diagnostics: Array.from({ length: 160 }, (_, i) => ({
        severity: i === 0 ? 'error' : 'warning',
        category: i === 0 ? 'lint/correctness/noInvalidUseBeforeDeclaration' : 'lint/style/useConst',
        message: i === 0 ? 'Variable paymentClient is used before its declaration.' : `Use const instead of let for temp_${i} in long explanation payload `.repeat(2),
        location: { path: `src/modules/mod_${i}.ts`, line: 10 + i }
      }))
    }),
    critical: ['"errors":3', 'noInvalidUseBeforeDeclaration', 'paymentClient is used before its declaration']
  },
  {
    name: '600-line mobile Gradle/Kotlin build surfaces buried `e:` error + enclosing task across middle-fold',
    cmd: './gradlew assembleDebug',
    output: [
      ...pad((i) => `step-${i}: processing resource asset_${i}.xml (${'x'.repeat(30)})`, 260),
      '> Task :app:compileDebugKotlin',
      'Compiling HomeScreen.kt',
      'e: file:///app/src/HomeScreen.kt:42:9 Unresolved reference: NavHost',
      '    NavHost(navController = nav, startDestination = "home")',
      ...pad((i) => `step-${i + 300}: packaging dex chunk_${i}.dex (${'y'.repeat(30)})`, 260)
    ].join('\n') + '\n',
    critical: ['> Task :app:compileDebugKotlin', 'e: file:///app/src/HomeScreen.kt:42:9', 'Unresolved reference: NavHost']
  }
];

test('Failure-preservation contract: 100% buried diagnostics survive smart & lossless + strict idempotency', () => {
  const smart = createEngine(normalizeConfig({ mode: 'smart', rawCache: { enabled: false } }), { homeDir: '/home/tester' });
  const lossless = createEngine(normalizeConfig({ mode: 'lossless', rawCache: { enabled: false } }), { homeDir: '/home/tester' });

  for (const tc of FAILURE_CASES) {
    for (const [modeName, eng] of [['smart', smart], ['lossless', lossless]]) {
      const r1 = eng.process(tc.output, { cmd: tc.cmd, allowRefold: true });
      const r2 = eng.process(r1.text, { cmd: tc.cmd, allowRefold: true });

      assert.ok(r1.text.length <= tc.output.length, `[${modeName}] expanded on ${tc.name}`);
      assert.equal(r2.text, r1.text, `[${modeName}] non-idempotent on ${tc.name} (r1=${r1.rules}, r2=${r2.rules})`);

      for (const needle of tc.critical) {
        assert.ok(
          r1.text.includes(needle),
          `[${modeName}] LOST critical diagnostic ${JSON.stringify(needle)} on "${tc.name}" (rules=${r1.rules.join(',')})`
        );
      }
    }
  }

  // Honest omitted-middle scanner summary on clean & warning-only >400-line logs (no misleading "no error")
  const cleanLog = pad((i) => `record_${i}: ok payload_${i}`, 520).join('\n') + '\n';
  const rClean = smart.process(cleanLog, { allowRefold: true });
  assert.ok(rClean.text.includes('pattern scan: 0 error/warn hits'), `expected honest clean summary, got: ${rClean.text.slice(0, 400)}`);
  assert.equal(smart.process(rClean.text, { allowRefold: true }).text, rClean.text);

  const warnLog = [
    ...pad((i) => `step_${i}: ok item_${i}`, 250),
    'w: file:///app/src/Theme.kt:12:5 Deprecated ColorScheme overload',
    'w: file:///app/src/Theme.kt:19:5 Deprecated Typography overload',
    ...pad((i) => `step_${i + 260}: ok item_${i + 260}`, 250)
  ].join('\n') + '\n';
  const rWarn = smart.process(warnLog, { allowRefold: true });
  assert.ok(rWarn.text.includes('pattern scan: 0 error hits, 2 warn hits'), 'expected honest warning count summary');
  assert.equal(smart.process(rWarn.text, { allowRefold: true }).text, rWarn.text);
});
