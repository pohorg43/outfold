/**
 * Shared runtime installer & helper utilities for thin host delegates.
 * Copies `outfold` once into `~/.outfold/runtime` (or `%LOCALAPPDATA%\outfold\runtime`),
 * so all connected agents share a single copy of rules, policy, and vendored tokenizer.
 */

import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { envValue, IS_WIN, resolveHome, resolveRuntimePaths } from '../config/paths.mjs';
import { MANIFEST_FILE, RUNTIME_PARTS, runtimeManifest, sameRuntime } from './runtime-manifest.mjs';

export function findExecutable(names, extraDirs = [], env = process.env) {
  const dirs = [...(envValue(env, 'PATH') || '').split(path.delimiter).filter(Boolean), ...extraDirs.filter(Boolean)];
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

export function stripJsonc(text) {
  const s = String(text || '').replace(/^\uFEFF/, '');
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const next = s[i + 1];
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < s.length && s[i] !== '\n') i++;
      if (i < s.length) out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < s.length && !(s[i] === '*' && s[i + 1] === '/')) i++;
      i++;
      continue;
    }
    out += ch;
  }
  // Remove trailing commas before `}` or `]` outside strings.
  let clean = '';
  inStr = false;
  esc = false;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (inStr) {
      clean += ch;
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      clean += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j++;
      if (out[j] === '}' || out[j] === ']') continue;
    }
    clean += ch;
  }
  return clean;
}

export function readJsonSafe(file) {
  try {
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) : null;
  } catch {
    return null;
  }
}

export function readJsoncSafe(file) {
  try {
    return fs.existsSync(file) ? JSON.parse(stripJsonc(fs.readFileSync(file, 'utf8'))) : null;
  } catch {
    return null;
  }
}

export function readJsonStrict(file) {
  if (!file || !fs.existsSync(file)) return { exists: false, data: null, error: null };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { exists: true, data: null, error: new Error('Expected a JSON object') };
    }
    return { exists: true, data: parsed, error: null };
  } catch (err) {
    return { exists: true, data: null, error: err };
  }
}

export function delegateMatchesRuntime(src, runtimeDir, ...segments) {
  if (!src || !runtimeDir) return false;
  const expectedUrl = pathToFileURL(path.join(runtimeDir, ...segments)).href;
  return src.includes(JSON.stringify(expectedUrl));
}

export function writeJsonPretty(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

// Paths written into shell scripts and hook commands are literals, not expansions.
export function quotedPosixFile(file) {
  return '"' + file.replace(/["$`\\]/g, '\\$&') + '"';
}

export function syncSharedRuntime(repoRoot, { dryRun = false, env = process.env } = {}) {
  const { runtimeDir } = resolveRuntimePaths(env);
  const actions = [{ op: 'sync', target: runtimeDir }];
  if (dryRun) return { runtimeDir, actions };

  // Never bless a modified installation by rebuilding its reference from itself.
  if (!sameRuntime(repoRoot, runtimeDir)) {
    const baseline = runtimeManifest(repoRoot);
    fs.mkdirSync(runtimeDir, { recursive: true });
    for (const rel of RUNTIME_PARTS) {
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
    writeJsonPretty(path.join(runtimeDir, MANIFEST_FILE), baseline);
  }

  // Optional user-local CLI shim on POSIX (`~/.local/bin/outfold`)
  if (!IS_WIN) {
    const localBin = path.join(resolveHome(env), '.local', 'bin');
    const shim = path.join(localBin, 'outfold');
    try {
      fs.mkdirSync(localBin, { recursive: true });
      const binScript = path.join(runtimeDir, 'bin', 'outfold.mjs');
      fs.writeFileSync(shim, `#!/usr/bin/env sh\nexec node ${quotedPosixFile(binScript)} "$@"\n`, { mode: 0o755 });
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

export function removeStandaloneRtkHooks(groups) {
  if (!Array.isArray(groups)) return { groups: [], removed: 0 };
  let removed = 0;
  const next = [];
  for (const entry of groups) {
    if (!entry || typeof entry !== 'object' || !Array.isArray(entry.hooks)) {
      next.push(entry);
      continue;
    }
    const keptHooks = entry.hooks.filter((h) => {
      const cmd = String(h?.command || '');
      if (/\brtk\b/i.test(cmd) && !/\boutfold\b/i.test(cmd)) {
        removed++;
        return false;
      }
      return true;
    });
    if (keptHooks.length > 0) {
      next.push(keptHooks.length === entry.hooks.length ? entry : { ...entry, hooks: keptHooks });
    }
  }
  return { groups: next, removed };
}

export function tryExecQuiet(bin, args) {
  try {
    execFileSync(bin, args, { stdio: 'ignore', timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

export function tryExecQuietAsync(bin, args) {
  return new Promise((resolve) => {
    try {
      execFile(bin, args, { timeout: 5000, windowsHide: true }, (err) => resolve(!err));
    } catch {
      resolve(false);
    }
  });
}
