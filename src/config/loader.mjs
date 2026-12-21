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
import { deepMerge, MODES, MCP_POLICIES, normalizeConfig } from './schema.mjs';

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
    if (!file || !fs.existsSync(file)) return null;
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

export function loadConfig({ host = '', cwd = process.cwd(), env = process.env, configFile = '' } = {}) {
  const paths = resolveRuntimePaths(env);
  const globalFile = configFile || paths.globalConfigFile;
  const globalRaw = readJsonSafe(globalFile);
  const projectFile = env.OUTFOLD_NO_PROJECT_CONFIG === '1' ? null : findProjectConfig(cwd);
  const projectRaw = projectFile ? readJsonSafe(projectFile) : null;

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

  const maxChars = Number(env.OUTFOLD_MAX_CHARS);
  if (Number.isFinite(maxChars) && maxChars >= 1000) cfg.budgets.maxChars = Math.trunc(maxChars);
  const maxLines = Number(env.OUTFOLD_MAX_LINES);
  if (Number.isFinite(maxLines) && maxLines >= 20) cfg.budgets.maxLines = Math.trunc(maxLines);

  const rawEn = parseBool(env.OUTFOLD_RAW_CACHE);
  if (rawEn !== undefined) cfg.rawCache.enabled = rawEn;
  if (env.OUTFOLD_RAW_CACHE_DIR !== undefined) cfg.rawCache.dir = String(env.OUTFOLD_RAW_CACHE_DIR).trim();

  const rtkEn = parseBool(env.OUTFOLD_RTK);
  if (rtkEn !== undefined) {
    cfg.integrations.rtk.enabled = rtkEn;
    cfg.integrations.rtk.rewrite = rtkEn;
  }

  // Hard kill switch always wins over mode overrides
  if (parseBool(env.OUTFOLD_DISABLED) === true) {
    cfg.mode = 'off';
  }

  return cfg;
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
