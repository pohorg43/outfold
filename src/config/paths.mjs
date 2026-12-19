import os from 'node:os';
import path from 'node:path';

export const IS_WIN = process.platform === 'win32';
export const HOME = os.homedir();

export function resolveHome(env = process.env) {
  return env.HOME || env.USERPROFILE || HOME;
}

function expandHome(p, env = process.env) {
  if (!p || typeof p !== 'string') return '';
  const trimmed = p.trim();
  const h = resolveHome(env);
  if (trimmed === '~') return h;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(h, trimmed.slice(2));
  }
  return trimmed;
}

export function resolveOutfoldHome(env = process.env) {
  if (env.OUTFOLD_HOME?.trim()) return path.resolve(expandHome(env.OUTFOLD_HOME, env));
  const h = resolveHome(env);
  if (IS_WIN) {
    const base = env.LOCALAPPDATA || path.join(h, 'AppData', 'Local');
    return path.join(base, 'outfold');
  }
  return path.join(h, '.outfold');
}

export function resolveGlobalConfigDir(env = process.env) {
  if (env.OUTFOLD_CONFIG_DIR?.trim()) return path.resolve(expandHome(env.OUTFOLD_CONFIG_DIR, env));
  const h = resolveHome(env);
  if (IS_WIN) {
    const base = env.APPDATA || path.join(h, 'AppData', 'Roaming');
    return path.join(base, 'outfold');
  }
  const xdg = env.XDG_CONFIG_HOME?.trim();
  return path.join(xdg ? expandHome(xdg, env) : path.join(h, '.config'), 'outfold');
}

export function resolveRuntimePaths(env = process.env) {
  const homeDir = resolveOutfoldHome(env);
  const configDir = resolveGlobalConfigDir(env);
  return {
    homeDir,
    runtimeDir: path.join(homeDir, 'runtime'),
    stateDir: path.join(homeDir, 'state'),
    jobsDir: path.join(os.tmpdir(), 'outfold-jobs'),
    configDir,
    globalConfigFile: env.OUTFOLD_CONFIG?.trim()
      ? path.resolve(expandHome(env.OUTFOLD_CONFIG))
      : path.join(configDir, 'config.json'),
    defaultRawCacheDir: path.join(os.tmpdir(), 'outfold-raw-cache'),
    statsFile: path.join(homeDir, 'state', 'stats.jsonl'),
    totalsFile: path.join(homeDir, 'state', 'totals.json')
  };
}

export function resolveCustomPath(rawPath, fallback) {
  const expanded = expandHome(rawPath);
  return expanded ? path.resolve(expanded) : fallback;
}
