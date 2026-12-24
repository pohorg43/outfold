export { purgeStateDb, withStateDb } from './db.mjs';

export {
  resolveRawCacheDir,
  getRawCacheStats,
  clearRawCache,
  containsSensitiveSecrets,
  isSensitiveCommand,
  listRawCacheEntries,
  resolveRawCacheEntry,
  readRawCacheFile,
  queryRawOutput,
  saveRawOutput,
  formatRecallLabel
} from './raw-cache.mjs';

export {
  RECENT_TTL_MS,
  makeRecentNamespace,
  hashLine,
  loadRecentFingerprints,
  saveRecentFingerprints
} from './recent-window.mjs';

export {
  readTotals,
  readRecentRows,
  readLowSavingsCandidates,
  describeCommandBucket,
  recordStat,
  recordStatDetached
} from './stats-store.mjs';

export {
  computeOutputShape,
  recordDebugEvent,
  readDebugEvents,
  getDebugLogStats,
  clearDebugLog
} from './debug-log.mjs';

export {
  BASELINE_MIN_OK_RUNS,
  makeBaselineKey,
  isInherentHighEntropyBucket,
  loadBaseline,
  updateBaseline
} from './baseline-store.mjs';
