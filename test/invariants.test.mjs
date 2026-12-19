import test from 'node:test';
import assert from 'node:assert/strict';
import { createEngine, isBinaryBuffer } from '../src/core/engine.mjs';
import { normalizeConfig } from '../src/config/schema.mjs';

const FIXTURES = {
  ansiAndRepeats: '\x1b[32mOK\x1b[0m\n' + 'same_warning_line_payload\n'.repeat(8),
  pureJson: JSON.stringify(Array.from({ length: 18 }, (_, i) => ({ id: i, name: `item_${i}`, status: 'active', url: `https://api.example.com/v1/items/${i}` })), null, 2) + '\n',
  unifiedDiff: [
    'diff --git a/src/app.ts b/src/app.ts',
    '--- a/src/app.ts',
    '+++ b/src/app.ts',
    '@@ -10,4 +10,4 @@ function demo() {',
    '   const a = "keep    4 spaces";',
    '-  const oldVal = 1;',
    '+  const newVal = 2;',
    '   return newVal;',
    '}'
  ].join('\n') + '\n',
  pathList: Array.from({ length: 10 }, (_, i) => `/workspace/project/src/main/kotlin/com/app/Feature${i}.kt`).join('\n') + '\n',
  gradleBuild: [
    ...Array.from({ length: 15 }, (_, i) => `> Task :mod${i}:compileKotlin UP-TO-DATE`),
    '> Task :app:compileDebugKotlin FAILED',
    'e: file:///src/Main.kt:12:5 Unresolved reference: foo',
    'BUILD FAILED in 8s'
  ].join('\n') + '\n',
  pythonTb: [
    'Traceback (most recent call last):',
    '  File "/opt/app/main.py", line 10, in run',
    '    call()',
    ...Array.from({ length: 6 }, (_, i) => `  File "/usr/lib/python3.12/site-packages/pkg/m${i}.py", line ${20 + i}, in f\n    step()`),
    'ValueError: bad payload'
  ].join('\n') + '\n',
  hexdump: [
    '00000000: 7f45 4c46 0201 0100 0000 0000 0000 0000  .ELF............',
    ...Array.from({ length: 8 }, (_, i) => `000000${(i + 1).toString(16)}0: 0000 0000 0000 0000 0000 0000 0000 0000  ................`),
    '00000090: dead beef 0102 0304 0506 0708 090a 0b0c  ................'
  ].join('\n') + '\n',
  longText: Array.from({ length: 500 }, (_, i) => `unique-log-entry-${i}-${'x'.repeat(30)}`).join('\n') + '\n'
};

test('Engine invariants: determinism, idempotency, non-expansion, and safety', async (t) => {
  const smartEngine = createEngine(normalizeConfig({ mode: 'smart', budgets: { maxChars: 6000, maxLines: 120 }, rawCache: { enabled: false } }), {
    homeDir: '/home/tester'
  });
  const losslessEngine = createEngine(normalizeConfig({ mode: 'lossless' }), { homeDir: '/home/tester' });
  const offEngine = createEngine(normalizeConfig({ mode: 'off' }), { homeDir: '/home/tester' });

  await t.test('determinism: running twice on identical input yields byte-identical output', () => {
    for (const [name, sample] of Object.entries(FIXTURES)) {
      const a = smartEngine.process(sample);
      const b = smartEngine.process(sample);
      assert.equal(a.text, b.text, `smart determinism failed on ${name}`);
      assert.deepEqual(a.rules, b.rules, `smart rules determinism failed on ${name}`);

      const la = losslessEngine.process(sample);
      const lb = losslessEngine.process(sample);
      assert.equal(la.text, lb.text, `lossless determinism failed on ${name}`);
    }
  });

  await t.test('idempotency: filtering already-filtered output does not mutate it further or expand it', () => {
    for (const [name, sample] of Object.entries(FIXTURES)) {
      const once = smartEngine.process(sample);
      const twice = smartEngine.process(once.text);
      assert.equal(twice.text, once.text, `smart idempotency failed on ${name}`);
      assert.ok(once.outChars <= once.rawChars, `non-expansion failed on ${name}`);
    }
  });

  await t.test('mode=off is exact byte-for-byte passthrough', () => {
    for (const sample of Object.values(FIXTURES)) {
      const r = offEngine.process(sample);
      assert.equal(r.text, sample);
      assert.equal(r.changed, false);
      assert.deepEqual(r.rules, []);
    }
  });

  await t.test('mode=lossless keeps valid JSON, intact diff hunks, and never applies lossy folding', () => {
    const rJson = losslessEngine.process(FIXTURES.pureJson);
    assert.deepEqual(JSON.parse(rJson.text), JSON.parse(FIXTURES.pureJson));
    assert.ok(!rJson.rules.includes('json-table'));

    const rDiff = losslessEngine.process(FIXTURES.unifiedDiff);
    assert.ok(rDiff.text.includes('   const a = "keep    4 spaces";'));

    const rLong = losslessEngine.process(FIXTURES.longText);
    assert.ok(!rLong.rules.includes('head-tail-fold'));
    assert.ok(!rLong.rules.includes('char-budget'));
  });

  await t.test('Code Mode preserveJson keeps valid whole JSON byte-for-byte while still filtering non-JSON', () => {
    const rJson = smartEngine.process(FIXTURES.pureJson, { preserveJson: true });
    assert.equal(rJson.text, FIXTURES.pureJson);
    assert.equal(rJson.changed, false);

    const rText = smartEngine.process(FIXTURES.ansiAndRepeats, { preserveJson: true });
    assert.equal(rText.changed, true);
    assert.ok(rText.rules.includes('repeat-lines'));
  });

  await t.test('foreign-plugin spill outputs are skipped without double-folding', () => {
    const foreign = 'Line 1\nLine 2\nFull output saved: /tmp/mcp-spill.txt\n' + 'dup\n'.repeat(10);
    const r = smartEngine.process(foreign);
    assert.equal(r.text, foreign);
    assert.equal(r.changed, false);
  });

  await t.test('binary detection catches ELF / NUL payloads and passes UTF-8 text', () => {
    assert.equal(isBinaryBuffer(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0xff])), true);
    assert.equal(isBinaryBuffer(Buffer.from('Привет мир 🚀\nconst x = 42;\n', 'utf8')), false);
  });
});
