import test from 'node:test';
import assert from 'node:assert/strict';
import { createEngine } from '../src/core/engine.mjs';
import { normalizeConfig } from '../src/config/schema.mjs';

const engine = createEngine(normalizeConfig({}, 'agy'));
const ctx = { cmd: 'git log', persistRaw: false };
const full = (prefix) => prefix.padEnd(40, '0');

function entry(header, i) {
  return `commit ${header}\nAuthor: Dev Example <dev@example.org>\nDate:   Mon Dec 21 15:02:10 2026 +0000\n\n    Update module ${i}\n`;
}

function fold(raw, mode = 'smart') {
  const result = engine.process(raw, { ...ctx, mode });
  assert.ok(result.rules.includes('git-log'), `expected git-log, got ${result.rules}`);
  return result.text;
}

function ids(text) {
  return [...text.matchAll(/^([0-9a-f]{7,40}) /gm)].map((m) => m[1]);
}

test('smart git log keeps all five IDs differing only in the final digit (B11)', () => {
  const hashes = Array.from({ length: 5 }, (_, i) => `abcdef12${i.toString(16).padStart(32, '0')}`);
  const text = fold(hashes.map(entry).join('\n'));
  assert.deepEqual(ids(text), hashes);
  assert.equal(engine.process(text, { ...ctx, allowRefold: true }).text, text);
});

test('smart git log extends only colliding prefixes, in original log order', () => {
  const expected = ['deadbeefaa', '12345678', 'deadbeefb', 'deadbeefab', '12345679'];
  const text = fold(expected.map(full).map(entry).join('\n'));
  assert.deepEqual(ids(text), expected);
});

test('smart git log uses full IDs for indistinguishable headers', () => {
  const repeated = 'a'.repeat(40);
  const hashes = [repeated, full('aaaaaaaab'), repeated, full('b')];
  assert.deepEqual(ids(fold(hashes.map(entry).join('\n'))), [repeated, 'aaaaaaaab', repeated, 'b0000000']);
});

test('smart git log accounts for visible raw blocks and keeps decorations and stats', () => {
  const rawBlock = `commit ${full('01234567f')} (tag: v1)\ngpg: Signature made Mon Dec 21 15:02:10 2026`;
  const raw = [
    entry(`${full('01234567e')} (HEAD -> main, origin/main)\nMerge: a123456 b123456`, 0) + '\n 1 file changed, 2 insertions(+)\n',
    ...['a', 'b', 'c'].map(full).map(entry),
    rawBlock
  ].join('\n');
  const text = fold(raw);
  assert.deepEqual(ids(text), ['01234567e', 'a0000000', 'b0000000', 'c0000000']);
  assert.ok(text.includes('01234567e (HEAD -> main, origin/main) 2026-12-21'));
  assert.ok(text.includes('1 file changed, 2 insertions(+)'));
  assert.ok(text.includes(rawBlock));
});

test('lossless git log keeps every full ID, including unambiguous ones', () => {
  const hashes = ['deadbeefa', 'b', 'deadbeefb', 'c', 'd'].map(full);
  assert.deepEqual(ids(fold(hashes.map(entry).join('\n'), 'lossless')), hashes);
});

test('commit prefixes are unique across independently folded sections', () => {
  const part = (ids) => ids.map(full).map(entry).join('\n');
  const raw = `=== first ===\n${part(['deadbeefa', 'a', 'b', 'c'])}\n=== second ===\n${part(['deadbeefb', 'd', 'e', 'f'])}`;
  const found = ids(fold(raw));
  assert.equal(new Set(found).size, 8);
  assert.deepEqual(found.filter(s => s.startsWith('deadbeef')), ['deadbeefa', 'deadbeefb']);
});

test('a raw short ID in a different section also constrains the compact prefixes', () => {
  const first = ['deadbeefa', 'a', 'b', 'c'].map(full).map(entry).join('\n');
  for (const other of ['deadbeef Other repo', 'commit deadbeef']) {
    const raw = `=== first ===\n${first}\n=== second ===\n${other}\n`;
    const result = fold(raw);
    assert.equal(ids(result)[0], 'deadbeefa');
    assert.ok(result.includes(other));
  }
});

test('unchanged child sections do not feed one another into git-log folding', () => {
  const part = ['a', 'b', 'c'].map(full).map(entry).join('\n');
  const raw = `=== first ===\n${part}\nERROR: deploy failed\n=== second ===\n${part}`;
  const result = engine.process(raw, { ...ctx, disabledRules: ['col-padding'] });
  assert.equal(result.text, raw);
});

test('by-date git log preserves supplied abbreviated and full IDs in both modes', () => {
  const hashes = Array.from({ length: 12 }, (_, i) => i.toString(16).padEnd([7, 10, 40][i % 3], '0'));
  const raw = hashes.map((sha, i) => `${sha} 2026-12-21 Update module ${i}`).join('\n');
  for (const mode of ['smart', 'lossless']) assert.deepEqual(ids(fold(raw, mode)), hashes);
});
