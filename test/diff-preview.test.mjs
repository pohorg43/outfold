import test from 'node:test';
import assert from 'node:assert/strict';
import { createEngine } from '../src/core/engine.mjs';
import { enforcePostGuards } from '../src/core/guards.mjs';
import { foldDiffToBudget } from '../src/rules/budgets.mjs';

// Self-contained copy of synthetic/git/oversize.txt from the audit corpus.
const oversize = [
  'diff --git a/a b/a', '--- a/a', '+++ b/a', '@@ -1 +1,801 @@', '-old',
  ...Array.from({ length: 801 }, (_, i) =>
    `+  addRule("key${i + 1}", "${i === 729 ? 'SHIPPING_BUG' : 'always'}", { enabled: false });`)
];

const rawPath = `/cache/${'long-dir/'.repeat(24)}raw.txt`;
for (const [maxChars, maxLines] of [[9200, 220], [16000, 300], [24000, 400]]) {
  test(`oversized git diff: tail and a single raw link fit ${maxChars}/${maxLines}`, () => {
    const out = preview(oversize, { maxChars, maxLines, recallNote: `full output: ${rawPath}` });
    const text = out.join('\n');
    assert.ok(text.includes('SHIPPING_BUG'), 'missing change near the end of the hunk');
    assert.ok(text.includes(oversize[5]) && text.includes(oversize.at(-1)));
    assert.ok(text.startsWith('[diff-budget: 1 file(s), +801/-1; non-applicable preview'));
    assert.ok(!/^(?:@@ |diff --git |--- |\+\+\+ )/m.test(text));
    assert.equal(text.split(rawPath).length, 2);
  });
}

test('smart engine saves the original once and leaves its preview alone on re-entry', () => {
  const raw = oversize.join('\n') + '\n';
  let saves = 0;
  const engine = createEngine({ mode: 'smart', budgets: { maxChars: 9200, maxLines: 220 } }, {
    saveRaw(text) {
      assert.equal(text, raw);
      saves++;
      return { path: rawPath };
    }
  });
  const result = engine.process(raw, { cmd: 'git diff' });
  assert.ok(result.rules.includes('diff-budget'));
  assert.equal(result.rawPath, rawPath);
  assert.ok(result.text.includes('SHIPPING_BUG') && result.text.length <= 9200);
  assert.equal(result.text.split(rawPath).length, 2);
  const second = engine.process(result.text, { allowRefold: true });
  assert.equal(second.text, result.text, second.rules.join(', '));
  assert.equal(saves, 1);
});

function preview(lines, options) {
  const rules = new Set();
  const out = foldDiffToBudget(lines, rules, options);
  assert.ok(out && rules.has('diff-budget'));
  assert.ok(out.length <= (options.maxLines ?? Infinity));
  assert.ok(out.join('\n').length + 1 <= options.maxChars);
  assert.ok(out[0].includes('non-applicable preview'));
  return out;
}

test('whole hunks survive a huge earlier change, including header-like data and no-newline markers', () => {
  const later = ['@@ -8,2 +108,2 @@ label', '--- old text', '+++ new text', ' context  ', '\\ No newline at end of file'];
  const last = ['@@ -0,0 +1 @@', '+last file'];
  const input = [
    'commit 12345678', 'x'.repeat(4000),
    'diff --git a/main b/main', '--- a/main', '+++ b/main', '@@ -0,0 +1,100 @@',
    ...Array.from({ length: 100 }, (_, i) => `+row ${i} ${'🟢'.repeat(20)}`),
    ...later, '--- /dev/null', '+++ b/created', ...last
  ];
  const recallNote = `partial raw (1/2 MB): /${'dir/'.repeat(80)}r.txt`;
  const out = preview(input, { maxChars: 1200, maxLines: 30, recallNote });
  const text = out.join('\n');
  assert.ok(out[0].startsWith('[diff-budget: 2 file(s), +102/-1'));
  assert.equal(text.split(recallNote).length, 2);
  assert.ok(text.includes('main') && text.includes('created') && text.includes('+row 99 '));
  assert.deepEqual(out.filter(l => l.startsWith('@@ ')), [later[0], last[0]]);
  for (const hunk of [later, last]) assert.ok(text.includes(hunk.join('\n')));
});

test('share both budgets across files, even when no hunk fits; quote only complete lines with accurate ranges', () => {
  const files = ['alpha', 'beta', 'gamma'];
  const bodies = files.map(name => Array.from({ length: 60 }, (_, i) => `+${name} changed row ${i} 🟢`));
  const input = files.flatMap((name, i) => [`--- a/${name}`, `+++ b/${name}`, '@@ -0,0 +1,60 @@', ...bodies[i]]);
  for (const options of [{ maxChars: 1300 }, { maxChars: Infinity, maxLines: 25 }]) {
    const out = preview(input, options);
    assert.ok(out[0].includes('raw unavailable'));
    assert.ok(!out.some(line => line.startsWith('@@ ')));
    for (const body of bodies) assert.ok(out.includes(`| ${body.at(-1)}`));
    let quoted = 0;
    for (const [i, line] of out.entries()) {
      const match = line.match(/non-applicable fragment: -0,0 \+1,60; body lines (\d+)-(\d+)\/60/);
      if (!match) continue;
      const start = Number(match[1]) - 1;
      const end = Number(match[2]);
      const part = out.slice(i + 1, i + 1 + end - start);
      assert.ok(part.length && bodies.some(body => body.slice(start, end).map(l => `| ${l}`).join('\n') === part.join('\n')));
      quoted += part.length;
    }
    assert.equal(quoted, out.filter(l => l.startsWith('| ')).length);
    assert.equal(foldDiffToBudget(out, new Set(), { maxChars: 100 }), null);
  }
});

test('a single expensive tail row cannot crowd out a later file that fits whole', () => {
  const last = ['@@ -1 +1 @@', '-before', '+after in the small file'];
  const lines = [
    '--- a/large', '+++ b/large', '@@ -0,0 +1,4 @@',
    '+first', `+${'x'.repeat(1500)}`, '+near tail', `+${'y'.repeat(780)}`,
    '--- a/small', '+++ b/small', ...last
  ];
  const out = preview(lines, { maxChars: 1000 });
  assert.ok(out.join('\n').includes(last.join('\n')));
  assert.ok(out.includes('| +near tail'));
});

test('a long series of hunks keeps whole changes from both ends, in source order', () => {
  const hunks = Array.from({ length: 40 }, (_, i) => [`@@ -${i + 1} +${i + 1} @@`, `-old ${i}`, `+new ${i}`]);
  const out = preview(['--- a/file', '+++ b/file', ...hunks.flat()], { maxChars: 1000, maxLines: 20 });
  const visible = out.filter(line => line.startsWith('@@ '));
  assert.equal(visible[0], hunks[0][0]);
  assert.equal(visible.at(-1), hunks.at(-1)[0]);
  const expected = hunks.filter(h => visible.includes(h[0]));
  assert.ok(out.join('\n').includes(expected.flat().join('\n')));
});

test('short bodies do not masquerade as complete hunks after diff-hdr hoists the prefix', () => {
  const files = Array.from({ length: 10 }, (_, i) => `app/src/main/java/example/features/area/Screen${i}.kt`);
  const text = files.flatMap(path => [
    `diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`,
    '@@ -1,4 +1,4 @@', `-${'x'.repeat(80)}`, `+${'y'.repeat(80)}`
  ]).join('\n') + '\n';
  const engine = createEngine({ rawCache: { enabled: false }, budgets: { maxChars: 1400, maxLines: 220 } });
  const result = engine.process(text);
  assert.ok(result.text.startsWith('[diff-budget: 10 file(s), +10/-10; non-applicable preview'));
  assert.ok(!/^@@ /m.test(result.text));
  assert.ok(result.text.includes('Screen0.kt') && result.text.includes('Screen9.kt'));
  assert.ok(result.text.length <= 1400);
  const second = engine.process(result.text, { allowRefold: true });
  assert.equal(second.text, result.text, second.rules.join(', '));
});

test('skip an indivisible long line without inventing a complete hunk or cutting Unicode', () => {
  const lines = [
    '--- a/name', '+++ b/name', '@@ -1 +1,7 @@', '-before', `+${'🧪'.repeat(3000)}`,
    '+two', '+three', '+four', '+five', '+six', '+tail', '@@ -8,2 +9,2 @@', '-short', '+incomplete'
  ];
  const out = preview(lines, { maxChars: 1000 });
  assert.ok(out.includes('| +tail'));
  assert.ok(!out.some(l => l.startsWith('@@ ') || l.includes('🧪') || l.includes('\uFFFD')));
});

test('a line-only budget sees the real patch before generic repeat and log rules', () => {
  const raw = [
    'diff --git a/file b/file', '--- a/file', '+++ b/file', '@@ -0,0 +1,120 @@',
    ...Array(119).fill('+repeat'), '+tail reason'
  ].join('\n');
  const engine = createEngine();
  const result = engine.process(raw, { maxLines: 20, disabledRules: ['char-budget'] });
  assert.match(result.text, /^\[diff-budget: 1 file\(s\), \+120\/-0; non-applicable preview;/);
  assert.ok(result.text.includes('| +tail reason'));
  assert.ok(result.text.split('\n').length <= 20);
  assert.equal(engine.process(raw, { maxLines: 20, mode: 'lossless' }).text, raw);
  assert.equal(engine.process(result.text, { allowRefold: true }).text, result.text);
});

test('diff hunk protection only admits an explicitly marked preview', () => {
  const raw = '--- a/main\n+++ b/main\n@@ -1 +1,2 @@\n-old\n+first\n+last\n';
  const shortened = raw.replace('+last\n', '');
  const guarded = enforcePostGuards(raw, shortened, { isDiff: true, allowDiffBudget: true, hadRules: true });
  assert.equal(guarded.text, raw);
});

test('shrinking headers cannot bypass the original diff budget or rewrite SQL comments inside a hunk', () => {
  for (const comments of [false, true]) {
    const dir = comments ? 'db/migrations/schema/customers' : 'app/src/main/java/example/features/area';
    const input = Array.from({ length: 35 }, (_, i) => {
      const path = `${dir}/Screen${i}.kt`;
      return [
        `diff --git a/${path} b/${path}`, 'index 1111111..2222222 100644', `--- a/${path}`, `+++ b/${path}`,
        ...(comments ? ['@@ -1,3 +1,3 @@', ' context', `--- a/${path}`, '+-- updated', ' end']
          : ['@@ -1 +1 @@', '-const c = false;', '+const c = true;'])
      ];
    });
    const text = input.flat().join('\n') + '\n';
    const e = createEngine({}, { saveRaw: () => ({ path: '/cache/patch' }) });
    const r = e.process(text, { maxChars: 9200, maxLines: 220 });
    assert.ok(r.rules.includes('diff-budget'));
    assert.ok(r.text.length <= 9200 && r.text.split('\n').length <= 221);
    assert.equal(r.text.split('/cache/patch').length, 2);
    for (const file of input) assert.ok(r.text.includes(file.slice(4).join('\n')));
  }
});

test('ordinary patches, lossless mode and impossible marker budgets stay outside diff-budget', () => {
  const patch = oversize.slice(1);
  const text = patch.join('\n') + '\n';
  const rules = new Set();
  assert.equal(foldDiffToBudget(patch, rules, { maxChars: text.length, maxLines: patch.length }), null);
  assert.ok(!foldDiffToBudget(patch, rules, { maxChars: 1000, recallNote: 'x'.repeat(1100) }));
  assert.equal(rules.size, 0);
  const engine = createEngine({ rawCache: { enabled: false } });
  assert.ok(engine.process(text, { mode: 'lossless', maxChars: 1000 }).text === text);
  assert.ok(engine.process(text, { mode: 'smart', maxChars: text.length, maxLines: patch.length }).text === text);
});
