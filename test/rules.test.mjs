import test from 'node:test';
import assert from 'node:assert/strict';
import { createEngine } from '../src/core/engine.mjs';
import { CATEGORIES, OPT_IN_RULES, DEFAULT_RULE_COUNT } from '../src/core/registry.mjs';
import { normalizeConfig } from '../src/config/schema.mjs';

test('Rule modules, category gating, and ReDoS performance guard', async (t) => {
  const mk = (patch = {}) => createEngine(normalizeConfig({ rawCache: { enabled: false }, ...patch }), { homeDir: '/home/dev' });

  await t.test('registry exposes 9 categories and 69 default + 5 opt-in rules', () => {
    assert.equal(CATEGORIES.length, 9);
    assert.equal(DEFAULT_RULE_COUNT, 69);
    assert.equal(OPT_IN_RULES.length, 5);
    assert.deepEqual(
      OPT_IN_RULES.map((r) => r.id),
      ['hidden-unicode', 'cred-file-redact', 'prompt-injection-warn', 'numeric-template', 'cross-output-dedup']
    );
    assert.equal(OPT_IN_RULES[3].experimental, true);
    assert.equal(OPT_IN_RULES[4].experimental, true);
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

  await t.test('v1.4.0: experimental opt-in numeric-template (off by default, skips code/errors, idempotent)', () => {
    const metrics = Array.from(
      { length: 10 },
      (_, i) => `worker=${String(i + 1).padStart(2, '0')} latency_ms=${(14 + i * 0.3).toFixed(1)} ops_sec=${9400 + i * 7}`
    ).join('\n') + '\n';
    const off = mk({ mode: 'smart' }).process(metrics);
    assert.ok(!off.rules.includes('numeric-template'));

    const onEng = mk({ mode: 'smart', rules: { enabled: ['numeric-template'] } });
    const on = onEng.process(metrics);
    assert.ok(on.rules.includes('numeric-template'));
    assert.ok(on.text.includes('[numeric-template: 10 rows | # = varying cols]'));
    assert.equal(onEng.process(on.text, { allowRefold: true }).text, on.text);

    const codeLines = Array.from({ length: 8 }, (_, i) => `${10 + i}: const value = ${i * 10};`).join('\n') + '\n';
    assert.ok(!onEng.process(codeLines).rules.includes('numeric-template'));
  });

  await t.test('v1.4.0: experimental opt-in cross-output-dedup (off by default, shell-only, skips MCP, protects errors)', () => {
    const base = Array.from({ length: 24 }, (_, i) => `service line ${String(i + 1).padStart(2, '0')}: module_${i % 6} status healthy and synchronized`);
    const run1 = [...base, 'ERROR initial warmup timeout on node_2'].join('\n') + '\n';
    const run2 = [...base.slice(0, 22), 'updated line tick=2', 'ERROR second run timeout on node_3'].join('\n') + '\n';

    const off = mk({ mode: 'smart' }).process(run1, { tool: 'shell', recentNs: 't1' });
    assert.ok(!off.rules.includes('cross-output-dedup'));

    const mem = new Map();
    const hashLine = (l) => `h:${l}`;
    const onEng = createEngine(
      normalizeConfig({ mode: 'smart', rawCache: { enabled: false }, rules: { enabled: ['cross-output-dedup'] } }),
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
    const r1 = onEng.process(run1, { tool: 'shell', recentNs: 'nsA' });
    assert.ok(!r1.rules.includes('cross-output-dedup'));
    const rMcp = onEng.process(run2, { tool: 'mcp_custom_search', recentNs: 'nsA' });
    assert.ok(!rMcp.rules.includes('cross-output-dedup'));
    const r2 = onEng.process(run2, { tool: 'shell', recentNs: 'nsA' });
    assert.ok(r2.rules.includes('cross-output-dedup'));
    assert.ok(r2.text.includes('repeated from recent shell output)'));
    assert.ok(r2.text.includes('ERROR second run timeout on node_3'));
    assert.equal(onEng.process(r2.text, { tool: 'shell', recentNs: 'nsA', allowRefold: true }).text, r2.text);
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
});
