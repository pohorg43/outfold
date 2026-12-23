import test from 'node:test';
import assert from 'node:assert/strict';
import { createEngine } from '../src/core/engine.mjs';
import { normalizeConfig } from '../src/config/schema.mjs';

const engine = createEngine(normalizeConfig({}, 'agy'));
const rows = (count = 420) => Array.from({ length: count }, (_, i) => `row-${i} x${(i * 167) % 15183} record`);
const lineCount = (s) => s.replace(/\n$/, '').split('\n').length;
const sections = '=== first ===\n' + 'Z'.repeat(3000) + '\n=== second ===\n';
const path = '/cache/original.txt';

for (const maxChars of [9200, 3000]) {
  test(`index never replaces the error scan (${maxChars} chars)`, () => {
    const log = rows();
    log[219] = 'ERROR: central checksum mismatch';
    for (const withIndex of [false, true]) {
      if (withIndex) {
        log[201] = 'Header:';
        log[230] = 'Footer:';
      }
      const result = engine.process(log.join('\n'), { maxChars });
      assert.ok(result.text.includes('! L220: ERROR: central checksum mismatch'));
      if (withIndex) assert.match(result.text, /omitted sections: Header:/);
      assert.equal(result.rules.includes('char-budget'), maxChars === 3000);
      assert.ok(result.outChars <= maxChars);
    }
  });

  test(`table status stays paired with its record (${maxChars} chars)`, () => {
    const raw = JSON.stringify(rows().map((_, id) => ({
      id, name: `module-${id}`, status: id === 217 ? 'FAILED' : 'OK', errorCount: 0, file: `error-${id}.log`
    })));
    const r = engine.process(raw, { maxChars });
    assert.ok(r.rules.includes('json-table'));
    assert.match(r.text, /! L\d+: [^\n]*module-217\tFAILED/);
    assert.match(r.text, /1 error hit\b/);
    assert.ok(r.outChars <= maxChars);
    assert.equal(engine.process(r.text, { maxChars }).text, r.text);
  });
}

test('count matching lines, nearby clusters and unsurfaced causes separately', () => {
  const log = rows();
  for (let i = 119; i <= 323; i += 17) log[i] = `ERROR: fault-${i}`;
  log[121] = 'ERROR: permission denied in another subsystem';
  const { text } = engine.process(log.join('\n'));
  assert.match(text, /14 error hits.*13 clusters.*surfaced 5.*9 not shown/);
  assert.equal((text.match(/ERROR: /g) || []).length, 5);
  for (const clue of ['fault-119', 'another subsystem', 'fault-323']) assert.ok(text.includes(clue));
  const off = engine.process(log.join('\n'), { anomalies: { maxErrors: 0 } });
  assert.match(off.text, /14 not shown/);
  assert.doesNotMatch(off.text, /ERROR:/);
});

test('long diagnostics keep the failed operation, start and end, not a mislabeled byte count', () => {
  for (const size of [300, 2300]) {
    const log = rows();
    log[200] = 'start ' + '🧪'.repeat(size) + ' ERROR: unable to mount ' + 'ю'.repeat(size) + ' tail-id';
    const { text } = engine.process(log.join('\n'), { maxChars: 3000 });
    assert.match(text, /! L201: start .*ERROR: unable to mount.*tail-id/);
    assert.doesNotMatch(text, /[\ud800-\udfff]|…\(\+\d+B\)/u);
  }
});

test('one raw snapshot for lossy children, even when their parent fits', () => {
  const raw = sections + 'more\n' + 'Y'.repeat(3000) + '\n';
  const saved = [];
  const e = createEngine({}, { saveRaw: s => { saved.push(s); return { path }; } });
  const r = e.process(raw);
  assert.deepEqual(saved, [raw]);
  assert.equal(r.rawPath, path);
  assert.equal(r.text.split(path).length, 2);
  assert.ok(!r.rules.includes('head-tail-fold'));
  assert.equal(e.process(r.text).text, r.text);
  assert.equal(saved.length, 1);
});

test('lossy table in a section propagates recall without budgeting the child', () => {
  const table = JSON.stringify(rows(18).map((_, id) => ({ id, name: `module-${id}`, value: 32 })));
  const raw = `=== table ===\n${table}\n=== summary ===\nfinished\n`;
  const saved = [];
  const r = createEngine({}, { saveRaw: s => { saved.push(s); return { path }; } }).process(raw);
  assert.ok(r.rules.includes('json-table'));
  assert.deepEqual(saved, [raw]);
  assert.equal(r.text.split(path).length, 2);
});

test('sectioned output reports failed or disabled raw once and keeps custom diagnostics', () => {
  const log = rows();
  log[195] = 'SENSOR_STALL: stage A';
  log[225] = 'SENSOR_STALL: stage B';
  const raw = sections + log.join('\n');
  const opts = { maxLines: 20, maxChars: 1000, patterns: { error: ['SENSOR_STALL'] }, anomalies: { maxErrors: 1 } };
  for (const disabled of [true, false]) {
    let attempts = 0;
    const e = createEngine({}, { saveRaw() { attempts++; throw Error('disk full'); } });
    const r = e.process(raw, { ...opts, persistRaw: !disabled });
    assert.equal(attempts, disabled ? 0 : 1);
    assert.equal(r.rawPath, '');
    assert.equal(r.text.split('raw unavailable').length, 2);
    assert.doesNotMatch(r.text, /full output:/);
    assert.match(r.text, /2 error hits.*1 not shown/);
    assert.match(r.text, /SENSOR_STALL: stage A/);
    assert.doesNotMatch(r.text, /SENSOR_STALL: stage B/);
    assert.ok(r.outChars <= 1000 && lineCount(r.text) <= 20);
  }
  const compact = engine.process(sections + 'done', { persistRaw: false });
  assert.match(compact.text, /raw unavailable/);
  assert.equal(engine.process(compact.text).text, compact.text);
});

test('a compact parent accounts for the only recall marker and final newline', () => {
  const saved = [];
  const e = createEngine({}, { saveRaw: s => { saved.push(s); return { path }; } });
  const raw = sections + rows(19).join('\n') + '\n';
  const r = e.process(raw, { maxLines: 20, maxChars: 1000 });
  assert.deepEqual(saved, [raw]);
  assert.equal(r.text.split(path).length, 2);
  assert.ok(r.outChars <= 1000 && lineCount(r.text) <= 20);
  assert.ok(r.text.endsWith('\n'));
});

test('small line and char targets include the marker, context, diagnostics and newline', () => {
  for (const n of [60, 420]) {
    const log = rows(n);
    log[n / 2] = 'ERROR: keep this reason';
    for (const ending of ['', '\n']) {
      const ctx = { maxLines: 20, maxChars: 1000 };
      const r = engine.process(log.join('\n') + ending, ctx);
      assert.ok(r.rules.includes('head-tail-fold'));
      assert.ok(r.outChars <= 1000 && lineCount(r.text) <= 20);
      assert.ok(r.text.includes('ERROR: keep this reason'));
      assert.equal(r.text.endsWith('\n'), !!ending);
      assert.equal(engine.process(r.text, ctx).text, r.text);
    }
  }
});

test('optional context never displaces visible errors on a second packing pass', () => {
  const failing = [1, 2, 3, 4, 25, 40];
  const log = rows(60).map((_, i) => `${failing.includes(i) ? 'ERROR:' : 'item'} step ${i} `.padEnd(49, 'x'));
  const r = engine.process(log.join('\n'), { maxChars: 1000, maxLines: 20 });
  for (const i of failing) assert.ok(r.text.includes(`ERROR: step ${i} `));
  assert.ok(r.outChars <= 1000 && lineCount(r.text) <= 20);
});

test('a comma in a constant value cannot manufacture a failure column', () => {
  const raw = JSON.stringify(rows(100).map((_, i) => ({
    id: `module-${i}`, status: i === 57 ? 'FAILED' : 'OK', note: 'stage A, status=FAILED'
  })));
  const { text } = engine.process(raw, { maxChars: 1000, maxLines: 20 });
  assert.match(text, /1 error hit\b/);
  assert.match(text, /module-57\tFAILED/);
});

test('user-requested surfaces include errors beyond the automatic cap, without duplicates', () => {
  const log = rows();
  for (let i = 120; i <= 240; i += 20) log[i] = 'ERROR: ' + (i === 220 ? 'KEY_FAULT' : `failed step ${i}`);
  const { text } = engine.process(log.join('\n'), { patterns: { surface: ['KEY_FAULT', 'failed step 120'] } });
  assert.match(text, /> L221: ERROR: KEY_FAULT/);
  assert.equal(text.split('failed step 120').length, 2);
  assert.match(text, /7 error hits.*surfaced 6, 1 not shown/);
});

test('a partial or failed snapshot never promises a full original', () => {
  const raw = sections + 'done';
  for (const info of [{ path, truncated: true, savedBytes: 100, totalBytes: raw.length }, { path: '', skippedReason: 'too-large' }]) {
    const r = createEngine({}, { saveRaw: () => info }).process(raw);
    assert.doesNotMatch(r.text, /full output:/);
    assert.match(r.text, info.truncated ? /partial raw/ : /raw unavailable/);
    if (info.path) assert.equal(r.text.split(info.path).length, 2);
  }
});

test('five wide lines use whole edges; indivisible data reports soft target excess without slicing', () => {
  const log = rows(5).map((_, i) => `r ${i} ${String.fromCharCode(65 + i).repeat(2900)}`);
  const r = engine.process(log.join('\n'));
  assert.ok(r.outChars <= 9200);
  assert.ok(r.text.startsWith(log[0]) && r.text.endsWith(log[4]));
  const json = '{"text":"' + 'x'.repeat(1200) + '"}';
  const protectedResult = engine.process(json, { maxChars: 1000, preserveJson: true });
  assert.equal(protectedResult.text, json);
  assert.equal(protectedResult.budgetExceeded.reason, 'protected-json');
  assert.equal(protectedResult.budgetExceeded.chars, json.length - 1000);
  assert.equal(engine.process(json, { mode: 'lossless', maxChars: 1000 }).budgetExceeded, undefined);
});
