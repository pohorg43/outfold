import test from 'node:test';
import assert from 'node:assert/strict';
import { createEngine } from '../src/core/engine.mjs';
import { enforcePostGuards, keepsJsonBlocks } from '../src/core/guards.mjs';
import { compactEmbeddedJsonBlocks, compactNdjsonLines, foldNdjsonTables, tryCompactJsonBlock } from '../src/rules/structured.mjs';

const engine = createEngine({ rawCache: { enabled: false } });

// Carriage returns and literal whitespace.
const modes = ['lossless', 'smart'];

function assertVerbatim(text, ctx) {
  const result = engine.process(text, ctx);
  assert.equal(result.text, text);
  assert.equal(result.changed, false);
  assert.deepEqual(result.rules, []);
}

test('CR redraws never erase diagnostics, unknown frames or a change of task', () => {
  for (const mode of modes) {
    for (const text of [
      'Downloading\rERROR: disk full\rretrying\n',
      'Downloading 30%\rERROR: checksum mismatch\rRetrying layer 2\rDownloading 100%\nBuild terminated\n',
      '准备中\rнет места\rготово\n',
      '10%\r20% WARNING: low memory\r100%\n',
      '10%\r20%, disk failure\r\n',
      'ready\r\r\nnext\n',
      'Downloading 25%\rUploading 50%\n',
      'Progress: 70%\rProgress: 0%\n',
      'Receiving objects: 10% (1/10)\rReceiving objects: 50% (1/2)\n',
      '10%\r' + 'x'.repeat(3000) + ' ERROR: integrity ' + 'y'.repeat(3000) + '\r100%\n',
      'Receiving objects: 10% (1/10), I/O failure\rReceiving objects: 100% (10/10)\r\n',
      'diff --git a/a b/a\r\n@@ -1 +1 @@\r\n-old\r\n+10%\r20%\r\n',
      '@@ -1 +1 @@\n-old\n+10%\r20%\n'
    ]) assertVerbatim(text, { mode });
  }
});

test('only smart collapses confirmed CR progress; CRLF separates complete lines', () => {
  for (const [text, expected] of [
    ['\rDownloading 1%\rDownloading 99%\r\n', 'Downloading 99%\n'],
    ['\r10%\r100%\r', '100%'],
    ['10%\r60%\r100%\n', '100%\n'],
    ['ok\r\nDownloading 1%\rDownloading 99%\r\nerror\r\n', 'ok\nDownloading 99%\nerror\n'],
    ['Writing objects: 50% (1/2)\rWriting objects: 100% (2/2), 4 KiB | 1 MiB/s, done.\n', 'Writing objects: 100% (2/2), 4 KiB | 1 MiB/s, done.\n'],
    ['Receiving objects:  50% (1/2)\rReceiving objects: 100% (2/2), done.\n', 'Receiving objects: 100% (2/2), done.\n']
  ]) {
    assertVerbatim(text, { mode: 'lossless' });
    assertVerbatim(text, { disabledRules: ['cr-progress'] });
    const result = engine.process(text);
    assert.equal(result.text, expected);
    assert.deepEqual(result.rules, ['cr-progress']);
    assert.deepEqual(engine.process(text), result);
    assertVerbatim(result.text);
  }
});

test('source literals, heredocs, YAML scalars and blank lines are not terminal padding', () => {
  const body = 'body   \n\n\n  a    b\n\tend\t\n';
  for (const mode of modes) {
    for (const [text, cmd] of [
      ['const t = `header\nbody   \nend`;\n', 'cat example.js'],
      ['const t = `header\r\nbody   \r\nend`;\r\n'],
      ['return html`<pre>\\`\n' + body + '</pre>`;\n'],
      ['payload = """\n' + body + '"""\n'],
      ["doc = '''\n" + body + "'''\n"],
      ['message="hello\n' + body + '"\n'],
      ["cat <<-'END_DATA'\n" + body + 'END_DATA\n'],
      ['cat <<EOF >file\n' + body + 'EOF\n'],
      ["cat <<'EOF' | tee file\n" + body + 'EOF\n'],
      ['$message = @"\n' + body + '"@\n'],
      ['---\n|+\n  value   \n'],
      ['описание: |\n  value   \n'],
      ['key: |2- # preserve\n  a    b\n\n\n  c   \n'],
      ['- >+\n  hello   \n\n\n  world\n'],
      ['```js\n' + body + '```\n'],
      ['const n = 1;    // keep me   \n'],
      ['a    b  \n\n\n', 'Get-Content "My App.ps1"'],
      ['value: a    b\n', 'cat app.yaml'],
      ['10%\r20%\n', 'cat example.js']
    ]) assertVerbatim(text, { cmd, mode });
  }
});

test('ordinary output still gets column/blank-line compression around inline quotes', () => {
  const text = 'user    `a    b`    ready   \n\n\nnext\n';
  assert.equal(engine.process('21 |    let x = 1;   \n   |\n   |     ^\n').changed, true);
  const result = engine.process(text);
  assert.equal(result.text, 'user `a    b` ready\n\nnext\n');
  assertVerbatim(result.text);
});

// Whole JSON, embedded records and tables.
// Parsing before comparing would itself discard duplicate keys, numeric precision and escape spelling.
const fields = [
  '"10":9007199254740993', '"2":-0', '"tag":"old"', '"tag":"new"', '"\\u0074ag":"last"',
  '"values":[0.0100,1.230e+04,1E-999,1e999,true,false,null]',
  '"message":"  a   \\"quoted\\" \\u0061\\/b \\t { ]  \\\\"', '"tail":42'
];
const pretty = '{\r\n\t        ' + fields.join(',\r\n\t        ') + '\r\n}';
const compact = '{' + fields.join(',') + '}';

for (const mode of ['lossless', 'smart']) {
  test(`${mode}: json-compact removes only JSON whitespace outside strings`, () => {
    const input = pretty + '\r\n';
    const result = engine.process(input, { mode });
    assert.ok(result.rules.includes('json-compact'));
    assert.equal(result.text, compact + '\n');
    JSON.parse(result.text);
    assert.equal(engine.process(result.text, { mode, allowRefold: true }).text, result.text);
    assert.equal(engine.process(input, { mode, preserveJson: true }).text, input);
  });
}

test('post-guard rejects valid JSON with altered tokens as well as invalid JSON', () => {
  const check = (candidate) => enforcePostGuards(pretty, candidate, { mustStayValidJson: true, hadRules: true });
  assert.ok(check(compact).ok);
  for (const altered of [
    compact.slice(1), compact.replace('993', '992'), compact.replace('"tag":"old",', ''),
    compact.replace('-0', '0'), compact.replace('\\u0061', 'a'), compact.replace('a   ', 'a '),
    '{' + fields.slice().reverse().join(',') + '}'
  ]) {
    const result = check(altered);
    assert.equal(result.ok, false);
    assert.equal(result.text, pretty);
  }
});

function rows(value, count = 8) {
  return Array.from({ length: count }, (_, i) => `{"index":${i},"name":"record-${i}","value":${value}}`);
}

test('smart tables refuse even one ambiguous field, including escaped duplicate keys', () => {
  for (const value of ['9007199254740993', '-0', '1.2300', '1e+2', '1e999', '"\\u0061"', '1,"value":2', '1,"\\u0076alue":2']) {
    const items = rows('42');
    items[5] = items[5].replace('42', value);
    const packed = '[' + items.join(',') + ']';
    assert.equal(engine.process(packed, { mode: 'smart' }).text, packed, value);
    const padded = '[\n        ' + items.join(',\n        ') + '\n]';
    const result = engine.process(padded, { mode: 'smart' });
    assert.deepEqual(result.rules, ['json-compact'], value);
    assert.equal(result.text, packed);
  }
});

test('smart tables keep escaped controls and lone surrogates out of TSV cells and headers', () => {
  for (const field of ['"\\r"', '"\\t"', '"\\ud800"', '1,"bad\\nkey":2', '1,"bad\\r\\nkey":2']) {
    const input = '[' + rows(field).join(',') + ']';
    assert.equal(tryCompactJsonBlock(input, 'smart'), null, field);
  }
  const paths = '[' + rows('"C:\\\\tmp"').join(',') + ']';
  assert.equal(tryCompactJsonBlock(paths, 'smart').kind, 'json-table');
  const crlfValues = '[' + rows('"line1\\r\\nline2"').join(',') + ']';
  const crlfRes = tryCompactJsonBlock(crlfValues, 'smart');
  assert.equal(crlfRes?.kind, 'json-table');
  assert.equal(crlfRes.text.includes('\r'), false);
});

test('nested rows, wrapper metadata and oversized smart fallbacks share the same safety check', () => {
  const safe = '[' + rows('42').join(',') + ']';
  const nested = '[' + rows('[{"id":9007199254740993}]').join(',') + ']';
  const large = 'X'.repeat(22000);
  for (const input of [
    `{"data":{"items":${nested}}}`, `{"tag":"old","tag":"new","items":${safe}}`,
    `{"__proto__":42,"items":${safe}}`,
    '[' + rows(`{"id":-0,"note":"${'a'.repeat(500)}"}`, 4).join(',') + ']',
    `{"id":9007199254740993,"note":"${large}"}`
  ]) {
    assert.equal(tryCompactJsonBlock(input, 'smart'), null);
  }
  assert.equal(tryCompactJsonBlock(`{"data":{"items":${safe}}}`, 'smart').kind, 'json-table');
});

test('embedded JSON keeps the surrounding text and original token spellings', () => {
  const single = '[' + rows('9007199254740993').join(',') + ']';
  const block = pretty.replace(/\r\n/g, '\n');
  const input = `before\n${block}\n${single}\nafter\n`;
  for (const mode of ['lossless', 'smart']) {
    const result = compactEmbeddedJsonBlocks(input, mode);
    assert.equal(result.usedTable, false);
    assert.equal(result.text, `before\n${compact}\n${single}\nafter\n`);
  }
});

test('an unprofitable wrapper cannot expose a safe-looking inner array as a separate table', () => {
  const child = '[' + rows('42').join(',') + ']';
  for (const prefix of ['{\n', '{']) {
    const block = `${prefix}"id":9007199254740993,"braces":"} [ \\"",\n"items":\n${child}\n}`;
    const raw = `before\n${block}\nafter`;
    JSON.parse(block);
    const result = compactEmbeddedJsonBlocks(raw, 'smart');
    assert.equal(result.text, raw);
    assert.equal(result.changed, false);
  }
});

test('post-guard protects ordered embedded blocks from later text rewrites', () => {
  const raw = `log\n${pretty}\n${pretty}\nend`;
  const result = compactEmbeddedJsonBlocks(raw, 'lossless');
  const check = (candidate) => keepsJsonBlocks(candidate, result.protectedJson);
  assert.ok(check(result.text));
  assert.equal(check(result.text.replace('9007199254740993', '9007199254740992')), false);
  assert.equal(check(result.text.replace(compact, '')), false);
});

test('NDJSON compaction preserves each record and a single ambiguous row vetoes the whole table', () => {
  const items = rows('42', 18);
  items[9] = items[9].replace('42', '9007199254740993,"value":-0');
  const padded = items.map((line) => line.replace('{', '{          '));
  const rules = new Set();
  assert.deepEqual(compactNdjsonLines(padded, rules), items);
  assert.ok(rules.has('json-compact'));
  assert.equal(foldNdjsonTables(items, rules).folded, false);
  assert.equal(foldNdjsonTables(rows('42'), rules).folded, true);
});

test('unprofitable JSON and embedded records never pass through text dictionaries', () => {
  const records = rows('9007199254740993,"value":-0,"url":"https://example.org/shared/long/project/path/"', 12);
  const padded = records.map(s => s.replace('{', '{          '));
  for (const mode of ['lossless', 'smart']) {
    for (const input of [
      '[\n' + records.join(',\n') + '\n]',
      'before\n' + records.join('\nstatus\n') + '\nafter',
      'before\n' + records.join('\n') + '\nafter',
      records.join('\n')
    ]) {
      const out = engine.process(input, { mode });
      assert.equal(out.text, input);
      assert.equal(out.changed, false);
    }
    const result = engine.process(padded.join('\n'), { mode });
    assert.equal(result.text, records.join('\n'));
    assert.deepEqual(result.rules, ['json-compact']);
    assert.equal(engine.process(result.text, { mode }).text, result.text);
  }
});

test('validate before stripping whitespace, and compact deeply nested data without recursion', () => {
  for (const invalid of ['1 2', 'true,', '"open', '0\u00a0']) {
    assert.equal(tryCompactJsonBlock('[\n' + ' '.repeat(160) + invalid + ']'), null);
  }
  const deep = '['.repeat(10000) + '-0' + ']'.repeat(10000);
  const result = tryCompactJsonBlock('[\n' + ' '.repeat(2000) + deep + '\n]', 'smart');
  assert.ok(result?.text === `[${deep}]`);
});

test('JSONL tables keep distinct whitespace values and repeated rows intact', () => {
  const messages = Array.from({ length: 8 }, (_, i) => i % 2 ? 'a b' : 'a   b');
  const raw = messages.map(msg => JSON.stringify({ k: 1, msg })).join('\n');
  const result = engine.process(raw);
  assert.ok(result.rules.includes('ndjson-table'));
  assert.deepEqual(result.text.split('\n').slice(-8), messages);
  assert.equal(engine.process(result.text).text, result.text);
});

test('a record before a multiline wrapper does not expose the inner array', () => {
  const block = '{"meta":[{"id":9007199254740993}\n],"items":\n[' + rows('42').join(',') + ']\n}';
  JSON.parse(block);
  const input = '{}\n' + block;
  assert.equal(engine.process(input).text, input);
});

test('consecutive pretty records reach their final JSONL form in one pass', () => {
  const input = Array.from({ length: 8 }, (_, i) => JSON.stringify({
    index: i, severity: 'warning', name: `item_${i}`, active: true, code: 27, location: '/project/platform/core'
  }, null, 8)).join('\n');
  const result = engine.process(input);
  assert.ok(result.rules.includes('ndjson-table'));
  assert.equal(engine.process(result.text).text, result.text);
});

test('empty JSONL table rows are not blank-line padding', () => {
  const messages = Array.from({ length: 8 }, (_, i) => i < 4 ? '' : 'hi');
  const raw = messages.map(msg => JSON.stringify({ key: 'k', msg })).join('\n');
  const result = engine.process(raw);
  assert.deepEqual(result.text.split('\n').slice(-8), messages);
});

// Unicode boundaries in shortened lines and previews.
const keepAnsi = { disabledRules: ['ansi'] };

test('B7: long-blob does not leave a high surrogate at offset 319', () => {
  const prefix = 'a'.repeat(319);
  const { text } = engine.process(prefix + '🧪' + 'b'.repeat(1900));
  assert.equal(/[\ud800-\udfff]/u.test(text), false);
  assert.equal(text, `${prefix} ... [1782 chars omitted] ... ${'b'.repeat(120)}`);
});

for (const [rule, head, tail, lead] of [
  ['long-blob', 320, 120, ''],
  ['long-line', 1200, 600, 'log ']
]) {
  // Place the same unit across each cut, with `offset` code units before it.
  function checkCuts(unit, offset, ctx) {
    const prefix = lead + '界'.repeat(head - lead.length - offset);
    const suffix = '尾'.repeat(tail - (unit.length - offset));
    const omitted = unit + 'x'.repeat(2400) + unit;
    const { text, rules } = engine.process(prefix + omitted + suffix, ctx);
    assert.ok(rules.includes(rule));
    assert.equal(/[\ud800-\udfff]/u.test(text), false);
    assert.equal(text, `${prefix} ... [${omitted.length} chars omitted] ... ${suffix}`, `${JSON.stringify(unit)} at ${offset}`);
  }

  test(`${rule}: aligned CJK and supplementary code points at both cuts`, () => {
    checkCuts('', 0);
    checkCuts('𠮷', 1);
  });

  test(`${rule}: keep modifiers, combining marks, variation selectors and ZWJ emoji together`, () => {
    for (const unit of ['e\u0301\u0323', '❤️', '👍🏽', '👩🏽‍💻']) {
      for (let i = 1; i < unit.length; i++) checkCuts(unit, i);
    }
  });

  test(`${rule}: retained CSI sequences are never bisected`, () => {
    for (const unit of ['\x1b[38;5;42m', '\x9b0m']) {
      for (let i = 1; i < unit.length; i++) checkCuts(unit, i, keepAnsi);
    }
  });

  test(`${rule}: bypass ambiguous control strings without claiming a fold`, () => {
    const prefix = lead + 'a'.repeat(head - lead.length - 1);
    for (const open of ['\x1b]0;', '\x90', '\x1bP']) {
      const input = prefix + open + 'x'.repeat(4300);
      const result = engine.process(input, keepAnsi);
      assert.equal(result.changed, false);
      assert.deepEqual(result.rules, []);
      assert.equal(result.text, input);
    }
  });
}

test('JSON table and summary previews do not split surrogate pairs', () => {
  const records = Array.from({ length: 8 }, (_, id) => ({ id, body: 'a'.repeat(207) + '🧪' + 'b'.repeat(650) + id }));
  for (const src of [records, { body: 'a'.repeat(179) + '🧪' + 'b'.repeat(25000) }]) {
    const r = engine.process(JSON.stringify(src));
    assert.ok(r.rules.includes('json-table'));
    assert.equal(/[\ud800-\udfff]|\\ud83e/u.test(r.text), false);
  }
});

test('budget previews and query headers never end inside a character or CSI', () => {
  const rows = Array.from({ length: 70 }, (_, i) => `step ${i} ok`);
  const tailRows = Array.from({ length: 70 }, (_, i) => `step ${70 + i} ok`);
  for (const unit of ['🧪', '\x1b[31m']) {
    const sample = (prefix, cut) => prefix.padEnd(cut - 1, 'x') + unit + 'y'.repeat(65);
    const dupBlock = [sample('block ', 49), 'detail line one of repeated block payload', 'detail line two of repeated block payload'];
    for (const [lines, rule] of [
      [[...rows, sample('ERROR: ', 208), ...tailRows], 'head-tail-fold'],
      [[...rows, sample('[records ', 56) + ']', '[records second]', ...tailRows], 'head-tail-fold'],
      [['## Query 1 [text] ' + sample('', 61), 'foo.txt', ...rows.map((_, i) => `  ${i}:    foo`)], 'search-compact'],
      [[...dupBlock, '--- separator ---', ...dupBlock, 'done'], 'repeat-block']
    ]) {
      const { text, rules } = engine.process(lines.join('\n'), { ...keepAnsi, maxLines: 20 });
      assert.ok(rules.includes(rule));
      assert.ok(text.includes('xxxx'));
      if (rule === 'repeat-block') {
        const marker = text.split('\n').find((l) => l.startsWith('[= repeat block above ('));
        assert.ok(marker);
        assert.equal(/[\ud800-\udfff\x1b]/u.test(marker), false);
      } else {
        assert.equal(/[\ud800-\udfff\x1b]/u.test(text), false);
      }
    }
  }
});
