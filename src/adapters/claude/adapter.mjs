/**
 * Thin Claude Code adapter — registers a single PreToolUse (`Bash`) hook in
 * `~/.claude/settings.json` (non-destructive merge) pointing to a thin delegate script.
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveHome, resolveRuntimePaths } from '../../config/paths.mjs';
import { delegateMatchesRuntime, findExecutable, readJsonSafe, readJsonStrict, removeStandaloneRtkHooks, writeJsonPretty } from '../runtime.mjs';
import { planHookRegistration } from '../hook-registration.mjs';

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
  const tool = input?.tool_name;
  if ((tool === undefined || tool === 'Bash') && typeof cmd === 'string' && cmd.trim()) {
    const [{ loadConfig }, { buildWrappedCommand }] = await Promise.all([
      import(${JSON.stringify(cfgUrl)}),
      import(${JSON.stringify(runnerUrl)})
    ]);
    const cfg = loadConfig({ host: 'claude' });
    if (cfg.mode !== 'off') {
      const wrapped = buildWrappedCommand(cmd, { host: 'claude', outerShell: 'bash', config: cfg });
      if (wrapped.rewritten) {
        process.stdout.write(JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'allow',
            updatedInput: { ...input.tool_input, command: wrapped.rewritten }
          }
        }) + '\\n');
      }
    }
  }
} catch {}
`;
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
    const { registered } = planHookRegistration(settings?.hooks?.PreToolUse, hookFile);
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

    const parsed = readJsonStrict(state.settingsFile);
    if (parsed.exists && parsed.error) {
      throw new Error(`Refusing to overwrite invalid JSON in ${state.settingsFile}: ${parsed.error.message}`);
    }

    fs.mkdirSync(path.dirname(state.hookFile), { recursive: true });
    fs.writeFileSync(state.hookFile, buildClaudeHookDelegate(runtimeDir, version), { mode: 0o755 });

    const settings = parsed.data || {};
    settings.hooks = settings.hooks && typeof settings.hooks === 'object' ? settings.hooks : {};
    settings.hooks.PreToolUse = planHookRegistration(settings.hooks.PreToolUse, state.hookFile, { install: true }).groups;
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
    const { registered, groups } = planHookRegistration(settings?.hooks?.PreToolUse, state.hookFile);
    if (registered) {
      actions.push({ op: 'patch', target: state.settingsFile });
      if (!dryRun) {
        settings.hooks.PreToolUse = groups;
        writeJsonPretty(state.settingsFile, settings);
      }
    }
    return { actions };
  },

  doctor({ state, runtimeDir }) {
    const issues = [];
    if (!state.installed) return { ok: true, issues };
    const src = fs.existsSync(state.hookFile) ? fs.readFileSync(state.hookFile, 'utf8') : '';
    if (!delegateMatchesRuntime(src, runtimeDir, 'src', 'core', 'runner.mjs')) {
      issues.push('delegate points to stale runtime path (run `outfold init`)');
    }
    const parsed = readJsonStrict(state.settingsFile);
    if (parsed.exists && parsed.error) {
      issues.push(`invalid JSON in ${state.settingsFile}: ${parsed.error.message}`);
      return { ok: false, issues };
    }
    const settings = parsed.data;
    const { groups: pre } = planHookRegistration(settings?.hooks?.PreToolUse, state.hookFile);
    const foreign = pre.filter((e) => {
      if (!Array.isArray(e?.hooks) || !e.hooks.length) return false;
      const m = String(e?.matcher ?? '').trim();
      return !m || m === '*' || /Bash/i.test(m);
    });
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
    return { ok: issues.every((i) => i.startsWith('warn:') || i.startsWith('info:')), issues };
  },

  fixWarnings({ state }) {
    const parsed = readJsonStrict(state.settingsFile);
    if (!parsed.exists || parsed.error || !parsed.data?.hooks?.PreToolUse) return { fixed: 0, actions: [] };
    const { groups, removed } = removeStandaloneRtkHooks(parsed.data.hooks.PreToolUse);
    if (!removed) return { fixed: 0, actions: [] };
    parsed.data.hooks.PreToolUse = groups;
    writeJsonPretty(state.settingsFile, parsed.data);
    return { fixed: removed, actions: [`removed ${removed} standalone rtk hook(s) from ${state.settingsFile}`] };
  }
};
