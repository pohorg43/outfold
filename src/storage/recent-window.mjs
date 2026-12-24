/**
 * Fail-open, bounded recent-output fingerprint ring buffer in `state/outfold.db` (`node:sqlite`)
 * for the experimental opt-in `cross-output-dedup` rule.
 */

import crypto from 'node:crypto';
import { runTx, withStateDb } from './db.mjs';

export const RECENT_TTL_MS = 5 * 60 * 1000;
const MAX_NS_ENTRIES = 16;
const MAX_TOTAL_ENTRIES = 64;
const MAX_LINES = 1200;

export function makeRecentNamespace({ host = 'cli', sessionId = '', cwd = '' } = {}) {
  return crypto
    .createHash('sha256')
    .update(`${host}\0${sessionId}\0${cwd}`)
    .digest('hex')
    .slice(0, 16);
}

export function hashLine(line) {
  return crypto.createHash('sha256').update(String(line)).digest('hex').slice(0, 12);
}

export function loadRecentFingerprints(ns, env = process.env, now = Date.now()) {
  if (!ns) return [];
  try {
    return withStateDb(env, (db) => {
      const cutoff = now - RECENT_TTL_MS;
      const rows = db.prepare('SELECT ts, hashes_json FROM recent_window WHERE ns = ? AND ts >= ? ORDER BY id ASC').all(ns, cutoff);
      const out = [];
      for (const r of rows) {
        try {
          const hashes = JSON.parse(r.hashes_json || '[]');
          if (Array.isArray(hashes)) out.push({ ts: Number(r.ts), hashes });
        } catch {}
      }
      return out;
    }, { create: false, fallback: [] });
  } catch {
    return [];
  }
}

export function saveRecentFingerprints(ns, hashes, env = process.env, now = Date.now()) {
  if (!ns || !Array.isArray(hashes) || hashes.length < 6) return;
  try {
    const clipped = hashes.slice(0, MAX_LINES);
    withStateDb(env, (db) => runTx(db, () => {
      const cutoff = now - RECENT_TTL_MS;
      db.prepare('DELETE FROM recent_window WHERE ts < ?').run(cutoff);
      db.prepare('INSERT INTO recent_window (ns, ts, hashes_json) VALUES (?, ?, ?)').run(ns, now, JSON.stringify(clipped));

      const nsCount = db.prepare('SELECT COUNT(*) AS n FROM recent_window WHERE ns = ?').get(ns)?.n || 0;
      if (nsCount > MAX_NS_ENTRIES) {
        db.prepare(`
          DELETE FROM recent_window WHERE id IN (
            SELECT id FROM recent_window WHERE ns = ? ORDER BY id ASC LIMIT ?
          )
        `).run(ns, nsCount - MAX_NS_ENTRIES);
      }

      const total = db.prepare('SELECT COUNT(*) AS n FROM recent_window').get()?.n || 0;
      if (total > MAX_TOTAL_ENTRIES) {
        db.prepare(`
          DELETE FROM recent_window WHERE id IN (
            SELECT id FROM recent_window ORDER BY ts ASC, id ASC LIMIT ?
          )
        `).run(total - MAX_TOTAL_ENTRIES);
      }
    }));
  } catch {
    // Strictly fail-open
  }
}
