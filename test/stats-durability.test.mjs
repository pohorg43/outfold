import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readDebugEvents } from '../src/storage/debug-log.mjs';
import { loadBaseline, makeBaselineKey } from '../src/storage/baseline-store.mjs';
import { readRecentRows, readTotals, recordStat, recordStatTokens } from '../src/storage/stats-store.mjs';
import { withStateDb } from '../src/storage/db.mjs';

function isolated(title, run) {
  test(title, () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold-sqlite-'));
    const env = { ...process.env, OUTFOLD_HOME: home };
    try {
      return run({ home, state: path.join(home, 'state'), env });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
}

isolated('one-time legacy migration imports totals.json, stats.jsonl, baselines.json, and debug.jsonl without loss', ({ state, env }) => {
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, 'totals.json'), JSON.stringify({
    schemaVersion: 1, cmds: 42, compressedCmds: 20, rtkCmds: 7,
    rawChars: 10000, outChars: 2000, savedChars: 8000,
    tokenizedRows: 10, rawTokens: 3000, outTokens: 600, savedTokens: 2400,
    rules: { ansi: 15, 'path-tree': 5 },
    byHost: { agy: { cmds: 42, compressed: 20, rtkCmds: 7, raw: 10000, out: 2000, saved: 8000, tokenized: 10, rawTokens: 3000, outTokens: 600, savedTokens: 2400 } },
    byTool: { shell: { cmds: 42, compressed: 20, raw: 10000, out: 2000, saved: 8000 } },
    firstTs: 100, lastTs: 200
  }));
  fs.writeFileSync(path.join(state, 'stats.jsonl'), JSON.stringify({
    ts: 200, host: 'agy', mode: 'smart', tool: 'shell',
    rawChars: 500, outChars: 100, savedChars: 400,
    tokenStatus: 'exact', tokenizer: 'cl100k_base', rawTokens: 120, outTokens: 30, savedTokens: 90,
    rules: ['ansi'], usedRtk: true, cmd: 'git status'
  }) + '\n');
  const blKey = makeBaselineKey({ cwd: '/proj', cmd: 'cargo test' });
  fs.writeFileSync(path.join(state, 'baselines.json'), JSON.stringify({
    schemaVersion: 1,
    buckets: { [blKey]: { okRuns: 3, highEntropy: false, lastTs: Date.now(), templates: { '0123456789abcdef': 3 } } }
  }));
  fs.writeFileSync(path.join(state, 'debug.jsonl'), JSON.stringify({
    ts: 200, host: 'agy', phase: 'exec', action: 'compressed', bucket: 'git status'
  }) + '\n');

  const totals = readTotals(env);
  assert.equal(totals.cmds, 42);
  assert.equal(totals.rtkCmds, 7);
  assert.equal(totals.savedTokens, 2400);
  assert.equal(totals.rules.ansi, 15);
  assert.equal(readRecentRows(10, env).length, 1);
  assert.equal(readRecentRows(10, env)[0].usedRtk, true);
  assert.equal(loadBaseline(blKey, env).active, true);
  assert.equal(readDebugEvents(10, env).length, 1);

  // Subsequent writes add cleanly without re-migrating legacy files
  recordStat({ host: 'agy', rawChars: 100, outChars: 40, savedChars: 60, rules: ['ansi'], cmd: 'ls', skipTokenizer: true }, env);
  assert.equal(readTotals(env).cmds, 43);
  assert.equal(readTotals(env).rules.ansi, 16);
});

isolated('recordStatTokens is strictly idempotent and never double-counts tokens', ({ env }) => {
  recordStat({ host: 'agy', rawChars: 100, outChars: 20, savedChars: 80, rules: ['ansi'], cmd: 'demo', skipTokenizer: true }, env);
  const id = withStateDb(env, (db) => db.prepare('SELECT id FROM stats_rows LIMIT 1').get().id);
  const metrics = { tokenStatus: 'exact', tokenizer: 'cl100k_base', rawTokens: 30, outTokens: 6, savedTokens: 24 };

  assert.equal(recordStatTokens(id, metrics, env), true);
  assert.equal(recordStatTokens(id, metrics, env), false); // duplicate rejected
  const totals = readTotals(env);
  assert.equal(totals.cmds, 1);
  assert.equal(totals.tokenizedRows, 1);
  assert.equal(totals.savedTokens, 24);
  assert.equal(totals.byHost.agy.tokenized, 1);
  assert.equal(totals.byHost.agy.savedTokens, 24);
});

isolated('corrupted SQLite database file fails open without throwing', ({ state, env }) => {
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, 'outfold.db'), 'not a valid sqlite database file');
  const totals = readTotals(env);
  assert.equal(totals.cmds, 0);
  assert.deepEqual(readRecentRows(10, env), []);
});
