import test from 'node:test';
import assert from 'node:assert/strict';
import { tableErrorRows } from '../src/rules/table-diagnostics.mjs';

test('B8: the search/json failure retains its module key and absolute index', () => {
  const lines = Object.freeze([
    '[JSON array -> TSV: 450 rows | const: version=1.2.0, platform=amd64]',
    'name\tstatus',
    ...Array.from({ length: 450 }, (_, i) => `module-${i}\t${i === 217 ? 'FAILED' : 'ok'}`),
    ''
  ]);
  const offsets = tableErrorRows(lines);
  assert.equal(offsets.size, 450);
  assert.deepEqual([...offsets].filter(([, pos]) => pos >= 0), [[219, 11]]);
  assert.equal(lines[219], 'module-217\tFAILED');
});

test('each table binds its own columns and stops at the declared row count', () => {
  const lines = [
    'name\tstatus', 'outside\tFAILED',
    '[$U = https://example.org/packages]',
    '{"status":"FAILED","data":{"items":"<TSV below>"}}',
    '[JSON.data.items -> TSV: 3 rows | const: errorCount=0 | empty: errors]',
    'severity\tfile\tmessage',
    'info\tfailed\tERROR',
    'Error\t$U/42\tgateway down',
    'warning\terror.js\t+{"status":"FAILED"}',
    'FATAL\toutside\tignored',
    '[NDJSON -> TSV: 3 rows]',
    'name\tmsg\tLEVEL',
    'ERROR\tfailed\tinfo',
    `job-2\t🧪fatal ${'file/'.repeat(60)}\t  fatal `,
    'job-3\tERROR\tdebug',
    'job-4\ttail\tERROR'
  ];
  assert.deepEqual([...tableErrorRows(lines)], [
    [6, -1], [7, 0], [8, -1], [12, -1], [13, lines[13].lastIndexOf('fatal')], [14, -1]
  ]);
});

test('only explicit failures match, once per row, including flags and positive counts', () => {
  const lines = [
    '[JSON array -> TSV: 6 rows]',
    'id\tresult\terrorCount\tfailed\tsuccess\texitCode',
    '1\tsuccess\t0\tfalse\ttrue\t0',
    '2\terror.log\t\tnull\ttrue\t0',
    '3\tno error\t0\tfalse\ttrue\t0',
    '4\tFAILED\t1\ttrue\tfalse\t1',
    '5\t\t2\tfalse\t\t0',
    '6\t\t0\tfalse\tfalse\t0'
  ];
  assert.deepEqual([...tableErrorRows(lines)], [
    [2, -1], [3, -1], [4, -1], [5, 2], [6, 3], [7, lines[7].lastIndexOf('false')]
  ]);
});

test('unified tables use only top-level fields of sparse +extra and raw JSON records', () => {
  const lines = [
    '[NDJSON -> TSV: 5 rows (4 tabular, 1 raw JSON)]',
    'id\tmeta',
    'a\t{status:FAILED}\t+{"msg":"error","details":{"status":"FAILED"}}',
    'b\t{time:1}\t+{"details":{"status":"failure"},"status":"failure"}',
    '{"key":"c","level":"ERROR"}',
    'd\t{time:3}\t+{message:FAILED}',
    'e\t{time:4}'
  ];
  assert.deepEqual([...tableErrorRows(lines)], [
    [2, -1], [3, lines[3].lastIndexOf('failure')], [4, lines[4].indexOf('ERROR')], [5, -1], [6, -1]
  ]);
});

test('hoisted failure applies to data rows, not the marker, column names or next table', () => {
  const lines = [
    '[JSON array -> TSV: 2 rows | const: status=FAILED]', 'id', 'a', 'b',
    '[NDJSON -> TSV: 2 rows | const: msg=ERROR, success=true]', 'id', 'c', 'd'
  ];
  assert.deepEqual([...tableErrorRows(lines)], [[2, 0], [3, 0], [6, -1], [7, -1]]);
});
