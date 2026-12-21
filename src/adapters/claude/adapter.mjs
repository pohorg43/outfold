/**
 * Thin Claude Code adapter — registers a single PreToolUse (`Bash`) hook in
 * `~/.claude/settings.json` (non-destructive merge) pointing to a thin delegate script.
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { IS_WIN, resolveHome, resolveRuntimePaths } from '../../config/paths.mjs';
import { findExecutable, readJsonSafe, writeJsonPretty } from '../runtime.mjs';

const HOOK_MARKER = 'outfold-claude-hook';

function buildClaudeHookDelegate(runtimeDir, version) {
  const runnerUrl = pathToFileURL(path.join(runtimeDir, 'src', 'core', 'runner.mjs')).href;
  const cfgUrl = pathToFileURL(path.join(runtimeDir, 'src', 'config', 'loader.mjs')).href;

  return `#!/usr/bin/env node
// Thin outfold v${version} PreToolUse hook delegate for Claude Code (${HOOK_MARKER}).
// Uses dynamic imports inside try/catch so missing/stale runtime files always fail open.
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
    const cfg = loadConfig({ host: 'claude' });
    if (cfg.mode !== 'off') {
      const wrapped = buildWrappedCommand(cmd, { host: 'claude', config: cfg });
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

export const claudeAdapter = {
  id: 'claude',
  label: 'Claude Code',

  detect(env = process.env) {
    const home = resolveHome(env);
    const claudeDir = env.CLAUDE_CONFIG_DIR?.trim()
      ? path.resolve(env.CLAUDE_CONFIG_DIR)
      : path.join(home, '.claude');
    const settingsFile = path.join(claudeDir, 'settings.json');
    const { homeDir } = resolveRuntimePaths(env);
    const hookFile = path.join(homeDir, 'hooks', `${HOOK_MARKER}.mjs`);
    const bin = findExecutable(['claude'], [path.join(home, '.local', 'bin'), path.join(home, '.claude', 'local')], env);

    const settings = readJsonSafe(settingsFile);
    const preList = Array.isArray(settings?.hooks?.PreToolUse) ? settings.hooks.PreToolUse : [];
    const registered = preList.some(isOutfoldEntry);
    let version = '';
    if (fs.existsSync(hookFile)) {
      const m = fs.readFileSync(hookFile, 'utf8').match(/outfold v([0-9.]+)/);
      version = m ? m[1] : '';
    }

    const hasClaudeState =
      fs.existsSync(settingsFile) ||
      fs.existsSync(path.join(home, '.claude.json')) ||
      fs.existsSync(path.join(claudeDir, 'projects'));

    return {
      id: this.id,
      label: this.label,
      detected: Boolean(bin || hasClaudeState),
      installed: Boolean(registered && fs.existsSync(hookFile)),
      version,
      bin: bin || '',
      claudeDir,
      settingsFile,
      hookFile,
      location: settingsFile
    };
  },

  install({ runtimeDir, version, state, dryRun = false }) {
    const actions = [
      { op: 'write', target: state.hookFile },
      { op: 'patch', target: state.settingsFile }
    ];
    if (dryRun) return { actions };

    fs.mkdirSync(path.dirname(state.hookFile), { recursive: true });
    fs.writeFileSync(state.hookFile, buildClaudeHookDelegate(runtimeDir, version), { mode: 0o755 });

    const settings = readJsonSafe(state.settingsFile) || {};
    settings.hooks = settings.hooks && typeof settings.hooks === 'object' ? settings.hooks : {};
    const pre = Array.isArray(settings.hooks.PreToolUse) ? settings.hooks.PreToolUse.filter((e) => !isOutfoldEntry(e)) : [];
    pre.push({
      matcher: 'Bash',
      hooks: [{ type: 'command', command: `node "${IS_WIN ? state.hookFile.replace(/\\/g, '/') : state.hookFile}"` }]
    });
    settings.hooks.PreToolUse = pre;
    writeJsonPretty(state.settingsFile, settings);
    return { actions };
  },

  uninstall({ state, dryRun = false }) {
    const actions = [];
    if (fs.existsSync(state.hookFile)) {
      actions.push({ op: 'remove', target: state.hookFile });
      if (!dryRun) fs.rmSync(state.hookFile, { force: true });
    }
    const settings = readJsonSafe(state.settingsFile);
    if (settings?.hooks?.PreToolUse && Array.isArray(settings.hooks.PreToolUse)) {
      const filtered = settings.hooks.PreToolUse.filter((e) => !isOutfoldEntry(e));
      if (filtered.length !== settings.hooks.PreToolUse.length) {
        actions.push({ op: 'patch', target: state.settingsFile });
        if (!dryRun) {
          settings.hooks.PreToolUse = filtered;
          writeJsonPretty(state.settingsFile, settings);
        }
      }
    }
    return { actions };
  },

  doctor({ state }) {
    const issues = [];
    if (!state.installed) return { ok: true, issues };
    const settings = readJsonSafe(state.settingsFile);
    const pre = Array.isArray(settings?.hooks?.PreToolUse) ? settings.hooks.PreToolUse : [];
    const foreign = pre.filter((e) => !isOutfoldEntry(e) && /Bash/i.test(String(e?.matcher || '')));
    for (const entry of foreign) {
      const cmds = (entry.hooks || []).map((h) => String(h?.command || '')).join(' ');
      if (/\brtk\b/i.test(cmds)) {
        issues.push('warn: standalone `rtk` Bash hook detected in Claude settings — remove it or disable `integrations.rtk.rewrite` in outfold to avoid redundant rewrites');
      } else if (/\b(?:tokf|token-saver)\b/i.test(cmds)) {
        issues.push('warn: competing shell filter (`tokf`/`token-saver`) detected in Claude Bash PreToolUse — outfold skips already-wrapped commands, but running one filter is recommended');
      } else if (/context-mode/i.test(cmds)) {
        issues.push('warn: `context-mode` Bash redirect hook detected — disable shell redirect or use Context Mode as MCP-only alongside outfold');
      } else {
        issues.push('info: another Bash PreToolUse hook is present in settings.json — outfold skips already-wrapped commands');
      }
    }
    return { ok: true, issues };
  }
};
