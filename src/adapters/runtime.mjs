/**
 * Shared runtime installer & helper utilities for thin host delegates.
 * Copies `outfold` once into `~/.outfold/runtime` (or `%LOCALAPPDATA%\outfold\runtime`),
 * so all connected agents share a single copy of rules, policy, and vendored tokenizer.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { IS_WIN, resolveHome, resolveRuntimePaths } from '../config/paths.mjs';

export function findExecutable(names, extraDirs = [], env = process.env) {
  const dirs = [...(env.PATH || '').split(path.delimiter).filter(Boolean), ...extraDirs.filter(Boolean)];
  const exts = IS_WIN ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of dirs) {
    for (const name of names) {
      for (const ext of exts) {
        const fp = path.join(dir, name.endsWith(ext) ? name : `${name}${ext}`);
        try {
          if (fs.existsSync(fp) && fs.statSync(fp).isFile()) return fp;
        } catch {}
      }
    }
  }
  return null;
}

export function readJsonSafe(file) {
  try {
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  } catch {
    return null;
  }
}

export function writeJsonPretty(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

export function syncSharedRuntime(repoRoot, { dryRun = false, env = process.env } = {}) {
  const { runtimeDir } = resolveRuntimePaths(env);
  const actions = [{ op: 'sync', target: runtimeDir }];
  if (dryRun) return { runtimeDir, actions };

  // Avoid self-copy if already running from inside runtimeDir
  if (path.resolve(repoRoot) !== path.resolve(runtimeDir)) {
    fs.mkdirSync(runtimeDir, { recursive: true });
    for (const rel of ['package.json', 'LICENSE', 'bin', 'src', 'assets']) {
      const src = path.join(repoRoot, rel);
      const dst = path.join(runtimeDir, rel);
      if (!fs.existsSync(src)) continue;
      if (fs.statSync(src).isDirectory()) {
        fs.rmSync(dst, { recursive: true, force: true });
        fs.cpSync(src, dst, { recursive: true });
      } else {
        fs.copyFileSync(src, dst);
      }
    }
  }

  // Optional user-local CLI shim on POSIX (`~/.local/bin/outfold`)
  if (!IS_WIN) {
    const localBin = path.join(resolveHome(env), '.local', 'bin');
    const shim = path.join(localBin, 'outfold');
    try {
      fs.mkdirSync(localBin, { recursive: true });
      const binScript = path.join(runtimeDir, 'bin', 'outfold.mjs');
      fs.writeFileSync(shim, `#!/usr/bin/env sh\nexec node "${binScript}" "$@"\n`, { mode: 0o755 });
      actions.push({ op: 'write', target: shim });
    } catch {}
  }

  return { runtimeDir, actions };
}

export function removeSharedRuntime({ dryRun = false, env = process.env } = {}) {
  const { runtimeDir } = resolveRuntimePaths(env);
  const actions = [];
  if (fs.existsSync(runtimeDir)) {
    actions.push({ op: 'remove', target: runtimeDir });
    if (!dryRun) fs.rmSync(runtimeDir, { recursive: true, force: true });
  }
  if (!IS_WIN) {
    const shim = path.join(resolveHome(env), '.local', 'bin', 'outfold');
    if (fs.existsSync(shim)) {
      actions.push({ op: 'remove', target: shim });
      if (!dryRun) fs.rmSync(shim, { force: true });
    }
  }
  return actions;
}

export function tryExecQuiet(bin, args) {
  try {
    execFileSync(bin, args, { stdio: 'ignore', timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}
