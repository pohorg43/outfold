/**
 * Canonical schemaVersion 1 configuration specification for `outfold`.
 * Single source of truth for defaults, validation, normalization, and host budget presets.
 */

export const SCHEMA_VERSION = 1;
export const MODES = Object.freeze(['smart', 'lossless', 'off']);
export const MCP_POLICIES = Object.freeze(['safe', 'opt-in', 'off']);

export const DEFAULT_CONFIG = Object.freeze({
  schemaVersion: SCHEMA_VERSION,
  mode: 'smart',
  mcpPolicy: 'safe',
  categories: { disabled: [] },
  rules: { disabled: [], enabled: [] },
  tools: { allow: [], deny: [] },
  budgets: { maxChars: 24000, maxLines: 400 },
  anomalies: {
    maxErrors: 5,
    maxSpikes: 3,
    maxNovel: 3,
    maxRare: 3,
    maxSurface: 5,
    maxChars: 1600
  },
  patterns: {
    error: [],
    warn: [],
    surface: [],
    ignore: []
  },
  rawCache: {
    enabled: true,
    skipSecrets: true,
    maxFiles: 30,
    maxMb: 50,
    singleMaxMb: 25,
    ttlHours: 24,
    dir: ''
  },
  privacy: {
    secrets: true,
    credentialFiles: false,
    promptInjection: false
  },
  debugLog: {
    enabled: false,
    maxKb: 512
  },
  integrations: {
    rtk: { enabled: true, rewrite: true }
  },
  hosts: {
    agy: { budgets: { maxChars: 9200, maxLines: 220 }, windowsShell: 'auto' },
    opencode: { budgets: { maxChars: 24000, maxLines: 400 } },
    pi: { budgets: { maxChars: 24000, maxLines: 400 } },
    claude: { budgets: { maxChars: 16000, maxLines: 300 } },
    dsh: { budgets: { maxChars: 24000, maxLines: 400 } },
    codex: { budgets: { maxChars: 16000, maxLines: 300 }, windowsShell: 'auto' },
    hermes: { budgets: { maxChars: 24000, maxLines: 400 } }
  }
});

// JSON objects can shadow toString and make numeric conversion throw.
export function numericSetting(value) {
  try { return Number(value); } catch { return NaN; }
}

const clampInt = (v, fallback, min, max) => {
  const n = numericSetting(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
};

const uniqStrings = (arr) =>
  Array.isArray(arr)
    ? [...new Set(arr.map((s) => String(s || '').trim()).filter(Boolean))]
    : [];

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

export function deepMerge(base, patch) {
  if (!isPlainObject(patch)) return base;
  const out = isPlainObject(base) ? { ...base } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    out[k] = isPlainObject(v) && isPlainObject(out[k]) ? deepMerge(out[k], v) : v;
  }
  return out;
}

export function normalizeBudgets(budgets, hostBudgets) {
  const effective = hostBudgets ? deepMerge(budgets, hostBudgets) : budgets;
  return {
    maxChars: clampInt(effective?.maxChars, DEFAULT_CONFIG.budgets.maxChars, 1000, 500000),
    maxLines: clampInt(effective?.maxLines, DEFAULT_CONFIG.budgets.maxLines, 20, 20000)
  };
}

export function normalizeConfig(raw = {}, hostId = '') {
  const merged = deepMerge(structuredClone(DEFAULT_CONFIG), isPlainObject(raw) ? raw : {});
  const hostOverride = hostId && isPlainObject(merged.hosts?.[hostId]) ? merged.hosts[hostId] : null;

  const mode = MODES.includes(hostOverride?.mode)
    ? hostOverride.mode
    : MODES.includes(merged.mode)
      ? merged.mode
      : DEFAULT_CONFIG.mode;

  const mcpPolicy = MCP_POLICIES.includes(merged.mcpPolicy) ? merged.mcpPolicy : DEFAULT_CONFIG.mcpPolicy;

  return {
    schemaVersion: SCHEMA_VERSION,
    mode,
    mcpPolicy,
    categories: {
      disabled: uniqStrings(merged.categories?.disabled)
    },
    rules: {
      disabled: uniqStrings(merged.rules?.disabled),
      enabled: uniqStrings(merged.rules?.enabled)
    },
    tools: {
      allow: uniqStrings(merged.tools?.allow),
      deny: uniqStrings(merged.tools?.deny)
    },
    budgets: normalizeBudgets(merged.budgets, hostOverride?.budgets),
    anomalies: {
      maxErrors: clampInt(merged.anomalies?.maxErrors, DEFAULT_CONFIG.anomalies.maxErrors, 0, 20),
      maxSpikes: clampInt(merged.anomalies?.maxSpikes, DEFAULT_CONFIG.anomalies.maxSpikes, 0, 20),
      maxNovel: clampInt(merged.anomalies?.maxNovel, DEFAULT_CONFIG.anomalies.maxNovel, 0, 20),
      maxRare: clampInt(merged.anomalies?.maxRare, DEFAULT_CONFIG.anomalies.maxRare, 0, 20),
      maxSurface: clampInt(merged.anomalies?.maxSurface, DEFAULT_CONFIG.anomalies.maxSurface, 0, 20),
      maxChars: clampInt(merged.anomalies?.maxChars, DEFAULT_CONFIG.anomalies.maxChars, 0, 8000)
    },
    patterns: {
      error: uniqStrings(merged.patterns?.error).filter((s) => s.length <= 200).slice(0, 32),
      warn: uniqStrings(merged.patterns?.warn).filter((s) => s.length <= 200).slice(0, 32),
      surface: uniqStrings(merged.patterns?.surface).filter((s) => s.length <= 200).slice(0, 32),
      ignore: uniqStrings(merged.patterns?.ignore).filter((s) => s.length <= 200).slice(0, 32)
    },
    rawCache: {
      enabled: merged.rawCache?.enabled !== false,
      skipSecrets: merged.rawCache?.skipSecrets !== false,
      maxFiles: clampInt(merged.rawCache?.maxFiles, DEFAULT_CONFIG.rawCache.maxFiles, 1, 500),
      maxMb: clampInt(merged.rawCache?.maxMb, DEFAULT_CONFIG.rawCache.maxMb, 1, 2048),
      singleMaxMb: clampInt(merged.rawCache?.singleMaxMb, DEFAULT_CONFIG.rawCache.singleMaxMb, 1, 512),
      ttlHours: clampInt(merged.rawCache?.ttlHours, DEFAULT_CONFIG.rawCache.ttlHours, 0, 720),
      dir: typeof merged.rawCache?.dir === 'string' ? merged.rawCache.dir.trim() : ''
    },
    privacy: {
      secrets: merged.privacy?.secrets !== false,
      credentialFiles: merged.privacy?.credentialFiles === true,
      promptInjection: merged.privacy?.promptInjection === true
    },
    debugLog: {
      enabled: merged.debugLog?.enabled === true,
      maxKb: clampInt(merged.debugLog?.maxKb, DEFAULT_CONFIG.debugLog.maxKb, 64, 4096)
    },
    integrations: {
      rtk: {
        enabled: merged.integrations?.rtk?.enabled !== false,
        rewrite: merged.integrations?.rtk?.rewrite !== false
      }
    },
    hosts: isPlainObject(merged.hosts) ? merged.hosts : structuredClone(DEFAULT_CONFIG.hosts),
    windowsShell: ['auto', 'powershell', 'cmd'].includes(hostOverride?.windowsShell)
      ? hostOverride.windowsShell
      : 'auto'
  };
}
