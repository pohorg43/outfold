import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const store = JSON.stringify(new URL('../src/storage/stats-store.mjs', import.meta.url).href);
const read = file => fs.readFileSync(file, 'utf8');

async function writeBatch(env, writer) {
  const code = `
    import { recordStat } from ${store};
    for (let i = 0; i < 70; ++i) {
      recordStat({ host: 'audit', rawChars: 8, outChars: 8, savedChars: 0,
        rawText: '12345678', cleanedText: '12345678', cmd: '${writer}:' + i, rules: ['batch-${writer}'] });
    }`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { env, timeout: 30000 });
  let stderr = '';
  child.stderr.on('data', data => { stderr += data; });
  const [status, signal] = await once(child, 'close');
  assert.equal(status, 0, stderr || signal);
}

for (const rotate of [false, true]) {
  test(`4 × 70 concurrent writers${rotate ? ' across rotation' : ''} preserve every row and lifetime counts`, async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold-stats-'));
    const env = { ...process.env, OUTFOLD_HOME: home };
    const state = path.join(home, 'state');
    const log = path.join(state, 'stats.jsonl');
    const totals = path.join(state, 'totals.json');
    try {
      const prior = rotate ? 10000 : 0;
      if (rotate) {
        fs.mkdirSync(state);
        // Exactly 512 KiB: the first append keeps 512 of 1025 lines, including itself.
        const seed = Array.from({ length: 1024 }, (_, i) => JSON.stringify({ cmd: `old-${i}` }).padEnd(511) + '\n');
        fs.writeFileSync(log, seed.join(''));
        fs.writeFileSync(totals, JSON.stringify({ cmds: prior, rawChars: prior * 10, rules: { old: prior } }));
      }
      const writers = [0, 1, 2, 3];
      await Promise.all(writers.map(i => writeBatch(env, i)));
      // No API read (and thus no reader-assisted recovery) before these checks.
      const rows = read(log).trimEnd().split('\n').map(line => JSON.parse(line));
      const saved = JSON.parse(read(totals));
      assert.equal(saved.cmds, prior + 280);
      assert.equal(saved.rawChars, prior * 10 + 280 * 8);
      assert.equal(saved.byHost.audit.cmds, 280);
      assert.equal(saved.byTool.shell.cmds, 280);
      for (const i of writers) assert.equal(saved.rules[`batch-${i}`], 70);
      if (rotate) {
        assert.equal(saved.rules.old, prior);
        assert.equal(rows[0].cmd, 'old-513');
        assert.ok(fs.statSync(log).size <= 512 * 1024);
      }
      assert.equal(rows.length, (rotate ? 511 : 0) + 280);
      const expected = writers.flatMap(w => Array.from({ length: 70 }, (_, i) => `${w}:${i}`));
      assert.deepEqual(rows.slice(-280).map(r => r.cmd).sort(), expected.sort());
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
}

test('recordStat re-entered at append neither deadlocks nor loses a counter', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold-interleave-'));
  try {
    const code = `
      import fs from 'node:fs';
      import { recordStat } from ${store};
      const payload = { rawChars: 1, outChars: 1, skipTokenizer: true };
      const append = fs.appendFileSync;
      fs.appendFileSync = (...args) => {
        fs.appendFileSync = append;
        recordStat(payload);
        return append(...args);
      };
      recordStat(payload);`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
      env: { ...process.env, OUTFOLD_HOME: home }, timeout: 5000, encoding: 'utf8'
    });
    assert.equal(result.status, 0, result.stderr || String(result.error));
    assert.equal(read(path.join(home, 'state', 'stats.jsonl')).trim().split('\n').length, 2);
    assert.equal(JSON.parse(read(path.join(home, 'state', 'totals.json'))).cmds, 2);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});