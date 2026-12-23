import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { clearRawCache, listRawCacheEntries, saveRawOutput } from '../src/storage/raw-cache.mjs';
import { tryLock } from '../src/storage/dir-lock.mjs';

const store = JSON.stringify(new URL('../src/storage/raw-cache.mjs', import.meta.url).href);
const mutex = JSON.stringify(new URL('../src/storage/dir-lock.mjs', import.meta.url).href);
const lock = '.outfold-raw.lock';

function fixture(name, run) {
  test(name, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold-cache-race-'));
    try { await run(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
}

fixture('a live writer excludes publishing, eviction and clear; a crashed holder is reclaimed', dir => {
  const cfg = { dir, maxFiles: 1 };
  const original = saveRawOutput('first', cfg);
  const unlock = tryLock(dir, lock);
  assert.equal(typeof unlock, 'function');
  try {
    assert.equal(saveRawOutput('second', cfg).path, '');
    assert.equal(clearRawCache(cfg).removed, 0);
    assert.equal(fs.readFileSync(original.path, 'utf8'), 'first');
    assert.equal(tryLock(dir, lock), undefined);
  } finally { unlock(); }
  const code = `import {tryLock} from ${mutex}; if (!tryLock(process.argv[1], '${lock}')) process.exit(1);`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', code, dir], { timeout: 8000 });
  assert.equal(child.status, 0, child.error?.message || child.stderr.toString());
  assert.ok(fs.existsSync(path.join(dir, lock)));
  const fresh = saveRawOutput('third', cfg);
  assert.equal(fs.readFileSync(fresh.path, 'utf8'), 'third');
  assert.equal(fs.existsSync(original.path), false);
  assert.deepEqual(fs.readdirSync(dir), [path.basename(fresh.path)]);
});

fixture('concurrent writers never mutually evict all entries or expose incomplete content', async dir => {
  const code = `
    import fs from 'node:fs';
    import {saveRawOutput} from ${store};
    const [dir, id] = process.argv.slice(1);
    const cfg = { dir, maxFiles: 1 };
    for (let i = 0; i < 25; i++) {
      const text = id.repeat(10000) + i;
      const saved = saveRawOutput(text, cfg);
      if (!saved.path) continue; // another writer can hold the lock
      try {
        if (fs.readFileSync(saved.path, 'utf8') !== text) throw Error('torn read');
      } catch (err) { if (err.code !== 'ENOENT') throw err; } // later eviction is legitimate
    }
  `;
  await Promise.all(['a','b','c','d'].map(async id => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code, dir, id], {
      stdio: ['ignore', 'ignore', 'inherit'], timeout: 20000
    });
    const [status, signal] = await once(child, 'close');
    assert.equal(status, 0, signal);
  }));
  const entries = listRawCacheEntries({ dir });
  assert.equal(entries.length, 1);
  assert.match(fs.readFileSync(entries[0].path, 'utf8'), /^([a-d])\1{9999}\d{1,2}$/);
  assert.deepEqual(fs.readdirSync(dir), [path.basename(entries[0].path)]);
});