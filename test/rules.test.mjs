import test from 'node:test';
import assert from 'node:assert/strict';
import { createEngine } from '../src/core/engine.mjs';
import { CATEGORIES, OPT_IN_RULES, DEFAULT_RULE_COUNT } from '../src/core/registry.mjs';
import { normalizeConfig } from '../src/config/schema.mjs';
import { countTokensMetrics } from '../src/metrics/tokenizer.mjs';

test('Rule modules, category gating, and ReDoS performance guard', async (t) => {
  const mk = (patch = {}) => createEngine(normalizeConfig({ rawCache: { enabled: false }, ...patch }), { homeDir: '/home/dev' });

  await t.test('registry exposes 9 categories and 75 default + 3 opt-in rules', () => {
    assert.equal(CATEGORIES.length, 9);
    assert.equal(DEFAULT_RULE_COUNT, 75);
    assert.equal(OPT_IN_RULES.length, 3);
    assert.deepEqual(
      OPT_IN_RULES.map((r) => r.id),
      ['hidden-unicode', 'cred-file-redact', 'prompt-injection-warn']
    );
  });

  await t.test('terminal + opt-in hidden-unicode gating works cleanly', () => {
    const sample = '\uFEFF\x1b[31mERR\x1b[0m  col1     col2\nHello\u200BWorld\n';
    const def = mk().process(sample);
    assert.ok(def.rules.includes('ansi'));
    assert.ok(!def.rules.includes('hidden-unicode'));

    const opt = mk({ rules: { enabled: ['hidden-unicode'] } }).process(sample);
    assert.ok(opt.rules.includes('hidden-unicode'));
    assert.ok(opt.text.includes('⟨U+200B⟩'));

    const offCat = mk({ categories: { disabled: ['terminal'] } }).process(sample);
    assert.equal(offCat.text, sample);
  });

  await t.test('paths_dicts: path-tree compresses find listings with zero dropped files', () => {
    const files = Array.from({ length: 8 }, (_, i) => `./src/main/kotlin/app/File${i}.kt`);
    const r = mk({ mode: 'lossless' }).process(files.join('\n') + '\n');
    assert.ok(r.rules.includes('path-tree'));
    for (let i = 0; i < 8; i++) assert.ok(r.text.includes(`File${i}.kt`), `missing File${i}.kt`);
  });

  await t.test('structured_data: json-table converts homogeneous arrays in smart and preserves falsy values', () => {
    const arr = Array.from({ length: 8 }, (_, i) => ({ id: i, flag: i % 2 === 0, note: i === 0 ? null : i === 1 ? '' : `n${i}` }));
    const r = mk({ mode: 'smart' }).process(JSON.stringify(arr, null, 2) + '\n');
    assert.ok(r.rules.includes('json-table'));
    assert.ok(r.text.includes('false'));
    assert.ok(r.text.includes('null'));
  });

  await t.test('paths_dicts: sym-dict avoids duplicate legends on mixed Maven/dotted prefixes', () => {
    const lines = [
      ...Array.from({ length: 12 }, (_, i) => `com.fasterxml.jackson.core.Node${i}`),
      ...Array.from({ length: 12 }, (_, i) => `com.fasterxml.jackson:mod-${i}:2.15.0`)
    ].join('\n') + '\n';
    const r = mk({ mode: 'lossless' }).process(lines);
    const matches = r.text.match(/com\.fasterxml\.jackson/g) || [];
    assert.ok(matches.length <= 1 || r.text.includes('[$S1 ='), 'expected at most one legend entry for com.fasterxml.jackson');
    const r2 = mk({ mode: 'lossless' }).process(r.text, { allowRefold: true });
    assert.equal(r2.text, r.text, 'sym-dict must be idempotent');
  });

  await t.test('paths_dicts: csv-dict folds repeated cells and uniform ISO date prefix losslessly', () => {
    const ua = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36';
    const rows = [
      'id,timestamp,action,user_agent',
      ...Array.from({ length: 12 }, (_, i) => `${i + 1},2026-02-23T08:0${i % 10}:00Z,view,"${ua}"`)
    ].join('\n') + '\n';
    const r = mk({ mode: 'lossless' }).process(rows);
    assert.ok(r.rules.includes('csv-dict'), `expected csv-dict, got ${r.rules}`);
    assert.ok(r.text.includes('$C1='));
    assert.ok(r.text.includes('col(timestamp)=2026-02-23T*'));
    const r2 = mk({ mode: 'lossless' }).process(r.text, { allowRefold: true });
    assert.equal(r2.text, r.text, 'csv-dict must be idempotent');
  });

  await t.test('paths_dicts: prefix-group folds repeated prefixes and protects error lines', () => {
    const lines = [
      ...Array.from({ length: 8 }, (_, i) => `2026-01-01 10:00:00  1024 file_${i}.txt`),
      '2026-01-01 10:00:00  ERROR failed to read secret.txt',
      ...Array.from({ length: 8 }, (_, i) => `2026-01-01 10:00:00  2048 item_${i}.txt`)
    ].join('\n') + '\n';
    const r = mk({ mode: 'lossless' }).process(lines);
    assert.ok(r.rules.includes('prefix-group'), `expected prefix-group, got ${r.rules}`);
    assert.ok(r.text.includes('ERROR failed to read secret.txt'));
    const r2 = mk({ mode: 'lossless' }).process(r.text, { allowRefold: true });
    assert.equal(r2.text, r.text, 'prefix-group must be idempotent');
  });

  await t.test('logs_errors: access-log-hdr and git-log fold losslessly and smartly with idempotency', () => {
    const access = Array.from(
      { length: 10 },
      (_, i) => `10.0.0.${i + 1} - - [23/Feb/2026:10:00:0${i % 10} +0000] "GET /api/items/${i} HTTP/1.1" 200 ${100 + i}`
    ).join('\n') + '\n';
    const ra = mk({ mode: 'lossless' }).process(access);
    assert.ok(ra.rules.includes('access-log-hdr'), `expected access-log-hdr, got ${ra.rules}`);
    assert.equal(mk({ mode: 'lossless' }).process(ra.text, { allowRefold: true }).text, ra.text);

    const gitOne = [
      ...Array.from({ length: 6 }, (_, i) => `a1b2c3${i} 2026-02-23 Ada Lovelace feat: item ${i}`),
      ...Array.from({ length: 6 }, (_, i) => `d4e5f6${i} 2026-02-22 Grace Hopper fix: bug ${i}`)
    ].join('\n') + '\n';
    const rg = mk({ mode: 'lossless' }).process(gitOne);
    assert.ok(rg.rules.includes('git-log'), `expected git-log, got ${rg.rules}`);
    assert.equal(mk({ mode: 'lossless' }).process(rg.text, { allowRefold: true }).text, rg.text);
  });

  await t.test('structured_data: ndjson-table handles optional error fields and $date wrappers', () => {
    const rows = Array.from({ length: 10 }, (_, i) =>
      i === 5
        ? JSON.stringify({ t: { $date: `2026-11-01T08:16:0${i}Z` }, level: 'error', msg: 'gateway down', code: 502 })
        : JSON.stringify({ t: { $date: `2026-11-01T08:16:0${i}Z` }, level: 'info', msg: `handled request ${i}` })
    ).join('\n') + '\n';
    const r = mk({ mode: 'smart' }).process(rows);
    assert.ok(r.rules.includes('ndjson-table'), `expected ndjson-table, got ${r.rules}`);
    assert.ok(r.text.includes('502'));
    assert.ok(r.text.includes('gateway down'));
    assert.equal(mk({ mode: 'smart' }).process(r.text, { allowRefold: true }).text, r.text);
  });

  await t.test('builds_tests: folds pnpm/scp/docker pull/go download/pytest dots/jest PASS/clippy URLs', () => {
    const sample = [
      'Progress: resolved 100, reused 0, downloaded 10, added 10',
      'Downloading @scope/pkg@1.0.0: 0.00 B/1.00 MB',
      'Progress: resolved 100, reused 0, downloaded 50, added 50',
      'Progress: resolved 100, reused 0, downloaded 100, added 100',
      ...Array.from({ length: 6 }, (_, i) => `a1b2c3d${i}: Pulling fs layer`),
      'ERROR: failed to pull image acme/app:latest',
      ...Array.from({ length: 6 }, (_, i) => `go: downloading example.com/mod${i} v1.0.${i}`),
      ...Array.from({ length: 6 }, (_, i) => `asset chunk${i}.js 12.${i} KiB [emitted]`),
      ...Array.from({ length: 6 }, (_, i) => `tests/test_m${i}.py .......... [ ${i * 10}%]`),
      'tests/test_fail.py ..F.. [ 90%]',
      ...Array.from({ length: 6 }, (_, i) => `PASS src/m${i}.test.js`),
      'FAIL src/bad.test.js'
    ].join('\n') + '\n';
    const r = mk({ mode: 'smart' }).process(sample);
    assert.ok(r.rules.includes('block-progress'));
    assert.ok(r.rules.includes('docker-buildkit'));
    assert.ok(r.rules.includes('build-progress'));
    assert.ok(r.rules.includes('pytest-passed'));
    assert.ok(r.rules.includes('test-runners'));
    assert.ok(r.text.includes('ERROR: failed to pull image acme/app:latest'));
    assert.ok(r.text.includes('tests/test_fail.py ..F.. [ 90%]'));
    assert.ok(r.text.includes('FAIL src/bad.test.js'));
  });

  await t.test('builds_tests & stacks_processes: Gradle tasks and Python vendor frames fold while keeping errors', () => {
    const gradle = [
      ...Array.from({ length: 12 }, (_, i) => `> Task :m${i}:compile UP-TO-DATE`),
      '> Task :app:compile FAILED',
      'e: Main.kt:9:1 Unresolved reference: missingFn',
      'BUILD FAILED in 4s'
    ].join('\n') + '\n';
    const rg = mk().process(gradle);
    assert.ok(rg.rules.includes('gradle-tasks'));
    assert.ok(rg.text.includes('missingFn'));

    const py = [
      'Traceback (most recent call last):',
      '  File "/opt/app/run.py", line 5, in main',
      '    go()',
      ...Array.from({ length: 6 }, (_, i) => `  File "/usr/lib/python3.12/site-packages/lib/f${i}.py", line ${i + 1}, in step\n    x()`),
      'RuntimeError: unique_boom_42'
    ].join('\n') + '\n';
    const rp = mk().process(py);
    assert.ok(rp.rules.includes('tb-vendor'));
    assert.ok(rp.text.includes('unique_boom_42'));
  });

  await t.test('binary_re: hexdump zero runs & radare2 disasm opcodes fold without touching data pseudo-ops', () => {
    const disasm = [
      '0x0013b1ec  3f2303d5  paciasp',
      '0x0013b1f0  ff0301d1  sub sp, sp, 0x40',
      '0x0013b1f4  fd7b03a9  stp x29, x30, [sp, 0x30]',
      '0x0013b1f8  fd030091  mov x29, sp',
      '0x0013b1fc  00008052  mov w0, 0',
      '0x0013b200  c0035fd6  ret',
      '0x0013b204  deadbeef  .word 0xdeadbeef'
    ].join('\n') + '\n';
    const r = mk().process(disasm);
    assert.ok(r.rules.includes('disasm-opcodes'));
    assert.ok(r.text.includes('deadbeef'));
  });

  await t.test('ReDoS guard: 10k lines + 30k-space hostile line finishes well under 2500ms', () => {
    const engine = mk();
    const warm = Array.from({ length: 200 }, (_, i) => `row ${i}   val ${i}`).join('\n') + '\n';
    engine.process(warm);

    const hostile = 'prefix' + ' '.repeat(30000) + 'suffix\n' + Array.from({ length: 10000 }, (_, i) => `item_${i}    value_${i}`).join('\n') + '\n';
    const t0 = performance.now();
    const r = engine.process(hostile);
    const ms = performance.now() - t0;
    assert.ok(r.changed);
    assert.ok(ms < 2500, `took ${ms.toFixed(1)}ms (>2500ms)`);
  });

  await t.test('node --test runner, OpenCode blank-spaced grep, ls -la, web-clean, Python repr & compound diff+test outputs', () => {
    // 1. node --test spec output (passing suites fold, failing assertions stay 100% intact)
    const nodeTestOut = [
      'npm notice run outfold@1.0.0 test',
      'npm notice run node --test test/*.test.mjs',
      '▶ Engine invariants',
      '  ✔ determinism check (68.095781ms)',
      '  ✔ idempotency check (11.624063ms)',
      '  ✔ binary safety (0.431094ms)',
      '✔ Engine invariants (89.743021ms)',
      '▶ Failing suite',
      '  ✖ broken case (3.1ms)',
      '    AssertionError: 1 !== 2',
      '✖ Failing suite (4.0ms)',
      'ℹ tests 4',
      'ℹ suites 2',
      'ℹ pass 3',
      'ℹ fail 1',
      'ℹ cancelled 0',
      'ℹ skipped 0',
      'ℹ todo 0',
      'ℹ duration_ms 95.5'
    ].join('\n') + '\n';
    const rNt = mk().process(nodeTestOut);
    assert.ok(rNt.rules.includes('test-runners'));
    assert.ok(rNt.text.includes('[3 passed]'));
    assert.ok(rNt.text.includes('AssertionError: 1 !== 2'));
    assert.ok(rNt.text.includes('[node:test: 3/4 passed, 1 failed in 0.10s]'));

    // 2. OpenCode grep with single matches and blank lines between `Line N:`
    const ocGrep = [
      'Found 3 matches',
      '/repo/src/A.kt:',
      '  Line 10:  val x = 1',
      '',
      '  Line 20:  val y = 2',
      '',
      '/repo/src/B.kt:',
      '  Line 99:  val z = 3'
    ].join('\n') + '\n';
    const rGrep = mk({ mode: 'lossless' }).process(ocGrep);
    assert.ok(rGrep.rules.includes('grep-group'));
    assert.ok(rGrep.text.includes('  10: val x = 1\n  20: val y = 2'));
    assert.ok(rGrep.text.includes('  99: val z = 3'));

    // 3. ls -la constant owner/group hoisting (lossless)
    const lsOut = Array.from({ length: 7 }, (_, i) => `-rw-r--r--  1 deploy_user  deploy_group  ${1024 + i} Dec 18 12:0${i} file_${i}.mjs`).join('\n') + '\n';
    const rLs = mk({ mode: 'lossless' }).process(lsOut);
    assert.ok(rLs.rules.includes('ls-long'));
    assert.ok(rLs.text.includes('[ls: owner=deploy_user group=deploy_group]'));

    // 4. Websearch / webfetch cleanup
    const webOut = [
      '---',
      'image: https://example.com/og.png',
      'title: Release Notes',
      '---',
      '<br />',
      'Title: docs/ref.md',
      'Published: N/A',
      'Author: N/A',
      '| Col A | Col B |',
      '|----------------|:---------------:|',
      '| 1 | 2 |'
    ].join('\n') + '\n';
    const rWeb = mk().process(webOut);
    assert.ok(rWeb.rules.includes('web-clean'));
    assert.ok(!rWeb.text.includes('Published: N/A'));
    assert.ok(!rWeb.text.includes('og.png'));
    assert.ok(rWeb.text.includes('title: Release Notes'));
    assert.ok(rWeb.text.includes('|---|:-:|'));

    // 5. Python dict repr with medium repeated string keys ('org.gradle.category')
    const pyRepr = Array.from({ length: 10 }, (_, i) => `{'org.gradle.category': 'library', 'org.gradle.libraryelements': 'jar', 'idx': ${i}}`).join('\n') + '\n';
    const rPy = mk({ mode: 'lossless' }).process(pyRepr);
    assert.ok(rPy.rules.includes('val-dict'));

    // 6. Compound multi-section output with BOTH a unified diff section AND a path-list + JSON section!
    const compound = [
      '=== 1. GIT DIFF ===',
      'diff --git a/src/x.ts b/src/x.ts',
      '--- a/src/x.ts',
      '+++ b/src/x.ts',
      '@@ -1,3 +1,3 @@',
      ' const keep = "four    spaces";',
      '-const oldV = 1;',
      '+const newV = 2;',
      '=== 2. FIND FILES ===',
      ...Array.from({ length: 8 }, (_, i) => `./src/components/ui/Widget${i}.tsx`),
      '=== 3. JSON ARRAY ===',
      JSON.stringify(Array.from({ length: 8 }, (_, id) => ({ id, name: `u_${id}`, role: 'admin' })), null, 2)
    ].join('\n') + '\n';
    const rComp = mk().process(compound);
    assert.ok(rComp.text.includes(' const keep = "four    spaces";'), 'diff hunk spaces must stay intact');
    assert.ok(rComp.rules.includes('path-tree'), 'path-tree must still fire in non-diff section');
    assert.ok(rComp.rules.includes('json-table'), 'json-table must fire in JSON section');
    // Idempotency on compound output
    assert.equal(mk().process(rComp.text).text, rComp.text);
  });

  await t.test('new vectors: col-padding line-num indent, gradle9 boilerplate+btapi, clang/kotlinc dedup, dominant ls-long, readelf NEEDED', () => {
    // 1. col-padding preserves code indent after line-number prefix while still collapsing column padding
    const grepCode = '  123:     const a = 1;     // comment\n';
    const rCol = mk({ mode: 'lossless' }).process(grepCode);
    assert.ok(rCol.text.startsWith('  123:     const a = 1;  // comment'), `got: ${JSON.stringify(rCol.text)}`);

    // 2. Gradle 9 daemon/problems boilerplate + BuildToolsApiCompilationWork duplicate error tree
    const gradle9 = [
      'Starting a Gradle Daemon, 1 incompatible Daemon could not be reused',
      "Warning: Unable to set daemon's environment variables to match the client because:",
      '  There is no native integration with this operating environment.',
      '  If the daemon was started with a significantly different environment from the client, and your build',
      '  relies on environment variables, you may experience unexpected behavior.',
      'e: file:///src/Main.kt:12:5 Class A does not implement foo',
      '[Incubating] Problems report is available at: file:///build/reports/problems.html',
      'FAILURE: Build failed with an exception.',
      '* What went wrong:',
      "Execution failed for task ':app:compileDebugUnitTestKotlin'.",
      '> A failure occurred while executing org.jetbrains.kotlin.compilerRunner.btapi.BuildToolsApiCompilationWork',
      '   > Multiple Kotlin compilation errors:',
      '     Class A does not implement foo',
      '     Location: /src/Main.kt:12',
      '* Try:',
      '> Run with --stacktrace option to get the stack trace.',
      '> Get more help at https://help.gradle.org.',
      'BUILD FAILED in 12s'
    ].join('\n') + '\n';
    const rG9 = mk({ mode: 'smart' }).process(gradle9);
    assert.ok(rG9.rules.includes('gradle-tasks'));
    assert.ok(!rG9.text.includes('Starting a Gradle Daemon'));
    assert.ok(!rG9.text.includes('Unable to set daemon'));
    assert.ok(!rG9.text.includes('[Incubating] Problems report'));
    assert.ok(!rG9.text.includes('help.gradle.org'));
    assert.ok(rG9.text.includes('e: file:///src/Main.kt:12:5 Class A does not implement foo'));
    assert.ok(rG9.text.includes('BuildToolsApiCompilationWork: Kotlin compilation failed'));
    assert.equal(mk({ mode: 'smart' }).process(rG9.text, { allowRefold: true }).text, rG9.text);

    // 3. clang exact multi-ABI repeat + >=3 multi-location warning
    const clangOut = [
      "src/scan.c:3103:12: warning: unused function 'helper' [-Wunused-function]",
      ' 3103 | static int helper(void) { return 0; }',
      '      |            ^~~~~~',
      '1 warning generated.',
      "src/scan.c:3103:12: warning: unused function 'helper' [-Wunused-function]",
      ' 3103 | static int helper(void) { return 0; }',
      '      |            ^~~~~~',
      '1 warning generated.',
      'src/a.c:10:5: warning: unused variable x [-Wunused-variable]',
      '   10 | int x = 0;',
      'src/b.c:20:5: warning: unused variable x [-Wunused-variable]',
      '   20 | int x = 0;',
      'src/c.c:30:5: warning: unused variable x [-Wunused-variable]',
      '   30 | int x = 0;'
    ].join('\n') + '\n';
    const rCl = mk({ mode: 'smart' }).process(clangOut);
    assert.ok(rCl.rules.includes('compiler-diag'));
    assert.ok(rCl.text.includes('[+1 identical repeat(s) omitted]'));
    assert.ok(rCl.text.includes('[+2 identical warnings at: src/b.c:20:5, src/c.c:30:5]'));
    assert.equal(mk({ mode: 'smart' }).process(rCl.text, { allowRefold: true }).text, rCl.text);

    // 4. kotlinc repeated w: warnings (preserving e: errors)
    const ktOut = [
      'w: file:///src/A.kt:10:5 Unused return value of runCatching',
      'w: file:///src/A.kt:20:5 Unused return value of runCatching',
      'w: file:///src/B.kt:30:5 Unused return value of runCatching',
      'w: file:///src/B.kt:40:5 Unused return value of runCatching',
      'e: file:///src/C.kt:50:1 Unresolved reference: boom'
    ].join('\n') + '\n';
    const rKt = mk({ mode: 'smart' }).process(ktOut);
    assert.ok(rKt.rules.includes('compiler-diag'));
    assert.ok(rKt.text.includes('[+3 more identical warnings: A.kt:20:5; B.kt:30:5,40:5]'));
    assert.ok(rKt.text.includes('Unresolved reference: boom'));
    assert.equal(mk({ mode: 'smart' }).process(rKt.text, { allowRefold: true }).text, rKt.text);

    // 5. ls-long dominant owner hoisting (lossless) + smart compaction (>=20 entries)
    const mixedLs = [
      ...Array.from({ length: 19 }, (_, i) => `-rw-r--r--. 1 u0_a305 u0_a305 ${2048 + i} Dec 19 12:00 file_${i}.txt`),
      'drwxr-xr-x. 2 root root 4096 Dec 19 12:01 root_dir'
    ].join('\n') + '\n';
    const rLsLoss = mk({ mode: 'lossless' }).process(mixedLs);
    assert.ok(rLsLoss.rules.includes('ls-long'));
    assert.equal((rLsLoss.text.match(/\[ls: owner=u0_a305 group=u0_a305\]/g) || []).length, 1);
    assert.ok(rLsLoss.text.includes('root root 4096'));
    const rLsSmart = mk({ mode: 'smart' }).process(mixedLs);
    assert.ok(rLsSmart.rules.includes('ls-long'));
    assert.ok(rLsSmart.text.includes('-644 2.0K'));
    assert.ok(rLsSmart.text.includes('d755 root root 4.0K'));
    assert.equal(mk({ mode: 'smart' }).process(rLsSmart.text, { allowRefold: true }).text, rLsSmart.text);

    // 6. readelf -d NEEDED library grouping
    const readelfOut = [
      'Dynamic section at offset 0x100 contains 5 entries:',
      '  0x0000000000000001 (NEEDED)  Shared library: [libz.so.1]',
      '  0x0000000000000001 (NEEDED)  Shared library: [libdl.so]',
      '  0x0000000000000001 (NEEDED)  Shared library: [libc.so]',
      '  0x0000000000000000 (NULL)    0x0'
    ].join('\n') + '\n';
    const rElf = mk({ mode: 'lossless' }).process(readelfOut);
    assert.ok(rElf.rules.includes('elf-zeros'));
    assert.ok(rElf.text.includes('Shared libraries (3): libz.so.1, libdl.so, libc.so'));
    assert.equal(mk({ mode: 'lossless' }).process(rElf.text, { allowRefold: true }).text, rElf.text);

    // 7. Dual-variant Gradle build where repeat-long-line prefixes `[#R1] w:` before compiler-diag runs
    const longWarnMsg = "Unused return value of 'runCatching'. If this is intentional, use 'val _ = ' to ignore the value explicitly.";
    const dualGradle = [
      '> Task :core:compileReleaseKotlin',
      `w: file:///workspace/src/main/kotlin/com/app/Alpha.kt:10:13 ${longWarnMsg}`,
      `w: file:///workspace/src/main/kotlin/com/app/Beta.kt:20:13 ${longWarnMsg}`,
      `w: file:///workspace/src/main/kotlin/com/app/Gamma.kt:30:13 ${longWarnMsg}`,
      '> Task :core:compileDebugKotlin',
      `w: file:///workspace/src/main/kotlin/com/app/Alpha.kt:10:13 ${longWarnMsg}`,
      `w: file:///workspace/src/main/kotlin/com/app/Beta.kt:20:13 ${longWarnMsg}`,
      `w: file:///workspace/src/main/kotlin/com/app/Gamma.kt:30:13 ${longWarnMsg}`,
      'e: file:///workspace/src/main/kotlin/com/app/Fail.kt:99:1 Unresolved reference: boom'
    ].join('\n') + '\n';
    const rDual = mk({ mode: 'smart' }).process(dualGradle);
    assert.ok(rDual.rules.includes('compiler-diag'));
    assert.ok(!rDual.text.includes('[#R'), `dangling #R ref in:\n${rDual.text}`);
    assert.ok(!rDual.text.includes('[= same as'), `dangling same-as ref in:\n${rDual.text}`);
    assert.ok(rDual.text.includes('Unresolved reference: boom'));
    assert.equal(mk({ mode: 'smart' }).process(rDual.text, { allowRefold: true }).text, rDual.text);
  });

  await t.test('v1.1 vectors: search-compact, path-prefix dedup+$P/, smart col-padding, ps-self-wrapper+ps-collapse, diff-hdr+diff-budget, line-num dividers', () => {
    // 1. search-compact trims long regex echo, match indent, hoists duplicate imports, merges identical hits, and skips read_file
    const searchOut = [
      '## Query 1 [regex] HardwareBentoTile|diag_af_|AudioFlinger|AudioEffects|routeLabel|outputRoute|motionScheme (in app/src/main/java/com/nlsound/app)',
      'app/src/main/java/com/nlsound/app/ui/screens/DiagnosticsScreen.kt',
      '  24:                         import com.nlsound.core.audio.AudioPipelineSnapshot',
      '  312:                         HardwareBentoTile(',
      '  317:                         HardwareBentoTile(',
      '  330:                         HardwareBentoTile(',
      'app/src/main/java/com/nlsound/app/ui/screens/OverviewScreen.kt',
      '  63:                         import com.nlsound.core.audio.AudioPipelineSnapshot'
    ].join('\n') + '\n';
    const rSearch = mk({ mode: 'smart' }).process(searchOut, { cmd: 'mcp_agy-fast_fast_batch_search' });
    assert.ok(rSearch.rules.includes('search-compact'), `rules: ${rSearch.rules}`);
    assert.ok(rSearch.text.includes('… (in app/src/main/java/com/nlsound/app)'));
    assert.ok(rSearch.text.includes('312,317,330: HardwareBentoTile('));
    assert.ok(rSearch.text.includes('[import com.nlsound.core.audio.AudioPipelineSnapshot -> DiagnosticsScreen.kt:24, OverviewScreen.kt:63]'));
    assert.ok(!rSearch.text.includes('OverviewScreen.kt\n'));
    assert.equal(mk({ mode: 'smart' }).process(rSearch.text, { cmd: 'mcp_agy-fast_fast_batch_search', allowRefold: true }).text, rSearch.text);

    // Must NOT touch read_file output
    const readFileOut = 'Showing lines 1-5 of 200\n## Query 1 [text] foo\na.kt\n  1:     bar()\n  2:     bar()\n';
    assert.ok(!mk({ mode: 'smart' }).process(readFileOut, { cmd: 'read_file' }).rules.includes('search-compact'));

    // 2. path-prefix ignores `.../` ellipsis and extracts 2nd-level `$P2 = $P/...` with no duplicates
    const gitStat = [
      ' .../com/nlsound/app/ui/screens/A.kt | 2 +-',
      ' .../com/nlsound/app/ui/screens/B.kt | 2 +-',
      ' .../com/nlsound/app/ui/screens/C.kt | 2 +-',
      ' .../com/nlsound/app/ui/screens/D.kt | 2 +-',
      ' app/src/main/java/com/nlsound/app/ui/screens/E.kt | 1 +',
      ' app/src/main/java/com/nlsound/app/ui/screens/F.kt | 1 +',
      ' app/src/main/java/com/nlsound/app/ui/screens/G.kt | 1 +',
      ' app/src/main/java/com/nlsound/app/ui/screens/H.kt | 1 +',
      ' app/src/main/java/com/nlsound/app/ui/components/expressive/One.kt | 1 +',
      ' app/src/main/java/com/nlsound/app/ui/components/expressive/Two.kt | 1 +',
      ' app/src/main/java/com/nlsound/app/ui/components/expressive/Three.kt | 1 +',
      ' app/src/main/java/com/nlsound/app/ui/components/expressive/Four.kt | 1 +'
    ].join('\n') + '\n';
    const rPath = mk({ mode: 'lossless' }).process(gitStat);
    assert.ok(!rPath.text.includes('= .../'), `ellipsis indexed in:\n${rPath.text}`);
    assert.ok(rPath.text.includes('$P = app/src/main/java/com/nlsound/app/ui'), `missing $P in:\n${rPath.text}`);
    assert.ok(!rPath.text.includes('$P2 = $P3'), `duplicate prefix alias in:\n${rPath.text}`);

    // 3. smart col-padding collapses 3+ spaces to 1 space (lossless keeps 2)
    const padLine = 'root    146    2    0    Dec19    ?    00:00:03    [halt_drain_rqs]\n';
    assert.ok(mk({ mode: 'lossless' }).process(padLine).text.includes('root  146'));
    assert.ok(mk({ mode: 'smart' }).process(padLine).text.includes('root 146'));

    // 4. ps-self-wrapper matches outfold.mjs _exec-job & ps-collapse hoists dominant columns without header
    const psOut = [
      'root 100 1 0 Dec19 ? 00:00:00 node /home/u/.outfold/runtime/bin/outfold.mjs _exec-job /tmp/j-1.json',
      ...Array.from({ length: 8 }, (_, i) => `root ${580 + i} 2 0 Dec19 ? 00:00:00 [irq/${290 + i}-qcom,adsp-${i}]`)
    ].join('\n') + '\n';
    const rPs = mk({ mode: 'smart' }).process(psOut);
    assert.ok(rPs.rules.includes('ps-self-wrapper'));
    assert.ok(rPs.rules.includes('ps-collapse'));
    assert.ok(!rPs.text.includes('_exec-job'));
    assert.ok(rPs.text.includes('[ps: user=root tty=? stime=Dec19 cpu=00:00:00]'));
    assert.equal(mk({ mode: 'smart' }).process(rPs.text, { allowRefold: true }).text, rPs.text);

    // 5. diff-hdr hoists $P on non-hunk headers only; diff-budget compacts oversized diff cleanly
    const bigDiff = [
      'commit cc4e02439c40aa4fdfa03cb8f3c4e72815e64025',
      'Author: dev <dev@example.com>',
      '',
      ...Array.from({ length: 10 }, (_, i) => [
        `diff --git a/app/src/main/java/com/nlsound/app/ui/screens/Screen${i}.kt b/app/src/main/java/com/nlsound/app/ui/screens/Screen${i}.kt`,
        `--- a/app/src/main/java/com/nlsound/app/ui/screens/Screen${i}.kt`,
        `+++ b/app/src/main/java/com/nlsound/app/ui/screens/Screen${i}.kt`,
        `@@ -1,4 +1,4 @@`,
        `-val old${i} = "${'x'.repeat(80)}"`,
        `+val new${i} = "${'y'.repeat(80)}"`
      ].join('\n'))
    ].join('\n') + '\n';
    const rDiff = mk({ mode: 'smart', budgets: { maxChars: 1400, maxLines: 220 } }).process(bigDiff);
    assert.ok(rDiff.rules.includes('diff-hdr'));
    assert.ok(rDiff.rules.includes('diff-budget'));
    assert.ok(rDiff.text.startsWith('[diff-budget: 10 file(s), +10/-10'));
    assert.equal(mk({ mode: 'smart', budgets: { maxChars: 1400, maxLines: 220 } }).process(rDiff.text, { allowRefold: true }).text, rDiff.text);

    // 6. line-number + pipe divider folding (`526:            |______...`)
    const divLine = `526:            |${'_'.repeat(80)}\n`;
    const rDiv = mk({ mode: 'lossless' }).process(divLine);
    assert.ok(rDiv.rules.includes('dividers'));
    assert.equal(rDiv.text, '526:            |________\n');
  });

  await t.test('v1.4.0: budget anomaly surfacing (ISO ERROR, long clue, prefix-group IQR spike, rare row, JSON errors:0 suppression)', () => {
    const lines = [];
    for (let i = 0; i < 320; i++) {
      if (i === 119) lines.push(`2026-12-21T10:00:00Z INFO upstream_hint_0: cache partition cold after failover event ${'x'.repeat(150)}`);
      else if (i === 120) lines.push('2026-12-21T10:00:01Z ERROR worker_0: connection reset by peer while flushing batch');
      else if (i === 160) lines.push('2026-12-21T10:00:02Z NOTICE unusual_cfg_mode_0 activated fallback_pool=alpha');
      else if (i === 190) lines.push('2026-12-21T10:00:03Z METRIC req_ok latency=9850ms queue=42');
      else if (i >= 100 && i < 120) lines.push(`{"seq":${i},"errors":0,"warnings":[],"failed":false,"status":"ok"}`);
      else lines.push(`2026-12-21T10:00:04Z METRIC req_ok latency=${10 + (i % 16)}ms queue=${(i % 5) + 1}`);
    }
    const r = mk({ mode: 'smart', budgets: { maxLines: 120, maxChars: 6000 } }).process(lines.join('\n') + '\n');
    assert.ok(r.text.includes('ERROR worker_0:'));
    assert.ok(r.text.includes('upstream_hint_0:'));
    assert.ok(r.text.includes('latency=9850ms'));
    assert.ok(r.text.includes('unusual_cfg_mode_0'));
    assert.ok(!/! L\d+:.*"errors":0/.test(r.text));
    assert.ok(!/^\s*│ L\d+: \[prefix \(/m.test(r.text));
    assert.ok(!/^\s*\* L\d+: seq\terrors/m.test(r.text));
  });

  await t.test('v1.4.0: unified JSON/NDJSON tables (const hoist, sparse +extra, depth-2 wrapper)', () => {
    const hetero = JSON.stringify(
      Array.from({ length: 12 }, (_, i) =>
        i === 3
          ? { id: i + 1, org: 'https://api.github.com/repos/acme/platform', ok: true, meta: { retry: 2 } }
          : { id: i + 1, org: 'https://api.github.com/repos/acme/platform', ok: true }
      )
    ) + '\n';
    const rH = mk({ mode: 'smart' }).process(hetero);
    assert.ok(rH.rules.includes('json-table'));
    assert.ok(rH.text.includes('const:'));
    assert.ok(rH.text.includes('+{"meta":{"retry":2}}'));
    assert.equal(mk({ mode: 'smart' }).process(rH.text, { allowRefold: true }).text, rH.text);

    const wrapped = JSON.stringify({
      apiVersion: 'v2',
      data: {
        items: Array.from({ length: 12 }, (_, i) => ({
          id: i + 1,
          project: 'com.acme.platform.core.runtime',
          status: i === 2 ? 'degraded' : 'healthy'
        }))
      }
    }) + '\n';
    const rW = mk({ mode: 'smart' }).process(wrapped);
    assert.ok(rW.rules.includes('json-table'));
    assert.ok(rW.text.includes('<TSV below>'));
    assert.equal(mk({ mode: 'smart' }).process(rW.text, { allowRefold: true }).text, rW.text);
  });

  await t.test('smart numeric-template (on by default, preserves spikes/TSV/git-log/code/errors, disableable, idempotent)', () => {
    const metrics = Array.from(
      { length: 10 },
      (_, i) => `worker=${String(i + 1).padStart(2, '0')} latency_ms=${(14 + i * 0.3).toFixed(1)} ops_sec=${9400 + i * 7}`
    ).join('\n') + '\n';
    const onEng = mk({ mode: 'smart' });
    const on = onEng.process(metrics);
    assert.ok(on.rules.includes('numeric-template'));
    assert.ok(on.text.includes('[numeric-template: 10 rows | # = varying cols]'));
    assert.equal(onEng.process(on.text, { allowRefold: true }).text, on.text);

    // Disableable via rules.disabled
    const off = mk({ mode: 'smart', rules: { disabled: ['numeric-template'] } }).process(metrics);
    assert.ok(!off.rules.includes('numeric-template'));

    // Preserves IQR metric spike line verbatim
    const withSpike = [
      ...Array.from({ length: 6 }, (_, i) => `svc=api req=${i + 1} latency=${12 + i}ms queue=2`),
      'svc=api req=7 latency=9850ms queue=2',
      ...Array.from({ length: 6 }, (_, i) => `svc=api req=${i + 8} latency=${13 + i}ms queue=2`)
    ].join('\n') + '\n';
    const rSp = onEng.process(withSpike);
    assert.ok(rSp.rules.includes('numeric-template'));
    assert.ok(rSp.text.includes('svc=api req=7 latency=9850ms queue=2'), rSp.text);

    // Skips numbered code, TSV rows, and git-log hex hashes
    const codeLines = Array.from({ length: 8 }, (_, i) => `${10 + i}: const value = ${i * 10};`).join('\n') + '\n';
    assert.ok(!onEng.process(codeLines).rules.includes('numeric-template'));
    const tsvLines = Array.from({ length: 8 }, (_, i) => `row_${i}\t${100 + i}\t${200 + i}\tok`).join('\n') + '\n';
    assert.ok(!onEng.process(tsvLines).rules.includes('numeric-template'));
  });

  await t.test('smart cross-output-dedup (on by default, shell-only, skips MCP, protects errors, disableable)', () => {
    const base = Array.from({ length: 24 }, (_, i) => `service line ${String(i + 1).padStart(2, '0')}: module_${i % 6} status healthy and synchronized`);
    const run1 = [...base, 'ERROR initial warmup timeout on node_2'].join('\n') + '\n';
    const run2 = [...base.slice(0, 22), 'updated line tick=2', 'ERROR second run timeout on node_3'].join('\n') + '\n';

    const mem = new Map();
    const hashLine = (l) => `h:${l}`;
    const mkX = (patch = {}) => createEngine(
      normalizeConfig({ mode: 'smart', rawCache: { enabled: false }, ...patch }),
      {
        homeDir: '/home/dev',
        hashLine,
        loadRecentFingerprints: (ns) => mem.get(ns) || [],
        saveRecentFingerprints: (ns, hashes) => {
          const list = mem.get(ns) || [];
          list.push({ ts: Date.now(), hashes });
          mem.set(ns, list);
        }
      }
    );
    const onEng = mkX();
    const r1 = onEng.process(run1, { tool: 'shell', recentNs: 'nsA' });
    assert.ok(!r1.rules.includes('cross-output-dedup'));
    const rMcp = onEng.process(run2, { tool: 'mcp_custom_search', recentNs: 'nsA' });
    assert.ok(!rMcp.rules.includes('cross-output-dedup'));
    const r2 = onEng.process(run2, { tool: 'shell', recentNs: 'nsA' });
    assert.ok(r2.rules.includes('cross-output-dedup'));
    assert.ok(r2.text.includes('repeated from recent shell output)'));
    assert.ok(r2.text.includes('ERROR second run timeout on node_3'));
    assert.equal(onEng.process(r2.text, { tool: 'shell', recentNs: 'nsA', allowRefold: true }).text, r2.text);

    const off = mkX({ rules: { disabled: ['cross-output-dedup'] } }).process(run2, { tool: 'shell', recentNs: 'nsA' });
    assert.ok(!off.rules.includes('cross-output-dedup'));
  });

  await t.test('v1.4.0: expanded error/warn patterns catch multi-ecosystem failures without false positives', () => {
    const samples = [
      '[E] failed to bind socket',
      'npm ERR! code ERESOLVE',
      'E/AudioFlinger: hardware init failed',
      'ts=123 level=error msg="db down"',
      '{"level":"fatal","msg":"oom"}',
      'fatal: not a git repository',
      'Caused by: java.io.IOException: broken pipe',
      'make: *** [Makefile:12: all] Error 2',
      'connect ECONNREFUSED 127.0.0.1:5432',
      'Process exited with code 137',
      'CrashLoopBackOff pod/api'
    ];
    for (const s of samples) {
      const log = [
        ...Array.from({ length: 70 }, (_, i) => `step ${i} ok`),
        s,
        ...Array.from({ length: 70 }, (_, i) => `step ${70 + i} ok`)
      ].join('\n') + '\n';
      const r = mk({ mode: 'smart', budgets: { maxLines: 90, maxChars: 6000 } }).process(log);
      assert.ok(r.text.includes(`! L71: ${s}`), `expected error surfaced for "${s}", got:\n${r.text}`);
    }

    const benign = [
      '{"errors":0,"warnings":[],"failed":false,"timeout":null}',
      'Process exited with code 0',
      'src/error_handler.ts compiled ok',
      'test_error_recovery ... ok'
    ];
    const benignLog = [
      ...Array.from({ length: 70 }, (_, i) => `step ${i} ok`),
      ...benign,
      ...Array.from({ length: 70 }, (_, i) => `step ${70 + i} ok`)
    ].join('\n') + '\n';
    const rBenign = mk({ mode: 'smart', budgets: { maxLines: 90, maxChars: 6000 } }).process(benignLog);
    assert.ok(rBenign.text.includes('pattern scan: 0 error/warn hits'), rBenign.text);
  });

  await t.test('v1.4.0: custom user patterns (surface/error/warn/ignore, regex & ReDoS fail-open) and configurable anomaly limits', () => {
    const log = [
      ...Array.from({ length: 70 }, (_, i) => `step ${i} ok`),
      'MY_CUSTOM_WARN: retry queue high',
      'E|custom subsystem failed',
      'ERROR known_harmless_noise',
      'ERROR real_problem_here',
      ...Array.from({ length: 70 }, (_, i) => `step ${70 + i} ok`)
    ].join('\n') + '\n';

    const r = mk({
      mode: 'smart',
      budgets: { maxLines: 90, maxChars: 6000 },
      anomalies: { maxErrors: 5, maxSpikes: 0, maxRare: 0, maxSurface: 5, maxChars: 1600 },
      patterns: {
        surface: ['MY_CUSTOM_WARN', '/^E\\|/', '/([unclosed/', '/(a+)+$/'],
        ignore: ['known_harmless_noise']
      }
    }).process(log);
    assert.ok(r.text.includes('> L71: MY_CUSTOM_WARN: retry queue high'), r.text);
    assert.ok(r.text.includes('> L72: E|custom subsystem failed'), r.text);
    assert.ok(!r.text.includes('known_harmless_noise'), r.text);
    assert.ok(r.text.includes('! L74: ERROR real_problem_here'), r.text);

    const rZero = mk({
      mode: 'smart',
      budgets: { maxLines: 90, maxChars: 6000 },
      anomalies: { maxChars: 0 }
    }).process(log);
    assert.ok(rZero.text.includes('pattern scan: 2 error hits'), rZero.text);
    assert.ok(!rZero.text.includes('! L74:'), rZero.text);
  });

  await t.test('Priority 1: search-compact enclosing dedent, cross-query block dedup, search XML TSV, and path-prefix file:// + 3x long paths', () => {
    // 1. enclosing: true (`[method ...]`, `> N:`, empty context line, `...`) preserves relative nesting & dedents cleanly
    const enclosingSearch = [
      '## Query 1 [regex] toggleUsbMicFixQuick|usbDacMicFix (in app/src/main/java/com/nlsound/app/ui)',
      'app/src/main/java/com/nlsound/app/ui/MainViewModel.kt',
      '  [method toggleUsbMicFixQuick L1138-L1145]',
      '> 1138:     fun toggleUsbMicFixQuick(summary: String) {',
      '  1139:         viewModelScope.launch {',
      '  1140:             val st = _uiState.value',
      '  1141:',
      '> 1142:             val target = st.activeConfig.copy(usbDacMicFix = !st.activeConfig.usbDacMicFix)',
      '  1143:         }',
      '  1144:     }',
      '  ...',
      '',
      '## Query 2 [regex] usbDacMicFix (in app/src/main/java/com/nlsound/app/ui)',
      'app/src/main/java/com/nlsound/app/ui/MainViewModel.kt',
      '  [method toggleUsbMicFixQuick L1138-L1145]',
      '> 1138:     fun toggleUsbMicFixQuick(summary: String) {',
      '  1139:         viewModelScope.launch {',
      '  1140:             val st = _uiState.value',
      '  1141:',
      '> 1142:             val target = st.activeConfig.copy(usbDacMicFix = !st.activeConfig.usbDacMicFix)',
      '  1143:         }',
      '  1144:     }'
    ].join('\n') + '\n';
    const rEnc = mk({ mode: 'smart' }).process(enclosingSearch, { cmd: 'mcp_agy-fast_fast_batch_search' });
    assert.ok(rEnc.rules.includes('search-compact'), `rules: ${rEnc.rules}`);
    assert.ok(rEnc.text.includes('[method toggleUsbMicFixQuick L1138-L1145]'));
    assert.ok(rEnc.text.includes('>1138: fun toggleUsbMicFixQuick(summary: String) {'), rEnc.text);
    assert.ok(rEnc.text.includes('1139:     viewModelScope.launch {'), rEnc.text);
    assert.ok(rEnc.text.includes('>1142:         val target = st.activeConfig.copy('), rEnc.text);
    assert.ok(rEnc.text.includes('L1138-L1144: (= see Q1)'), rEnc.text);
    assert.equal(
      mk({ mode: 'smart' }).process(rEnc.text, { cmd: 'mcp_agy-fast_fast_batch_search', allowRefold: true }).text,
      rEnc.text,
      'enclosing search-compact must be idempotent'
    );

    // 2. Numbered XML tag runs in search results fold into reversible TSV and stay idempotent with file header intact
    const xmlSearch = [
      '## Query 1 [regex] settings_ (in values-ru/strings.xml)',
      'values-ru/strings.xml',
      ...Array.from({ length: 10 }, (_, i) => `  ${400 + i}: <string name="settings_option_${i}">Option label number ${i}</string>`)
    ].join('\n') + '\n';
    const rXml = mk({ mode: 'smart' }).process(xmlSearch, { cmd: 'mcp_agy-fast_fast_batch_search' });
    assert.ok(rXml.rules.includes('search-compact'), `rules: ${rXml.rules}`);
    assert.ok(rXml.text.includes('values-ru/strings.xml\n[xml <string name="{name}">{text}</string>: 10 rows]'), rXml.text);
    assert.ok(rXml.text.includes('400\tsettings_option_0\tOption label number 0'), rXml.text);
    assert.equal(
      mk({ mode: 'smart' }).process(rXml.text, { cmd: 'mcp_agy-fast_fast_batch_search', allowRefold: true }).text,
      rXml.text,
      'search XML TSV must be idempotent'
    );

    // 3. path-prefix folds `file:///` and `file://~/` URIs (kotlinc/Gradle) while skipping https:// URLs
    const kotlinErrs = [
      'e: file:///home/dev/proj/core/root-engine/src/main/kotlin/com/app/core/root/AlphaStore.kt:12:5 Syntax error',
      'e: file:///home/dev/proj/core/root-engine/src/main/kotlin/com/app/core/root/BetaStore.kt:34:9 Syntax error',
      'e: file:///home/dev/proj/core/root-engine/src/main/kotlin/com/app/core/root/GammaStore.kt:56:1 Syntax error',
      'e: file:///home/dev/proj/core/root-engine/src/main/kotlin/com/app/core/root/DeltaStore.kt:78:3 Syntax error',
      'docs: https://example.com/a/b/c/d/page.html'
    ].join('\n') + '\n';
    const rUri = mk({ mode: 'lossless' }).process(kotlinErrs, { homeDir: '/home/dev' });
    assert.ok(rUri.rules.includes('path-prefix'), `rules: ${rUri.rules}`);
    assert.ok(rUri.text.includes('$P = file://~/proj/core/root-engine/src/main/kotlin/com/app/core/root'), rUri.text);
    assert.ok(rUri.text.includes('e: $P/AlphaStore.kt:12:5 Syntax error'), rUri.text);
    assert.ok(rUri.text.includes('https://example.com/a/b/c/d/page.html'), rUri.text);
    assert.equal(mk({ mode: 'lossless' }).process(rUri.text, { homeDir: '/home/dev', allowRefold: true }).text, rUri.text);

    // 3b. Windows drive-letter file:///C:/... URIs also fold cleanly
    const winFileUri = [
      'e: file:///C:/Users/Dev/workspace/core/src/main/kotlin/Alpha.kt:1:1 err',
      'e: file:///C:/Users/Dev/workspace/core/src/main/kotlin/Beta.kt:2:1 err',
      'e: file:///C:/Users/Dev/workspace/core/src/main/kotlin/Gamma.kt:3:1 err',
      'e: file:///C:/Users/Dev/workspace/core/src/main/kotlin/Delta.kt:4:1 err'
    ].join('\n') + '\n';
    const rWinUri = mk({ mode: 'lossless' }).process(winFileUri);
    assert.ok(rWinUri.rules.includes('path-prefix'), rWinUri.text);
    assert.ok(rWinUri.text.includes('$P = file:///C:/Users/Dev/workspace/core/src/main/kotlin'), rWinUri.text);
    assert.ok(rWinUri.text.includes('e: $P/Alpha.kt:1:1 err'), rWinUri.text);

    // 4. path-prefix folds 3x very long paths (>=44 chars) while leaving 3x short paths untouched
    const threeLong = [
      'core/audio-engine/src/test/kotlin/com/nlsound/core/audio/AlphaPlannerTest.kt',
      'core/audio-engine/src/test/kotlin/com/nlsound/core/audio/BetaPlannerTest.kt',
      'core/audio-engine/src/test/kotlin/com/nlsound/core/audio/GammaPlannerTest.kt',
      'note: unrelated line to prevent path-tree'
    ].join('\n') + '\n';
    const r3Long = mk({ mode: 'lossless' }).process(threeLong);
    assert.ok(r3Long.rules.includes('path-prefix'), `expected path-prefix on 3x long paths:\n${r3Long.text}`);
    assert.ok(r3Long.text.includes('$P/AlphaPlannerTest.kt'), r3Long.text);

    const threeShort = [
      'src/app/ui/pages/a.ts:1: ok',
      'src/app/ui/pages/b.ts:2: ok',
      'src/app/ui/pages/c.ts:3: ok'
    ].join('\n') + '\n';
    const r3Short = mk({ mode: 'lossless' }).process(threeShort);
    assert.ok(!r3Short.rules.includes('path-prefix'), `short 3x paths must not fold:\n${r3Short.text}`);
  });

  await t.test('Priority 2: repeat-block multi-line dedup and repeat-long-line self-ref cosmetic fix', () => {
    // 1. Multi-line repeated Gradle test failure block (debug + release + daemon log copies)
    const failBlock = [
      'MountStrategyFallbackTest > deploy on METAMODULE places OEM files under system and flags unmounted partition FAILED',
      '    java.lang.AssertionError at MountStrategyFallbackTest.kt:355',
      '',
      'MountStrategyFallbackTest > deploy on NOMOUNT_VFS writes skip_mount and uses nm rule add FAILED',
      '    java.util.NoSuchElementException at MountStrategyFallbackTest.kt:280'
    ];
    const gradleFail = [
      '> Task :core:root-engine:testDebugUnitTest',
      '',
      ...failBlock,
      '',
      '34 tests completed, 2 failed',
      '> Task :core:root-engine:testReleaseUnitTest FAILED',
      '',
      ...failBlock,
      '',
      '----- Last 20 lines from daemon log -----',
      ...failBlock,
      '',
      ...failBlock,
      'FAILURE: Build failed with an exception.'
    ].join('\n') + '\n';
    const rBlk = mk({ mode: 'smart' }).process(gradleFail);
    assert.ok(rBlk.rules.includes('repeat-block'), `rules: ${rBlk.rules}`);
    // First occurrence preserved verbatim; 3 duplicates replaced with preview markers
    assert.equal(rBlk.text.split('AssertionError at MountStrategyFallbackTest.kt:355').length - 1, 1);
    assert.equal(rBlk.text.split('[= repeat block above (').length - 1, 3, rBlk.text);
    assert.ok(rBlk.text.includes('FAILURE: Build failed with an exception.'));
    // Idempotent
    assert.equal(mk({ mode: 'smart' }).process(rBlk.text, { allowRefold: true }).text, rBlk.text);

    // Must NOT fire in lossless mode or on numbered grep/search lines
    assert.ok(!mk({ mode: 'lossless' }).process(gradleFail).rules.includes('repeat-block'));
    const numBlock = [
      '10: const alpha = computeSomethingVeryLongAndRepeatedForTestingBlockGuard(1);',
      '11: const beta = computeAnotherVeryLongAndRepeatedStatementForBlockGuard(2);',
      '12: const gamma = computeThirdVeryLongAndRepeatedStatementForBlockGuard(3);'
    ];
    const searchDup = ['fileA.ts', ...numBlock, 'fileB.ts', ...numBlock].join('\n') + '\n';
    assert.ok(!mk({ mode: 'smart' }).process(searchDup).rules.includes('repeat-block'));

    // 2. repeat-long-line avoids confusing self-reference (`410: [= same as L410]`) when same line num recurs
    const longPayload = 'A'.repeat(195) + ' detailed description payload';
    const sameNum = [
      'fileA.xml',
      `410: ${longPayload}`,
      'fileB.xml',
      `410: ${longPayload}`
    ].join('\n') + '\n';
    const rLong = mk({ mode: 'lossless' }).process(sameNum);
    assert.ok(rLong.rules.includes('repeat-long-line'), `rules: ${rLong.rules}`);
    assert.ok(rLong.text.includes('410: [= same as above ('), rLong.text);
    assert.ok(!rLong.text.includes('410: [= same as L410'), rLong.text);
  });

  await t.test('Priority 3: git-ops compacts git status --short, create/delete mode, git push banners, verbose hints, and --stat bars', () => {
    // 1. git status --short packing (lossless + smart)
    const statusShort = [
      ...Array.from({ length: 10 }, (_, i) => ` M core/root-engine/src/main/kotlin/com/app/File${i}.kt`),
      ...Array.from({ length: 4 }, (_, i) => `?? core/audio-engine/src/main/kotlin/com/app/New${i}.kt`)
    ].join('\n') + '\n';
    const rSt = mk({ mode: 'lossless' }).process(statusShort);
    assert.ok(rSt.rules.includes('git-ops'), `rules: ${rSt.rules}`);
    assert.ok(rSt.text.includes('File0.kt, File1.kt'), rSt.text);
    assert.ok(rSt.text.includes('New0.kt, New1.kt'), rSt.text);
    assert.equal(mk({ mode: 'lossless' }).process(rSt.text, { allowRefold: true }).text, rSt.text);

    // 2. git push remote PR banner stripped (preserving errors & refs) + create mode packed + --stat bar compacted
    const pushCommit = [
      '[feat/demo 661f38c] feat: add unified mount fallback',
      ' 12 files changed, 420 insertions(+), 15 deletions(-)',
      ' core/root-engine/src/main/kotlin/com/app/BigFile.kt | 224 ++++++++++++++++++++++',
      ...Array.from({ length: 6 }, (_, i) => ` create mode 100644 core/root-engine/src/main/kotlin/com/app/Mod${i}.kt`),
      'remote:',
      "remote: Create a pull request for 'feat/demo' on GitHub by visiting:",
      'remote:   https://github.com/org/repo/pull/new/feat/demo',
      'remote:',
      'remote: warning: branch protection active',
      'To https://github.com/org/repo',
      ' * [new branch] feat/demo -> feat/demo'
    ].join('\n') + '\n';
    const rPush = mk({ mode: 'smart' }).process(pushCommit);
    assert.ok(rPush.rules.includes('git-ops'), `rules: ${rPush.rules}`);
    assert.ok(!rPush.text.includes('Create a pull request'), rPush.text);
    assert.ok(!rPush.text.includes('/pull/new/feat/demo'), rPush.text);
    assert.ok(rPush.text.includes('remote: warning: branch protection active'), rPush.text);
    assert.ok(rPush.text.includes('* [new branch] feat/demo -> feat/demo'), rPush.text);
    assert.ok(rPush.text.includes('create 100644'), rPush.text);
    assert.ok(rPush.text.includes('BigFile.kt | 224 +'), rPush.text);
    assert.equal(mk({ mode: 'smart' }).process(rPush.text, { allowRefold: true }).text, rPush.text);

    // 3. Verbose git status hints stripped in smart mode (preserved in lossless)
    const verboseSt = [
      'On branch main',
      'Changes not staged for commit:',
      '  (use "git add <file>..." to update what will be committed)',
      '  (use "git restore <file>..." to discard changes in working directory)',
      '\tmodified:   src/a.mjs',
      'no changes added to commit (use "git add" and/or "git commit -a")'
    ].join('\n') + '\n';
    const rVSmart = mk({ mode: 'smart' }).process(verboseSt);
    assert.ok(rVSmart.rules.includes('git-ops'), `rules: ${rVSmart.rules}`);
    assert.ok(!rVSmart.text.includes('(use "git add'), rVSmart.text);
    assert.ok(rVSmart.text.includes('modified:'), rVSmart.text);
    assert.ok(!mk({ mode: 'lossless' }).process(verboseSt).rules.includes('git-ops'));
  });

  await t.test('Priority 4: df-mounts, json-bloat (K8s managedFields & GitHub API URLs), and val-dict quoted overlap filter', () => {
    // 1. df -h virtual mounts folded while keeping root, /data, and >=85% full mounts
    const dfOut = [
      'Filesystem      Size  Used Avail Use% Mounted on',
      '/dev/block/dm-0  10G  4.0G  6.0G  40% /',
      '/dev/block/dm-9 200G  120G   80G  60% /data',
      'tmpfs           6.0G  5.5G  512M  92% /dev/shm',
      ...Array.from({ length: 8 }, (_, i) => `/dev/block/loop${i}  24M   24M     0 100% /apex/com.android.mod${i}`),
      ...Array.from({ length: 4 }, (_, i) => `tmpfs           6.0G  1.0M  6.0G   1% /run/sub${i}`)
    ].join('\n') + '\n';
    const rDf = mk({ mode: 'smart' }).process(dfOut);
    assert.ok(rDf.rules.includes('df-mounts'), `rules: ${rDf.rules}`);
    assert.ok(rDf.text.includes('/data'), rDf.text);
    assert.ok(rDf.text.includes('92% /dev/shm'), 'high Use% virtual mount must be preserved');
    assert.ok(rDf.text.includes('12 virtual/system mounts omitted'), rDf.text);
    assert.equal(mk({ mode: 'smart' }).process(rDf.text, { allowRefold: true }).text, rDf.text);

    // 2. json-bloat strips K8s managedFields and GitHub API *_url boilerplate while keeping valid JSON & preserveJson untouched
    const ghObj = {
      id: 42,
      number: 7,
      title: 'Fix audio pipeline',
      state: 'open',
      html_url: 'https://github.com/org/repo/pull/7',
      user: {
        login: 'dev',
        id: 1,
        node_id: 'MDQ6VXNlcjE=',
        avatar_url: 'https://avatars.githubusercontent.com/u/1',
        gravatar_id: '',
        url: 'https://api.github.com/users/dev',
        html_url: 'https://github.com/dev',
        followers_url: 'https://api.github.com/users/dev/followers',
        following_url: 'https://api.github.com/users/dev/following{/other_user}',
        gists_url: 'https://api.github.com/users/dev/gists{/gist_id}',
        starred_url: 'https://api.github.com/users/dev/starred{/owner}{/repo}',
        subscriptions_url: 'https://api.github.com/users/dev/subscriptions',
        organizations_url: 'https://api.github.com/users/dev/orgs',
        repos_url: 'https://api.github.com/users/dev/repos',
        events_url: 'https://api.github.com/users/dev/events{/privacy}',
        received_events_url: 'https://api.github.com/users/dev/received_events'
      },
      metadata: {
        name: 'audio-svc',
        namespace: 'prod',
        managedFields: Array.from({ length: 4 }, (_, i) => ({
          manager: `controller-${i}`,
          operation: 'Update',
          apiVersion: 'v1',
          fieldsV1: { 'f:spec': { 'f:replicas': {}, 'f:template': { 'f:metadata': { 'f:labels': {} } } } }
        }))
      }
    };
    const ghRaw = JSON.stringify(ghObj, null, 2) + '\n';
    const rJson = mk({ mode: 'smart' }).process(ghRaw);
    assert.ok(rJson.rules.includes('json-bloat'), `rules: ${rJson.rules}`);
    const parsedOut = JSON.parse(rJson.text);
    assert.equal(parsedOut.html_url, 'https://github.com/org/repo/pull/7');
    assert.equal(parsedOut.user.login, 'dev');
    assert.equal(parsedOut.user.followers_url, undefined);
    assert.equal(parsedOut.user._omitted_urls, 11);
    assert.match(parsedOut.metadata.managedFields, /\[omitted managedFields: 4 entries\]/);
    // Vendor-neutral: also strips custom enterprise / GitLab HATEOAS *_url packs sharing an origin
    const glObj = {
      id: 99,
      title: 'Enterprise MR',
      web_url: 'https://git.corp.internal/org/app/-/merge_requests/99',
      notes_url: 'https://git.corp.internal/api/v4/projects/9/merge_requests/99/notes',
      commits_url: 'https://git.corp.internal/api/v4/projects/9/merge_requests/99/commits',
      changes_url: 'https://git.corp.internal/api/v4/projects/9/merge_requests/99/changes',
      pipelines_url: 'https://git.corp.internal/api/v4/projects/9/merge_requests/99/pipelines',
      approvals_url: 'https://git.corp.internal/api/v4/projects/9/merge_requests/99/approvals',
      discussions_url: 'https://git.corp.internal/api/v4/projects/9/merge_requests/99/discussions',
      description: 'Long enough payload body so total JSON exceeds the 800-byte bloat-stripping threshold cleanly.' + ' '.repeat(120)
    };
    const rGl = mk({ mode: 'smart' }).process(JSON.stringify(glObj, null, 2) + '\n');
    assert.ok(rGl.rules.includes('json-bloat'), `expected generic HATEOAS json-bloat:\n${rGl.text}`);
    const parsedGl = JSON.parse(rGl.text);
    assert.equal(parsedGl.web_url, glObj.web_url);
    assert.equal(parsedGl._omitted_urls, 6);
    // preserveJson (Code Mode) leaves raw JSON intact
    const rPres = mk({ mode: 'smart' }).process(ghRaw, { preserveJson: true });
    assert.equal(rPres.text, ghRaw);

    // 3. val-dict skips overlapping quoted substrings
    const overlap = [
      ...Array.from({ length: 8 }, (_, i) => `w${i}: msg '. If this is intentional, use ' x`),
      ...Array.from({ length: 6 }, (_, i) => `w2_${i}: msg ' due to a functional parameter type. If this is intentional, use ' y`)
    ].join('\n') + '\n';
    const rVal = mk({ mode: 'lossless' }).process(overlap);
    assert.ok(rVal.rules.includes('val-dict'));
    assert.ok(!rVal.text.includes('$V2 ='), `overlapping quoted literal should not create $V2:\n${rVal.text}`);
  });

  await t.test('v1.12.1 audit fixes: git-ops bare bars & recall threshold, single-file grep -n, duplicate (in path), 2-seg POSIX path-prefix', () => {
    // 1. git-ops uses bare +/-/+- bars and skips saveRaw / recall footer for decorative smart rewrites
    let rawSaves = 0;
    const mkSpy = () => createEngine(
      normalizeConfig({ mode: 'smart', rawCache: { enabled: true } }),
      { homeDir: '/home/dev', saveRaw: () => { rawSaves++; return { id: 'r111111111111', path: '/tmp/r111111111111.zst', compressed: true }; } }
    );
    const gitStat = [
      ' .github/workflows/build.yml |   6 +-',
      ' module.prop                 |   4 +-',
      ' src/overridify-scan.c       | 553 ++++++++++++++++++++++++++++++++++++++------',
      ' src/removed-helper.c        |  42 ------------------------',
      ' 4 files changed, 483 insertions(+), 122 deletions(-)'
    ].join('\n') + '\n';
    const rStat = mkSpy().process(gitStat, { cmd: 'git show --stat HEAD' });
    assert.ok(rStat.rules.includes('git-ops'), `rules: ${rStat.rules}`);
    assert.ok(rStat.text.includes('overridify-scan.c | 553 +-'), rStat.text);
    assert.ok(rStat.text.includes('removed-helper.c |  42 -'), rStat.text);
    assert.equal(rawSaves, 0, 'decorative git --stat compaction must not trigger saveRaw');
    assert.equal(rStat.rawPath, '');
    assert.ok(!rStat.text.includes('[full output:'), rStat.text);
    assert.ok(countTokensMetrics(gitStat, rStat.text).savedTokens > 0);
    assert.equal(mkSpy().process(rStat.text, { cmd: 'git show --stat HEAD', allowRefold: true }).text, rStat.text);

    // 2. engine standalone recall footer threshold: <160B saved skips saveRaw; >=160B saved emits footer
    let spyCalls = 0;
    const mkThresholdSpy = () => createEngine(
      normalizeConfig({ mode: 'smart', rawCache: { enabled: true } }),
      {
        homeDir: '/home/dev',
        saveRaw: () => { spyCalls++; return { id: 'r222222222222', path: '/tmp/r222222222222.zst', compressed: true }; },
        formatRecallLabel: (info) => `full output: outfold get ${info.id}`
      }
    );
    const smallLossy = [
      '[feat/a 1234567] test',
      'remote:',
      "remote: Create a pull request for 'feat/a' on GitHub by visiting:",
      'remote:   https://github.com/o/r/pull/new/feat/a',
      'To https://github.com/o/r',
      ' * [new branch] feat/a -> feat/a'
    ].join('\n') + '\n';
    const rSmall = mkThresholdSpy().process(smallLossy, { cmd: 'git push' });
    assert.equal(spyCalls, 0, '<160B smart rewrite must skip saveRaw and footer');
    assert.ok(!rSmall.text.includes('[full output:'), rSmall.text);

    const bigLossy = [
      '[feat/b 1234567] test',
      'remote:',
      "remote: Create a pull request for 'feat/b' on GitHub by visiting:",
      'remote:   https://github.com/org-long-name/repo-long-name/pull/new/feat/very-long-branch-name-that-exceeds-160-bytes-easily',
      'remote:',
      'To https://github.com/org-long-name/repo-long-name',
      ' * [new branch] feat/b -> feat/b'
    ].join('\n') + '\n';
    const rBig = mkThresholdSpy().process(bigLossy, { cmd: 'git push' });
    assert.ok(spyCalls === 1, `>=160B smart rewrite must call saveRaw (got ${spyCalls})`);
    assert.ok(rBig.text.includes('[full output: outfold get r222222222222]'), rBig.text);

    // 3. Single-file `grep -n` (match-only with heavy indent + duplicate matches)
    const grepMatch = [
      '1412:                        strcpy(q->res, "DEFAULT_FALSE");',
      '1424:                        strcpy(q->res, "DEFAULT_FALSE");',
      '1426:                        strcpy(q->res, "DEFAULT_TRUE");',
      '1435:                        strcpy(q->res, "DEFAULT_FALSE");',
      '1777:                    strcpy(q->res, "DEFAULT_FALSE");',
      '1779:                    strcpy(q->res, "DEFAULT_TRUE");'
    ].join('\n') + '\n';
    const rGrep = mk({ mode: 'smart' }).process(grepMatch, { cmd: 'grep -n DEFAULT_ src/scan.c' });
    assert.ok(rGrep.rules.includes('search-compact'), `rules: ${rGrep.rules}`);
    assert.ok(rGrep.text.includes('1412,1424,1435,1777: strcpy(q->res, "DEFAULT_FALSE");'), rGrep.text);
    assert.ok(rGrep.text.includes('1426,1779: strcpy(q->res, "DEFAULT_TRUE");'), rGrep.text);
    assert.ok(countTokensMetrics(grepMatch, rGrep.text).savedTokens > 0);
    assert.equal(mk({ mode: 'smart' }).process(rGrep.text, { cmd: 'grep -n DEFAULT_ src/scan.c', allowRefold: true }).text, rGrep.text);

    // Shape-only fallback (no grep in cmd)
    const rGrepShape = mk({ mode: 'smart' }).process(grepMatch, { cmd: 'sh run.sh' });
    assert.ok(rGrepShape.rules.includes('search-compact'), `shape-only rules: ${rGrepShape.rules}`);

    // Single-file `grep -n -C` context mode with `--` separator preserves relative nesting
    const grepCtx = [
      '10-        if (ok) {',
      '11:            doWork();',
      '12-        }',
      '--',
      '20-        if (err) {',
      '21:            fail();',
      '22-        }'
    ].join('\n') + '\n';
    const rGrepCtx = mk({ mode: 'smart' }).process(grepCtx, { cmd: 'grep -n -C 1 foo bar.c' });
    assert.ok(rGrepCtx.rules.includes('search-compact'), `rules: ${rGrepCtx.rules}`);
    assert.ok(rGrepCtx.text.includes('10- if (ok) {\n11:     doWork();\n12- }\n--\n'), rGrepCtx.text);
    assert.equal(mk({ mode: 'smart' }).process(rGrepCtx.text, { cmd: 'grep -n -C 1 foo bar.c', allowRefold: true }).text, rGrepCtx.text);

    // Negative: timestamps must NOT trigger single-file grep -n
    const tsLog = [
      '12:34:56 info started',
      '12:34:57 info running',
      '12:34:58 info running',
      '12:34:59 info running',
      '12:35:00 info done',
      '12:35:01 info closed'
    ].join('\n') + '\n';
    assert.ok(!mk({ mode: 'smart' }).process(tsLog, { cmd: 'app.log' }).rules.includes('search-compact'));

    // 4. Redundant single-file header suppression under `## Query 1 ... (in <long path>)`
    const longPath = 'core/root-engine/src/main/kotlin/com/nlsound/core/root/PureKotlinRootOps.kt';
    const dupHdrSearch = [
      `## Query 1 [regex] diskLibsPresent|loadedLibs (in ${longPath})`,
      longPath,
      '1762: val loadedLibs = findLoadedDolbyLibraries()',
      '1763: val diskLibsPresent = hasDolbyLibsOnDisk()'
    ].join('\n') + '\n';
    const rDupHdr = mk({ mode: 'smart' }).process(dupHdrSearch, { cmd: 'mcp_agy-fast_fast_batch_search' });
    assert.ok(rDupHdr.rules.includes('search-compact'), `rules: ${rDupHdr.rules}`);
    assert.equal(rDupHdr.text.split(longPath).length - 1, 1, `expected path once:\n${rDupHdr.text}`);
    assert.equal(mk({ mode: 'smart' }).process(rDupHdr.text, { cmd: 'mcp_agy-fast_fast_batch_search', allowRefold: true }).text, rDupHdr.text);

    // 5. 2-segment POSIX absolute path-prefix (>=10 hits, len >=12, positive BPE savings)
    const libs = Array.from({ length: 12 }, (_, i) => `    /system/lib64/libaudio_component_${i}.so`).join('\n') + '\n';
    const rLibs = mk({ mode: 'lossless' }).process(libs);
    assert.ok(rLibs.rules.includes('path-prefix'), `expected path-prefix on 12x /system/lib64/:\n${rLibs.text}`);
    assert.ok(rLibs.text.includes('$P = /system/lib64'), rLibs.text);
    assert.ok(countTokensMetrics(libs, rLibs.text).savedTokens > 0);
    assert.equal(mk({ mode: 'lossless' }).process(rLibs.text, { allowRefold: true }).text, rLibs.text);

    // Negative: <10 hits or relative 2-segment paths must NOT fold
    const fewBins = Array.from({ length: 6 }, (_, i) => `    /system/bin/tool_${i}`).join('\n') + '\n';
    const rFewBins = mk({ mode: 'lossless' }).process(fewBins);
    assert.ok(!rFewBins.rules.includes('path-prefix'), rFewBins.text);
    assert.ok(countTokensMetrics(fewBins, rFewBins.text).savedTokens >= 0);

    const relTwoSeg = Array.from({ length: 15 }, (_, i) => `    foo/bar/item_${i}.txt`).join('\n') + '\n';
    const rRelTwoSeg = mk({ mode: 'lossless' }).process(relTwoSeg);
    assert.ok(!rRelTwoSeg.rules.includes('path-prefix'), rRelTwoSeg.text);

    // 6. compiler-diag -> grep-group idempotency (gutter removal makes same-file diagnostics adjacent)
    const fp = '/home/dev/overridify/src/overridify-scan.c';
    const clangMulti = [
      `${fp}:2761:36: warning: bitwise comparison always evaluates to false [-Wtautological-bitwise-compare]`,
      ' 2761 | if ((ci & 0xFFE00C00u) == 0x1A9F0400u) {',
      '      | ~~~~~~~~~~~~~~~~~~~^~~~~~~~~~~~~~',
      `${fp}:3208:36: error: use of undeclared identifier 'g_use_regex'`,
      ' 3208 | if (!g_use_regex) return 0;',
      '      |      ^~~~~~~~~~~',
      `${fp}:3208:60: error: use of undeclared identifier 'g_regex'`,
      ' 3208 | if (regexec(&g_regex, p, 0, NULL, 0) == 0) return 1;',
      '      |             ^~~~~~~',
      `${fp}:3485:40: error: use of undeclared identifier 'g_use_regex'`,
      ' 3485 | if (g_use_regex) return 2;',
      '      |     ^~~~~~~~~~~',
      `${fp}:3485:64: error: use of undeclared identifier 'g_regex'`,
      ' 3485 | if (regexec(&g_regex, p, 0, NULL, 0) != 0) continue;',
      '      |             ^~~~~~~',
      '1 warning and 4 errors generated.'
    ].join('\n') + '\n';
    const rClang = mk({ mode: 'smart' }).process(clangMulti, { cmd: 'clang -c scan.c' });
    assert.ok(rClang.rules.includes('compiler-diag'), `rules: ${rClang.rules}`);
    assert.ok(rClang.rules.includes('grep-group'), `rules: ${rClang.rules}`);
    assert.ok(countTokensMetrics(clangMulti, rClang.text).savedTokens > 0);
    assert.equal(mk({ mode: 'smart' }).process(rClang.text, { cmd: 'clang -c scan.c', allowRefold: true }).text, rClang.text);
    assert.equal(
      mk({ mode: 'smart' }).process(rClang.text, { cmd: 'clang -c scan.c 2>&1 | grep -v note', allowRefold: true }).text,
      rClang.text
    );
  });
});
