import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readRecentRows, readTotals } from '../src/storage/stats-store.mjs';

const store = JSON.stringify(new URL('../src/storage/stats-store.mjs', import.meta.url).href);

async function writeBatch(env, writer, count = 70) {
  const code = `
    import { recordStat } from ${store};
    for (let i = 0; i < ${count}; i++) {
      recordStat({
        host: 'cli', mode: 'smart', tool: 'shell',
        rawChars: 20, outChars: 10, savedChars: 10,
        rules: ['ansi'], cmd: 'w' + process.argv[1] + '-' + i, skipTokenizer: true
      });
    }
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code, String(writer)], {
    env, stdio: ['ignore', 'ignore', 'inherit'], timeout: 30000
  });
  const [status, signal] = await once(child, 'close');
  assert.equal(status, 0, signal);
}

for (const withLegacy of [false, true]) {
  test(`4 × 70 concurrent SQLite writers${withLegacy ? ' with legacy migration' : ''} preserve every row and lifetime counts`, async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold-stats-'));
    const env = { ...process.env, OUTFOLD_HOME: home };
    const state = path.join(home, 'state');
    try {
      if (withLegacy) {
        fs.mkdirSync(state, { recursive: true });
        fs.writeFileSync(path.join(state, 'totals.json'), JSON.stringify({
          schemaVersion: 1, cmds: 10000, compressedCmds: 9000, rawChars: 500000, outChars: 100000, savedChars: 400000,
          tokenizedRows: 0, rawTokens: 0, outTokens: 0, savedTokens: 0, rules: { ansi: 8000 },
          byHost: { cli: { cmds: 10000, compressed: 9000, raw: 500000, out: 100000, saved: 400000, rawTokens: 0, outTokens: 0, savedTokens: 0, tokenized: 0 } },
          byTool: { shell: { cmds: 10000, compressed: 9000, raw: 500000, out: 100000, saved: 400000 } },
          firstTs: 1, lastTs: 2
        }));
      }
      await Promise.all([0, 1, 2, 3].map((writer) => writeBatch(env, writer, 70)));
      const totals = readTotals(env);
      assert.equal(totals.cmds, (withLegacy ? 10000 : 0) + 280);
      assert.equal(totals.compressedCmds, (withLegacy ? 9000 : 0) + 280);
      assert.equal(totals.savedChars, (withLegacy ? 400000 : 0) + 2800);
      assert.equal(totals.rules.ansi, (withLegacy ? 8000 : 0) + 280);
      assert.equal(totals.byHost.cli.cmds, (withLegacy ? 10000 : 0) + 280);
      assert.equal(totals.byTool.shell.cmds, (withLegacy ? 10000 : 0) + 280);

      const recent = readRecentRows(500, env);
      const cmds = new Set(recent.map((r) => r.cmd));
      for (let w = 0; w < 4; w++) {
        for (let i = 0; i < 70; i++) assert.ok(cmds.has(`w${w}-${i}`), `missing w${w}-${i}`);
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
}
