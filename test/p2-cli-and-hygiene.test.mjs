import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEngine } from '../src/core/engine.mjs';
import { normalizeConfig } from '../src/config/schema.mjs';
import { purgeStateDb, readLowSavingsCandidates, recordStat, withStateDb } from '../src/storage/index.mjs';

const mkEngine = () => createEngine(normalizeConfig({ rawCache: { enabled: false } }));

test('P2 Smart CLI Rules: gcc/clang gutters, cmake/xcode, terraform, nix, flutter & multi-table SQL', async (t) => {
  await t.test('gcc/clang keeps first error gutter and all error/fatal/warning lines while stripping excess carets', () => {
    const raw = [
      'src/a.cc:10:5: error: use of undeclared identifier "foo"',
      '   10 |   return foo();',
      '      |          ^~~',
      'src/a.cc:22:9: warning: unused variable "tmp" [-Wunused-variable]',
      '   22 |   int tmp = 1;',
      '      |       ^~~',
      'src/b.cc:31:3: warning: comparison of integers of different signs [-Wsign-compare]',
      '   31 |   if (i < vec.size())',
      '      |       ~ ^ ~~~~~~~~~~',
      'src/c.cc:44:12: error: no matching function for call to "bar"',
      '   44 |   bar(1, 2);',
      '      |   ^~~',
      'src/c.cc:50:1: fatal error: too many errors emitted, stopping now'
    ].join('\n') + '\n';

    const res = mkEngine().process(raw, { cmd: 'clang++ -c src/a.cc', tool: 'shell' });
    assert.equal(res.changed, true);
    assert.ok(res.rules.includes('compiler-diag'));
    // First error's snippet + caret preserved
    assert.match(res.text, /return foo\(\);/);
    // All diagnostic headlines preserved (errors, warnings, fatal error)
    assert.match(res.text, /error: use of undeclared identifier/);
    assert.match(res.text, /warning: unused variable/);
    assert.match(res.text, /warning: comparison of integers/);
    assert.match(res.text, /error: no matching function/);
    assert.match(res.text, /fatal error: too many errors emitted/);
    // Excess warning/later gutters stripped
    assert.doesNotMatch(res.text, /int tmp = 1;/);
    assert.doesNotMatch(res.text, /if \(i < vec\.size\(\)\)/);
  });

  await t.test('cmake percent progress and xcodebuild chatter fold while keeping errors and BUILD FAILED', () => {
    const cmake = [
      '-- Detecting C compiler ABI info - done',
      '-- Check for working C compiler: /usr/bin/cc - skipped',
      '-- Detecting C compile features - done',
      '-- Detecting CXX compiler ABI info - done',
      '-- Check for working CXX compiler: /usr/bin/c++ - skipped',
      '-- Detecting CXX compile features - done',
      '[ 10%] Building CXX object CMakeFiles/app.dir/src/a.cpp.o',
      '[ 25%] Building CXX object CMakeFiles/app.dir/src/b.cpp.o',
      '[ 40%] Building CXX object CMakeFiles/app.dir/src/c.cpp.o',
      '[ 60%] Building CXX object CMakeFiles/app.dir/src/d.cpp.o',
      '[ 80%] Building CXX object CMakeFiles/app.dir/src/e.cpp.o',
      '[100%] Linking CXX executable app'
    ].join('\n') + '\n';
    const rCmake = mkEngine().process(cmake, { cmd: 'cmake --build build', tool: 'shell' });
    assert.ok(rCmake.rules.includes('build-progress'));
    assert.match(rCmake.text, /build progress steps collapsed/);
    assert.match(rCmake.text, /Linking CXX executable app/);

    const xcode = [
      'CompileSwift normal arm64 /Users/dev/App/A.swift (in target App)',
      '    cd /Users/dev/App',
      '    export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer',
      '    /Applications/Xcode.app/Contents/Developer/Toolchains/swiftc -c A.swift',
      'CompileSwift normal arm64 /Users/dev/App/B.swift (in target App)',
      '    cd /Users/dev/App',
      '    /Applications/Xcode.app/Contents/Developer/Toolchains/swiftc -c B.swift',
      '/Users/dev/App/B.swift:14:9: error: cannot find "missingVar" in scope',
      '** BUILD FAILED **'
    ].join('\n') + '\n';
    const rXc = mkEngine().process(xcode, { cmd: 'xcodebuild -scheme App build', tool: 'shell' });
    assert.ok(rXc.rules.includes('build-progress'));
    assert.match(rXc.text, /Xcode build steps collapsed/);
    assert.match(rXc.text, /error: cannot find "missingVar" in scope/);
    assert.match(rXc.text, /\*\* BUILD FAILED \*\*/);
  });

  await t.test('terraform refresh/init, nix store fetch lists & flutter pub chatter fold safely', () => {
    const tf = [
      '- Finding hashicorp/aws versions matching "~> 5.0"...',
      '- Installing hashicorp/aws v5.31.0...',
      '- Installed hashicorp/aws v5.31.0 (signed by HashiCorp)',
      '- Finding hashicorp/random versions matching "~> 3.0"...',
      '- Installing hashicorp/random v3.6.0...',
      '- Installed hashicorp/random v3.6.0 (signed by HashiCorp)',
      'aws_vpc.main: Refreshing state... [id=vpc-123]',
      'aws_subnet.a: Refreshing state... [id=subnet-1]',
      'aws_subnet.b: Refreshing state... [id=subnet-2]',
      'aws_security_group.web: Refreshing state... [id=sg-1]',
      'aws_instance.web: Refreshing state... [id=i-1]',
      'aws_iam_role.app: Refreshing state... [id=role-1]',
      '  + resource "aws_s3_bucket" "logs" {}',
      'Plan: 1 to add, 0 to change, 0 to destroy.'
    ].join('\n') + '\n';
    const rTf = mkEngine().process(tf, { cmd: 'terraform plan', tool: 'shell' });
    assert.ok(rTf.rules.includes('build-progress'));
    assert.match(rTf.text, /\+ resource "aws_s3_bucket" "logs"/);
    assert.match(rTf.text, /Plan: 1 to add/);

    const nix = [
      'these 8 paths will be fetched:',
      "  /nix/store/0123456789abcdefghij0123456789ab-glibc-2.39",
      "  /nix/store/1123456789abcdefghij0123456789ab-gcc-13.2.0",
      "  /nix/store/2123456789abcdefghij0123456789ab-openssl-3.0",
      "  /nix/store/3123456789abcdefghij0123456789ab-zlib-1.3.1",
      "  /nix/store/4123456789abcdefghij0123456789ab-curl-8.7.1",
      "  /nix/store/5123456789abcdefghij0123456789ab-git-2.44.0",
      "copying path '/nix/store/0123456789abcdefghij0123456789ab-glibc-2.39' from 'https://cache.nixos.org'...",
      'error: builder for derivation failed with exit code 1'
    ].join('\n') + '\n';
    const rNix = mkEngine().process(nix, { cmd: 'nix build', tool: 'shell' });
    assert.ok(rNix.rules.includes('build-progress'));
    assert.match(rNix.text, /error: builder for derivation failed/);

    const pub = [
      '+ async 2.11.0',
      '+ boolean_selector 2.1.1',
      '+ characters 1.3.0',
      '+ clock 1.1.1',
      '+ collection 1.18.0',
      '+ http 1.2.1',
      'Got dependencies!'
    ].join('\n') + '\n';
    const rPub = mkEngine().process(pub, { cmd: 'flutter pub get', tool: 'shell' });
    assert.ok(rPub.rules.includes('build-progress'));
    assert.match(rPub.text, /Got dependencies!/);
  });

  await t.test('multi-statement mysql ASCII tables keep all tables and drop redundant row-count footers', () => {
    const mkTbl = (prefix) => [
      '+----+----------+',
      '| id | name     |',
      '+----+----------+',
      ...Array.from({ length: 7 }, (_, i) => `| ${i + 1}  | ${prefix}_${i + 1}   |`),
      '+----+----------+',
      '7 rows in set (0.01 sec)'
    ].join('\n');
    const raw = `${mkTbl('user')}\n\n${mkTbl('role')}\n`;
    const res = mkEngine().process(raw, { cmd: 'mysql -e "SELECT 1; SELECT 2;"', tool: 'shell' });
    assert.ok(res.rules.includes('ascii-table'));
    assert.equal((res.text.match(/\[Table: 7 rows/g) || []).length, 2);
    assert.match(res.text, /user_7/);
    assert.match(res.text, /role_7/);
    assert.doesNotMatch(res.text, /7 rows in set \(0\.01 sec\)/);
  });
});

test('P2 Infrastructure: impact-scored low-savings ranking and SQLite WAL symlink-safe hygiene', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold-p2-db-'));
  const env = { ...process.env, HOME: tmp, XDG_CONFIG_HOME: path.join(tmp, '.config'), OUTFOLD_HOME: path.join(tmp, '.outfold') };
  try {
    // Low-savings impact ranking: bucket B has higher remaining out_tokens than bucket A
    recordStat({
      host: 'cli', mode: 'smart', tool: 'shell', cmd: 'tool-a run',
      rawChars: 1500, outChars: 1400, savedChars: 100,
      rawText: 'a '.repeat(750), cleanedText: 'a '.repeat(700)
    }, env);
    recordStat({
      host: 'cli', mode: 'smart', tool: 'shell', cmd: 'tool-b run',
      rawChars: 3000, outChars: 2800, savedChars: 200,
      rawText: 'x1 y2 z3 '.repeat(333), cleanedText: 'x1 y2 z3 '.repeat(311)
    }, env);

    const cands = readLowSavingsCandidates(5, env);
    assert.ok(cands.length >= 2);
    assert.equal(cands[0].bucket, 'tool-b');
    assert.ok(cands[0].impactTokens > cands[1].impactTokens);

    // SQLite WAL sidecar cleanup & symlink refusal
    const stateDir = path.join(tmp, '.outfold', 'state');
    const walFile = path.join(stateDir, 'outfold.db-wal');
    const shmFile = path.join(stateDir, 'outfold.db-shm');
    fs.writeFileSync(walFile, 'dummy-wal');
    fs.writeFileSync(shmFile, 'dummy-shm');

    const purged = purgeStateDb(env);
    assert.ok(purged.removed >= 1);
    assert.equal(fs.existsSync(purged.dbFile), false);
    assert.equal(fs.existsSync(walFile), false);
    assert.equal(fs.existsSync(shmFile), false);

    // Symlink safety: withStateDb & purgeStateDb refuse to follow/delete a symlinked outfold.db
    if (process.platform !== 'win32') {
      const target = path.join(tmp, 'victim.txt');
      fs.writeFileSync(target, 'do-not-touch');
      fs.symlinkSync(target, purged.dbFile);
      const res = withStateDb(env, () => 'opened', { create: true, fallback: 'refused' });
      assert.equal(res, 'refused');
      const p2 = purgeStateDb(env);
      assert.equal(p2.skippedSymlinks, 1);
      assert.equal(fs.readFileSync(target, 'utf8'), 'do-not-touch');
      fs.unlinkSync(purged.dbFile);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
