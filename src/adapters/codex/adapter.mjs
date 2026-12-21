/**
 * Thin OpenAI Codex CLI (`codex`) adapter — registers a cross-platform fail-open
 * `PreToolUse` (`Bash`) hook in `$CODEX_HOME/hooks.json` (default `~/.codex/hooks.json`).
 *
 * Protocol verified against `openai/codex` (`codex-rs/hooks/src/engine/output_parser.rs`):
 * - To rewrite a command: emit BOTH `permissionDecision: "allow"` AND `updatedInput`.
 * - To pass through or fail open: emit EMPTY stdout and exit 0 (never emit
 *   `permissionDecision: "allow"` without `updatedInput`, which Codex rejects).
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { IS_WIN, resolveHome, resolveRuntimePaths } from '../../config/paths.mjs';
import { findExecutable, readJsonSafe, writeJsonPretty } from '../runtime.mjs';

const HOOK_MARKER = 'outfold-codex-hook';

function expandHome(p, home) {
  const s = String(p || '').trim();
  if (s === '~') return home;
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(home, s.slice(2));
  return s;
}

function buildCodexHookDelegate(runtimeDir, version) {
  const runnerUrl = pathToFileURL(path.join(runtimeDir, 'src', 'core', 'runner.mjs')).href;
  const cfgUrl = pathToFileURL(path.join(runtimeDir, 'src', 'config', 'loader.mjs')).href;

  return `#!/usr/bin/env node
// Thin outfold v${version} PreToolUse hook delegate for OpenAI Codex CLI (${HOOK_MARKER}).
// Uses dynamic imports inside try/catch so missing/stale runtime files always fail open
// with empty stdout (Codex rejects permissionDecision:"allow" without updatedInput).
import fs from 'node:fs';

let input = {};
try { input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch {}

try {
  const cmd = input?.tool_input?.command;
  if (typeof cmd === 'string' && cmd.trim()) {
    const [{ loadConfig }, { buildWrappedCommand }] = await Promise.all([
      import(${JSON.stringify(cfgUrl)}),
      import(${JSON.stringify(runnerUrl)})
    ]);
    const cfg = loadConfig({ host: 'codex' });
    if (cfg.mode !== 'off') {
      const wrapped = buildWrappedCommand(cmd, { host: 'codex', config: cfg });
      if (wrapped.rewritten) {
        process.stdout.write(JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'allow',
            updatedInput: { ...input.tool_input, command: wrapped.rewritten }
          }
        }) + '\\n');
        process.exit(0);
      }
    }
  }
} catch {}
`;
}

function isOutfoldEntry(entry) {
  return Array.isArray(entry?.hooks) && entry.hooks.some((h) => String(h?.command || '').includes(HOOK_MARKER));
}

export const codexAdapter = {
  id: 'codex',
  label: 'Codex',

  detect(env = process.env) {
    const home = resolveHome(env);
    const codexHome = env.CODEX_HOME?.trim()
      ? path.resolve(expandHome(env.CODEX_HOME, home))
      : path.join(home, '.codex');
    const hooksFile = path.join(codexHome, 'hooks.json');
    const hookFile = path.join(resolveRuntimePaths(env).homeDir, 'hooks', `${HOOK_MARKER}.mjs`);
    const bin = findExecutable(['codex'], [path.join(home, '.local', 'bin'), path.join(home, '.npm-global', 'bin')], env);

    const hooksJson = readJsonSafe(hooksFile);
    const preList = Array.isArray(hooksJson?.hooks?.PreToolUse) ? hooksJson.hooks.PreToolUse : [];
    const registered = preList.some(isOutfoldEntry);
    let version = '';
    if (fs.existsSync(hookFile)) {
      const m = fs.readFileSync(hookFile, 'utf8').match(/outfold v([0-9.]+)/);
      version = m ? m[1] : '';
    }

    return {
      id: this.id,
      label: this.label,
      detected: Boolean(bin || fs.existsSync(hooksFile) || fs.existsSync(path.join(codexHome, 'config.toml')) || fs.existsSync(codexHome)),
      installed: Boolean(registered && fs.existsSync(hookFile)),
      version,
      bin: bin || '',
      codexHome,
      hooksFile,
      hookFile,
      location: hooksFile
    };
  },

  install({ runtimeDir, version, state, dryRun = false }) {
    const actions = [
      { op: 'write', target: state.hookFile },
      { op: 'patch', target: state.hooksFile }
    ];
    if (dryRun) return { actions };

    fs.mkdirSync(path.dirname(state.hookFile), { recursive: true });
    fs.writeFileSync(state.hookFile, buildCodexHookDelegate(runtimeDir, version), { mode: 0o755 });

    const data = readJsonSafe(state.hooksFile) || {};
    data.hooks = data.hooks && typeof data.hooks === 'object' ? data.hooks : {};
    const pre = Array.isArray(data.hooks.PreToolUse) ? data.hooks.PreToolUse.filter((e) => !isOutfoldEntry(e)) : [];
    pre.push({
      matcher: 'Bash',
      hooks: [{ type: 'command', command: `node "${IS_WIN ? state.hookFile.replace(/\\/g, '/') : state.hookFile}"` }]
    });
    data.hooks.PreToolUse = pre;
    writeJsonPretty(state.hooksFile, data);
    return { actions };
  },

  uninstall({ state, dryRun = false }) {
    const actions = [];
    if (fs.existsSync(state.hookFile)) {
      actions.push({ op: 'remove', target: state.hookFile });
      if (!dryRun) fs.rmSync(state.hookFile, { force: true });
    }
    const data = readJsonSafe(state.hooksFile);
    if (data?.hooks?.PreToolUse && Array.isArray(data.hooks.PreToolUse)) {
      const filtered = data.hooks.PreToolUse.filter((e) => !isOutfoldEntry(e));
      if (filtered.length !== data.hooks.PreToolUse.length) {
        if (filtered.length === 0) {
          delete data.hooks.PreToolUse;
        } else {
          data.hooks.PreToolUse = filtered;
        }
        const remainingEvents = Object.keys(data.hooks).length;
        const remainingTop = Object.keys(data).filter((k) => k !== 'hooks').length;
        if (remainingEvents === 0 && remainingTop === 0) {
          actions.push({ op: 'remove', target: state.hooksFile });
          if (!dryRun) fs.rmSync(state.hooksFile, { force: true });
        } else {
          actions.push({ op: 'patch', target: state.hooksFile });
          if (!dryRun) writeJsonPretty(state.hooksFile, data);
        }
      }
    }
    return { actions };
  },

  doctor({ state, runtimeDir }) {
    const issues = [];
    if (!state.installed) return { ok: true, issues };
    const src = fs.existsSync(state.hookFile) ? fs.readFileSync(state.hookFile, 'utf8') : '';
    if (!src.includes(pathToFileURL(runtimeDir).href.slice(0, 24))) {
      issues.push('delegate points to stale runtime path (run `outfold init`)');
    }
    const data = readJsonSafe(state.hooksFile);
    const pre = Array.isArray(data?.hooks?.PreToolUse) ? data.hooks.PreToolUse : [];
    const foreign = pre.filter((e) => !isOutfoldEntry(e) && /Bash/i.test(String(e?.matcher || '')));
    for (const entry of foreign) {
      const cmds = (entry.hooks || []).map((h) => String(h?.command || '')).join(' ');
      if (/\brtk\b/i.test(cmds)) {
        issues.push('warn: standalone `rtk` Bash hook detected in Codex hooks.json — remove it or disable `integrations.rtk.rewrite` in outfold to avoid redundant rewrites');
      } else if (/\b(?:tokf|token-saver)\b/i.test(cmds)) {
        issues.push('warn: competing shell filter (`tokf`/`token-saver`) detected in Codex Bash PreToolUse — outfold skips already-wrapped commands, but running one filter is recommended');
      } else if (/context-mode/i.test(cmds)) {
        issues.push('warn: `context-mode` Bash redirect hook detected — disable shell redirect or use Context Mode as MCP-only alongside outfold');
      } else {
        issues.push('info: another Bash PreToolUse hook is present in hooks.json — outfold skips already-wrapped commands');
      }
    }
    return { ok: issues.every((i) => i.startsWith('warn:') || i.startsWith('info:')), issues };
  }
};
