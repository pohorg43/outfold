#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claimJson, scratchDir } from '../storage/scratch.mjs';
import { recordStat, recordStatTokens } from '../storage/stats-store.mjs';
import { countTokensMetrics } from './tokenizer.mjs';

// Only accept in-flight handoffs from the previous hook, not arbitrary paths.
function legacyPayload(file) {
  if (!/^outfold-stat-[1-9]\d{0,9}-[0-9a-f]{8}\.json$/.test(path.basename(file)) ||
      path.dirname(path.resolve(file)) !== path.resolve(os.tmpdir())) return;
  const claimed = path.join(scratchDir(), `outfold-stat-${process.pid}-${randomUUID()}.json`);
  return claimJson(file, claimed, p => Number.isFinite(p?.rawChars) && p.rawChars > 0 &&
    typeof p.rawText === 'string' && typeof p.cleanedText === 'string', true);
}

const source = process.argv[2];
try {
  if (source === '--stdin') {
    let text;
    try { text = fs.readFileSync(0, 'utf8'); } finally { try { fs.closeSync(0); } catch {} }
    const payload = JSON.parse(text);
    recordStatTokens(payload.id, countTokensMetrics(payload.rawText, payload.cleanedText));
  } else if (source) {
    const payload = legacyPayload(source);
    if (payload) recordStat(payload);
  }
} catch {
  // On the next access a dead worker's queued row is committed as skipped.
}
