#!/usr/bin/env node
import fs from 'node:fs';
import { recordStat } from '../storage/stats-store.mjs';

const tmpFile = process.argv[2];
if (tmpFile) {
  let payload = null;
  try {
    payload = JSON.parse(fs.readFileSync(tmpFile, 'utf8'));
  } catch {
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
  if (payload && typeof payload === 'object') {
    recordStat(payload, process.env);
  }
}
