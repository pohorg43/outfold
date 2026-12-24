/**
 * Configuration loader with deterministic precedence:
 *   OUTFOLD_* env (OUTFOLD_DISABLED=1 hard kill-switch always wins)
 *   > nearest project `.outfold.json`
 *   > global `~/.config/outfold/config.json`
 *   > built-in schema defaults.
 */

import fs from 'node:fs';
import path from 'node:path';
import { resolveRuntimePaths } from './paths.mjs';
import { DEFAULT_CONFIG, deepMerge, MODES, MCP_POLICIES, normalizeBudgets, normalizeConfig, numericSetting } from './schema.mjs';

const parseCsv = (v) =>
  String(v || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

const parseBool = (v) => {
  if (v === undefined || v === null || v === '') return undefined;
  const s = String(v).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  return undefined;
};

function readJsonSafe(file) {
  try {
    // Reserve null for a present but unreadable or invalid layer.
    if (!file || !fs.existsSync(file)) return undefined;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function findProjectConfig(cwd = process.cwd()) {
  let dir = path.resolve(cwd || process.cwd());
  for (let depth = 0; depth < 12; depth++) {
    const candidate = path.join(dir, '.outfold.json');
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function parseBudget(v, min) {
  const n = numericSetting(v);
  return Number.isFinite(n) && n >= min ? Math.trunc(n) : undefined;
}

function resolveConfig({ host = '', cwd = process.cwd(), env = process.env, configFile = '' }) {
  const paths = resolveRuntimePaths(env);
  const globalFile = configFile || paths.globalConfigFile;
  const globalRaw = readJsonSafe(globalFile);
  const projectFile = env.OUTFOLD_NO_PROJECT_CONFIG === '1' ? null : findProjectConfig(cwd);
  const projectRaw = readJsonSafe(projectFile);

  let merged = {};
  if (globalRaw) merged = deepMerge(merged, globalRaw);
  if (projectRaw) merged = deepMerge(merged, projectRaw);

  // Union user pattern lists across global + project configs instead of overwriting
  if (globalRaw?.patterns && projectRaw?.patterns) {
    const unionList = (a, b) => [
      ...new Set([...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])])
    ];
    merged.patterns = {
      error: unionList(globalRaw.patterns.error, projectRaw.patterns.error),
      warn: unionList(globalRaw.patterns.warn, projectRaw.patterns.warn),
      surface: unionList(globalRaw.patterns.surface, projectRaw.patterns.surface),
      ignore: unionList(globalRaw.patterns.ignore, projectRaw.patterns.ignore)
    };
  }

  const cfg = normalizeConfig(merged, host);

  // Environment overrides
  if (MODES.includes(env.OUTFOLD_MODE)) cfg.mode = env.OUTFOLD_MODE;
  if (MCP_POLICIES.includes(env.OUTFOLD_MCP_POLICY)) cfg.mcpPolicy = env.OUTFOLD_MCP_POLICY;
  if (env.OUTFOLD_DISABLE_CATEGORIES !== undefined) cfg.categories.disabled = parseCsv(env.OUTFOLD_DISABLE_CATEGORIES);
  if (env.OUTFOLD_DISABLE_RULES !== undefined) cfg.rules.disabled = parseCsv(env.OUTFOLD_DISABLE_RULES);
  if (env.OUTFOLD_ENABLE_RULES !== undefined) cfg.rules.enabled = parseCsv(env.OUTFOLD_ENABLE_RULES);
  if (env.OUTFOLD_ALLOW_TOOLS !== undefined) cfg.tools.allow = parseCsv(env.OUTFOLD_ALLOW_TOOLS);
  if (env.OUTFOLD_DENY_TOOLS !== undefined) cfg.tools.deny = parseCsv(env.OUTFOLD_DENY_TOOLS);

  const maxChars = parseBudget(env.OUTFOLD_MAX_CHARS, 1000);
  if (maxChars !== undefined) cfg.budgets.maxChars = maxChars;
  const maxLines = parseBudget(env.OUTFOLD_MAX_LINES, 20);
  if (maxLines !== undefined) cfg.budgets.maxLines = maxLines;

  const rawEn = parseBool(env.OUTFOLD_RAW_CACHE);
  if (rawEn !== undefined) cfg.rawCache.enabled = rawEn;
  if (env.OUTFOLD_RAW_CACHE_DIR !== undefined) cfg.rawCache.dir = String(env.OUTFOLD_RAW_CACHE_DIR).trim();

  const dbgEn = parseBool(env.OUTFOLD_DEBUG_LOG);
  if (dbgEn !== undefined) cfg.debugLog.enabled = dbgEn;

  const privEn = parseBool(env.OUTFOLD_PRIVACY);
  if (privEn === false) {
    cfg.privacy.secrets = false;
    cfg.privacy.credentialFiles = false;
    cfg.privacy.promptInjection = false;
  } else if (privEn === true) {
    cfg.privacy.secrets = true;
  }

  const rtkEn = parseBool(env.OUTFOLD_RTK);
  if (rtkEn !== undefined) {
    cfg.integrations.rtk.enabled = rtkEn;
    cfg.integrations.rtk.rewrite = rtkEn;
  }

  // Hard kill switch always wins over mode overrides
  if (parseBool(env.OUTFOLD_DISABLED) === true) {
    cfg.mode = 'off';
  }

  return { cfg, merged, globalRaw, projectRaw, env, maxChars, maxLines, rawEn };
}

export function loadConfig(options = {}) {
  return resolveConfig(options).cfg;
}

// Management only: one snapshot for doctor and every host, including hosts.cli.
export function loadConfigReport(options = {}) {
  const { cfg, merged, globalRaw, projectRaw, env, maxChars, maxLines, rawEn } = resolveConfig(options);
  const { budgets: base, hosts } = deepMerge(DEFAULT_CONFIG, merged);
  const ignored = new Set();
  if (globalRaw === null) ignored.add('global');
  if (projectRaw === null) ignored.add('project');
  if (env.OUTFOLD_MAX_CHARS !== undefined && maxChars === undefined) ignored.add('env.OUTFOLD_MAX_CHARS');
  if (env.OUTFOLD_MAX_LINES !== undefined && maxLines === undefined) ignored.add('env.OUTFOLD_MAX_LINES');
  if (env.OUTFOLD_RAW_CACHE !== undefined && rawEn === undefined) ignored.add('env.OUTFOLD_RAW_CACHE');

  function describe(section, values, overrides = {}, host = '') {
    const fields = {};
    for (const [key, value] of Object.entries(values)) {
      // Only normalized numbers and booleans; never expose paths or raw input.
      if (typeof value !== 'number' && typeof value !== 'boolean') continue;
      if (overrides[key] !== undefined) {
        fields[key] = { value: overrides[key], source: 'env' };
        continue;
      }
      // Presence before defaults matters: a saved preset is an explicit file value.
      const nested = host && hosts?.[host]?.budgets?.[key] !== undefined;
      const read = layer => (nested ? layer?.hosts?.[host] : layer)?.[section]?.[key];
      const input = read(merged);
      let source = nested ? 'host-preset' : 'default';
      if (input !== undefined) {
        const file = read(projectRaw) !== undefined ? 'project' : 'global';
        // clampInt falls back to the general default, not the preset, for non-finite input.
        const valid = typeof value === 'boolean' ? typeof input === 'boolean' : Number.isFinite(numericSetting(input));
        if (valid) source = nested ? file + '.host' : file;
        else {
          source = 'default';
          ignored.add([file, ...(nested ? ['hosts', host] : []), section, key].join('.'));
        }
      }
      fields[key] = { value, source };
    }
    return fields;
  }

  const budgets = {};
  for (const host of ['cli', ...Object.keys(DEFAULT_CONFIG.hosts)]) {
    const values = normalizeBudgets(base, hosts?.[host]?.budgets);
    budgets[host] = describe('budgets', values, { maxChars, maxLines }, host);
  }
  const anomalies = describe('anomalies', cfg.anomalies);
  const rawCache = describe('rawCache', cfg.rawCache, { enabled: rawEn });
  const limitedBy = rawCache.maxMb.value < rawCache.singleMaxMb.value ? 'maxMb' : 'singleMaxMb';
  rawCache.fileCapMb = { ...rawCache[limitedBy], limitedBy };
  const effectiveLimits = { budgets, anomalies, rawCache, ignored: [...ignored] };
  return { mode: cfg.mode, mcpPolicy: cfg.mcpPolicy, effectiveLimits };
}

export function saveGlobalConfig(cfg, { env = process.env, configFile = '' } = {}) {
  const paths = resolveRuntimePaths(env);
  const file = configFile || paths.globalConfigFile;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const normalized = normalizeConfig(cfg);
  const { windowsShell: _drop, ...persistable } = normalized;
  fs.writeFileSync(file, JSON.stringify(persistable, null, 2) + '\n', 'utf8');
  return { file, config: persistable };
}
