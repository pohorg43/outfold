import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readRecentRows, readTotals, recordStat, recordStatDetached } from '../src/storage/stats-store.mjs';

const store = JSON.stringify(new URL('../src/storage/stats-store.mjs', import.meta.url).href);
const stat = { rawChars: 11, outChars: 5, savedChars: 6, rules: ['fold'], skipTokenizer: true };
const read = file => fs.readFileSync(file, 'utf8');

function isolated(name, run) {
  test(name, async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold-recover-'));
    try {
      const state = path.join(home, 'state');
      fs.mkdirSync(state);
      await run({
        home, state, env: { ...process.env, OUTFOLD_HOME: home },
        log: path.join(state, 'stats.jsonl'), totals: path.join(state, 'totals.json')
      });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
}

isolated('short JSONL is recent history only; lifetime survives loss of the public mirror', ({ env, log, totals }) => {
  fs.writeFileSync(log, '{"cmd":"recent","rawChars":10}\n');
  assert.equal(readTotals(env).cmds, 0);
  fs.writeFileSync(totals, JSON.stringify({ cmds: 9000, rawChars: 80000, firstTs: 42 }));
  recordStat(stat, env);
  fs.writeFileSync(log, '{"cmd":"torn');
  fs.writeFileSync(totals, '{"cmds":');
  assert.equal(readTotals(env).cmds, 9001);
  fs.unlinkSync(totals);
  recordStat(stat, env);
  const saved = JSON.parse(read(totals));
  assert.equal(saved.cmds, 9002);
  assert.equal(saved.rawChars, 80022);
  assert.equal(saved.firstTs, 42);
  assert.equal(readRecentRows(10, env).length, 1);
});

isolated('a queued peer returns while a writer is active and survives its crash', ({ env, log }) => {
  const peer = `import { recordStat } from ${store}; recordStat({ ...${JSON.stringify(stat)}, cmd: 'peer' });`;
  const code = `
    import fs from 'node:fs';
    import { spawnSync } from 'node:child_process';
    import { recordStat } from ${store};
    fs.appendFileSync = () => {
      const peer = spawnSync(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(peer)}], { timeout: 5000 });
      process.exit(peer.status === 0 ? 77 : 78);
    };
    recordStat({ ...${JSON.stringify(stat)}, cmd: 'owner' });`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env, timeout: 10000, encoding: 'utf8' });
  assert.equal(child.status, 77, child.stderr || String(child.error));
  assert.equal(readTotals(env).cmds, 2);
  assert.deepEqual(read(log).trimEnd().split('\n').map(line => JSON.parse(line).cmd), ['owner', 'peer']);
});

for (const phase of ['before checkpoint', 'partial append', 'after append', 'after totals', 'during rotation']) {
  isolated(`writer exits ${phase}: replay exactly once and preserve prior lifetime`, ({ env, log, totals }) => {
    fs.writeFileSync(totals, JSON.stringify({ cmds: 2000, savedChars: 12000 }));
    recordStat({ ...stat, cmd: 'first' }, env);
    if (phase === 'during rotation') {
      fs.writeFileSync(log, read(log).trimEnd().padEnd(512 * 1024 - 1) + '\n');
    }
    const code = `
      import fs from 'node:fs';
      import path from 'node:path';
      import { recordStat } from ${store};
      const phase = ${JSON.stringify(phase)};
      const append = fs.appendFileSync, rename = fs.renameSync;
      fs.appendFileSync = (file, line, ...args) => {
        if (phase === 'partial append') { append(file, line.slice(0, 10)); process.exit(77); }
        append(file, line, ...args);
        if (phase === 'after append') process.exit(77);
      };
      fs.renameSync = (from, to) => {
        const name = path.basename(to);
        if (phase === 'before checkpoint' && name === 'stats-checkpoint.json') process.exit(77);
        if (phase === 'during rotation' && name === 'stats.jsonl') process.exit(77);
        rename(from, to);
        if (phase === 'after totals' && name === 'totals.json') process.exit(77);
      };
      recordStat({ ...${JSON.stringify(stat)}, cmd: 'interrupted' });`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env, timeout: 5000, encoding: 'utf8' });
    assert.equal(child.status, 77, child.stderr || String(child.error));
    const expected = phase === 'during rotation' ? ['interrupted'] : ['first', 'interrupted'];
    assert.deepEqual(readRecentRows(10, env).map(row => row.cmd), expected);
    assert.equal(readTotals(env).cmds, 2002);
    recordStat({ ...stat, cmd: 'last' }, env);
    assert.deepEqual(read(log).trimEnd().split('\n').map(line => JSON.parse(line).cmd), [...expected, 'last']);
    const saved = JSON.parse(read(totals));
    assert.equal(saved.cmds, 2003);
    assert.equal(saved.savedChars, 12018);
    assert.equal(saved.rules.fold, 3);
  });
}

isolated('I/O failures cannot reset counters or discard a queued command', ({ env, log, totals }) => {
  recordStat({ ...stat, cmd: 'old' }, env);
  const before = read(totals);
  const readFile = fs.readFileSync, rename = fs.renameSync;
  let failures = 0;
  function fail() {
    failures++;
    throw Object.assign(new Error('I/O failure'), { code: 'EIO' });
  }
  try {
    fs.readFileSync = (file, ...rest) => path.basename(file) === 'stats-checkpoint.json' ? fail() : readFile(file, ...rest);
    recordStat({ ...stat, cmd: 'queued' }, env);
    fs.readFileSync = readFile;
    assert.equal(read(totals), before);
    fs.renameSync = (from, to) => to === totals ? fail() : rename(from, to);
    recordStat({ ...stat, cmd: 'later' }, env);
    assert.equal(read(totals), before);
  } finally {
    fs.readFileSync = readFile;
    fs.renameSync = rename;
  }
  assert.equal(failures, 2);
  assert.equal(readTotals(env).cmds, 3);
  assert.deepEqual(read(log).trimEnd().split('\n').map(line => JSON.parse(line).cmd).sort(), ['later', 'old', 'queued']);
});

for (const stage of ['startup', 'append']) {
  isolated(`detached worker dies at ${stage}: retain the command without storing raw text`, async ({ env, home, state, log }) => {
    const preload = path.join(home, 'exit.cjs');
    const ready = path.join(home, 'ready');
    const marker = path.join(home, 'exited');
    fs.writeFileSync(preload, `
      const fs = require('node:fs');
      function crash() { fs.writeFileSync(${JSON.stringify(marker)}, 'exit'); process.exit(77); }
      ${stage === 'startup' ? 'crash();' : `
        // Do not let the parent drain the token result before we can inject
        // the worker's own crash between checkpoint and append.
        const deadline = Date.now() + 8000;
        const wait = new Int32Array(new SharedArrayBuffer(4));
        while (!fs.existsSync(${JSON.stringify(ready)}) && Date.now() < deadline) Atomics.wait(wait, 0, 0, 10);
        fs.appendFileSync = crash;`}
    `);
    recordStat({ ...stat, cmd: 'previous' }, env);
    const secret = 'PRIVATE_RAW_PHRASE_XYZ';
    const job = { ...stat, cmd: 'worker', skipTokenizer: false, rawText: secret, cleanedText: 'hello' };
    const workerEnv = { ...env, NODE_OPTIONS: `--require ${JSON.stringify(preload)}`, OUTFOLD_SYNC_TOKENIZER: '0' };
    const open = fs.openSync;
    let tmpFile;
    fs.openSync = (file, ...args) => {
      if (typeof file === 'string' && path.basename(file).startsWith(`outfold-stat-${process.pid}-`)) tmpFile = file;
      return open(file, ...args);
    };
    try {
      assert.equal(recordStatDetached(job, workerEnv), true);
      assert.ok(tmpFile && !fs.existsSync(tmpFile), 'payload must be anonymous before worker startup');
    } finally {
      fs.openSync = open;
    }
    fs.writeFileSync(ready, 'parent returned');
    const deadline = Date.now() + 8000;
    while (!fs.existsSync(marker) && Date.now() < deadline) await delay(20);
    assert.ok(fs.existsSync(marker), 'worker did not reach crash point');
    for (const name of fs.readdirSync(path.join(state, 'stats-pending'))) {
      const file = path.join(state, 'stats-pending', name);
      if (fs.statSync(file).isFile()) assert.ok(!read(file).includes(secret));
    }
    while (readRecentRows(5, env).length < 2 && Date.now() < deadline) await delay(20);
    const saved = readTotals(env);
    assert.equal(saved.cmds, 2);
    assert.equal(saved.tokenizedRows, stage === 'startup' ? 0 : 1);
    assert.equal(saved.savedChars, 12);
    assert.deepEqual(readRecentRows(5, env).map(row => row.cmd), ['previous', 'worker']);
    assert.ok(!read(log).includes(secret));
  });
}

isolated('parent exits before the worker-PID rename: recover the already published command', ({ env, log, state }) => {
  const code = `
    import fs from 'node:fs';
    import { enqueueStat, publishTokens } from ${JSON.stringify(new URL('../src/storage/stats-journal.mjs', import.meta.url).href)};
    const paths = { stateDir: ${JSON.stringify(state)} };
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (from.endsWith('.starting.json')) process.exit(77);
      rename(from, to);
    };
    enqueueStat(paths, { ts: Date.now(), rawChars: 11, cmd: 'interrupted', tokenStatus: 'skipped' }, id => {
      publishTokens(paths, id, { tokenStatus: 'exact', tokenizer: 'cl100k_base', rawTokens: 2, outTokens: 1, savedTokens: 1 });
      return process.pid;
    });`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env, encoding: 'utf8', timeout: 5000 });
  assert.equal(child.status, 77, child.stderr || String(child.error));
  assert.equal(readTotals(env).cmds, 1);
  assert.equal(readTotals(env).tokenizedRows, 1);
  assert.equal(JSON.parse(read(log)).cmd, 'interrupted');
  assert.deepEqual(fs.readdirSync(path.join(state, 'stats-pending')), []);
});