import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readRecentRows, readTotals, recordStat, recordStatDetached } from '../src/storage/stats-store.mjs';

function isolated(name, run) {
  test(name, async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold-recover-'));
    const env = { ...process.env, OUTFOLD_HOME: home, TMPDIR: home, TMP: home, TEMP: home, OUTFOLD_SYNC_TOKENIZER: '0' };
    try {
      await run({ home, state: path.join(home, 'state'), env });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
}

isolated('detached worker computes exact cl100k_base tokens asynchronously without persisting raw text', async ({ state, env }) => {
  const secret = 'PRIVATE_DETACHED_PAYLOAD_991';
  const started = recordStatDetached({
    host: 'agy', mode: 'smart', tool: 'shell',
    rawChars: 80, outChars: 10, savedChars: 70, rules: ['repeat-lines'], cmd: 'bg-test',
    rawText: `${secret} hello world `.repeat(3), cleanedText: 'short'
  }, env);
  assert.equal(started, true);
  // Command is immediately visible in lifetime totals before worker finishes
  assert.equal(readTotals(env).cmds, 1);

  const deadline = Date.now() + 8000;
  let totals = readTotals(env);
  while (Date.now() < deadline && totals.tokenizedRows < 1) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40);
    totals = readTotals(env);
  }
  assert.equal(totals.tokenizedRows, 1);
  assert.ok(totals.savedTokens > 0);
  assert.equal(readRecentRows(5, env)[0].tokenStatus, 'exact');
  const dbBytes = fs.readFileSync(path.join(state, 'outfold.db'));
  assert.equal(dbBytes.includes(Buffer.from(secret)), false);
});

isolated('row pruning keeps bounded recent rows while preserving lifetime totals', ({ env }) => {
  for (let i = 0; i < 60; i++) {
    recordStat({ host: 'cli', rawChars: 50, outChars: 20, savedChars: 30, rules: ['ansi'], cmd: `c${i}`, skipTokenizer: true }, env);
  }
  const totals = readTotals(env);
  assert.equal(totals.cmds, 60);
  assert.equal(totals.savedChars, 1800);
  assert.equal(readRecentRows(10, env).length, 10);
});
