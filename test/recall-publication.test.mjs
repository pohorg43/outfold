import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEngine } from '../src/core/engine.mjs';
import { normalizeConfig } from '../src/config/schema.mjs';
import { formatRecallLabel, readRawCacheFile, saveRawOutput } from '../src/storage/raw-cache.mjs';

const log = Array.from({ length: 420 }, (_, i) => `row-${i} x${(i * 167) % 15183} record`).join('\n');

test('eviction by another hook before finish never leaves a stale recall marker', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outfold-link-'));
  try {
    const cache = { dir, maxFiles: 1 };
    let saved, evicted;
    const engine = createEngine(normalizeConfig({ rules: { enabled: ['cross-output-dedup'] } }, 'agy'), {
      saveRaw(text) {
        saved = saveRawOutput(text, cache);
        assert.equal(readRawCacheFile(saved.path), log);
        return saved;
      },
      formatRecallLabel, hashLine: text => text,
      saveRecentFingerprints() {
        const second = saveRawOutput('another command', cache);
        evicted = !!second.path && !fs.existsSync(saved.path);
      }
    });
    const result = engine.process(log, { tool: 'shell', maxLines: 20 });
    assert.ok(evicted);
    assert.ok(result.changed);
    assert.ok(!result.text.includes(saved.path));
    assert.equal(result.rawPath, '');
    assert.equal(result.text.split('raw unavailable').length, 2);
    assert.equal(result.outChars, result.text.length);
    assert.equal(result.savedChars, log.length - result.text.length);
    assert.equal(engine.process(result.text).text, result.text);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a failing availability check removes the generated JSON-table or partial link only', () => {
  const table = JSON.stringify(Array.from({ length: 300 }, (_, id) => ({ id, name: `module-${id}`, status: 'pass' })));
  for (const truncated of [false, true]) {
    const engine = createEngine({}, {
      saveRaw: () => ({ path: '/cache/old.txt', truncated, savedBytes: 124, totalBytes: table.length,
        isAvailable() { throw new Error('I/O failure'); } })
    });
    const result = engine.process(table, { maxLines: 20 });
    assert.ok(result.changed);
    assert.match(result.text, /raw unavailable/);
    assert.doesNotMatch(result.text, /old\.txt|partial raw|full raw JSON/);
    assert.equal(result.rawPath, '');
  }
});