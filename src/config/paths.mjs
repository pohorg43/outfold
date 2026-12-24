import os from 'node:os';
import path from 'node:path';

export const IS_WIN = process.platform === 'win32';
export const HOME = os.homedir();

// Plain environment snapshots (unlike Windows process.env) are case-sensitive.
export function envValue(env, name, isWin = IS_WIN) {
  if (env[name] !== undefined || !isWin) return env[name];
  const upper = name.toUpperCase();
  const key = Object.keys(env).find(k => k.toUpperCase() === upper);
  return key === undefined ? undefined : env[key];
}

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
  // Embedded callers can provide an isolated environment distinct from this process.
  const tmp = env === process.env ? os.tmpdir() : (IS_WIN
    ? envValue(env, 'TEMP') || envValue(env, 'TMP') || envValue(env, 'TMPDIR')
    : env.TMPDIR || env.TMP || env.TEMP) || os.tmpdir();
  return {
    homeDir,
    runtimeDir: path.join(homeDir, 'runtime'),
    stateDir: path.join(homeDir, 'state'),
    jobsDir: path.join(tmp, 'outfold-jobs'),
    configDir,
    globalConfigFile: env.OUTFOLD_CONFIG?.trim()
      ? path.resolve(expandHome(env.OUTFOLD_CONFIG, env))
      : path.join(configDir, 'config.json'),
    defaultRawCacheDir: path.join(tmp, 'outfold-raw-cache'),
    stateDbFile: path.join(homeDir, 'state', 'outfold.db'),
    statsFile: path.join(homeDir, 'state', 'stats.jsonl'),
    totalsFile: path.join(homeDir, 'state', 'totals.json'),
    debugLogFile: path.join(homeDir, 'state', 'debug.jsonl')
  };
}

export function resolveCustomPath(rawPath, fallback, env = process.env) {
  const expanded = expandHome(rawPath, env);
  return expanded ? path.resolve(expanded) : fallback;
}
