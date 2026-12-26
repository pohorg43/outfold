/**
 * Thin Antigravity (`agy`) adapter — deploys only manifest + 35-line delegate hook
 * importing from the shared `~/.outfold/runtime`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveHome } from '../../config/paths.mjs';
import { delegateMatchesRuntime, findExecutable, readJsonSafe, tryExecQuiet, tryExecQuietAsync, writeJsonPretty } from '../runtime.mjs';

function buildAgyHookDelegate(runtimeDir) {
  const runnerUrl = pathToFileURL(path.join(runtimeDir, 'src', 'core', 'runner.mjs')).href;
  const engineUrl = pathToFileURL(path.join(runtimeDir, 'src', 'core', 'engine.mjs')).href;
  const cfgUrl = pathToFileURL(path.join(runtimeDir, 'src', 'config', 'loader.mjs')).href;
  const pathsUrl = pathToFileURL(path.join(runtimeDir, 'src', 'config', 'paths.mjs')).href;
  const policyUrl = pathToFileURL(path.join(runtimeDir, 'src', 'policy', 'tool-policy.mjs')).href;
  const storageUrl = pathToFileURL(path.join(runtimeDir, 'src', 'storage', 'index.mjs')).href;

  return `#!/usr/bin/env node
// Thin outfold delegate for Google Antigravity (agy). Logic lives in shared runtime.
// Uses dynamic imports inside try/catch so missing/stale runtime files always fail open.
import fs from 'node:fs';

function readStdin() {
  try { return JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch { return {}; }
}

const phase = process.argv[2] || '';
const input = readStdin();
let out = phase === 'pre-tool' ? { decision: 'allow' } : {};

try {
  const tc = input.toolCall || {};

  if (phase === 'pre-tool' && tc.name === 'run_command' && typeof tc.args?.CommandLine === 'string') {
    const { loadConfig } = await import(${JSON.stringify(cfgUrl)});
    const cfg = loadConfig({ host: 'agy' });
    if (cfg.mode !== 'off') {
      const { buildWrappedCommand } = await import(${JSON.stringify(runnerUrl)});
      const wrapped = buildWrappedCommand(String(tc.args.CommandLine), {
        host: 'agy',
        ...(process.platform === 'win32' ? { outerShell: 'powershell' } : {}),
        config: cfg
      });
      if (wrapped.rewritten) out = { decision: 'allow', overwrite: { ...tc.args, CommandLine: wrapped.rewritten } };
    }
  } else if (phase === 'post-tool' && !input.error && typeof input.result === 'string' && input.result.length >= 32) {
    const { loadConfig } = await import(${JSON.stringify(cfgUrl)});
    const cfg = loadConfig({ host: 'agy' });
    if (cfg.mode !== 'off') {
      const { evaluateToolPolicy } = await import(${JSON.stringify(policyUrl)});
      const inner = String(tc.args?.ToolName || tc.args?.toolName || tc.args?.tool_name || '');
      const decision = evaluateToolPolicy({ toolName: tc.name, innerToolName: inner, config: cfg });
      if (decision.allow && tc.name !== 'run_command') {
        const [{ HOME }, { createEngine }, { formatRecallLabel, recordDebugEvent, recordStatDetached, saveRawOutput }] = await Promise.all([
          import(${JSON.stringify(pathsUrl)}),
          import(${JSON.stringify(engineUrl)}),
          import(${JSON.stringify(storageUrl)})
        ]);
        const engine = createEngine(cfg, { homeDir: HOME, saveRaw: saveRawOutput, formatRecallLabel });
        const label = inner ? \`\${tc.name}:\${inner}\` : String(tc.name || 'mcp');
        const t0 = performance.now();
        const res = engine.process(input.result, { cmd: label, tool: String(tc.name || '') });
        const durationMs = performance.now() - t0;
        const wsOnly = res.changed && res.rules.length > 0 && res.rules.every((r) => r === 'trailing-ws' || r === 'col-padding');
        const applied = res.changed && !(wsOnly && res.savedChars < 16);
        recordDebugEvent({
          host: 'agy', phase: 'post-tool', tool: label, mode: cfg.mode, cmd: label,
          action: applied ? 'compressed' : 'unchanged',
          reason: applied ? res.reason : (wsOnly ? 'ws-below-threshold' : res.reason),
          detail: res.detail,
          rawChars: res.rawChars, outChars: applied ? res.outChars : res.rawChars,
          savedChars: applied ? res.savedChars : 0,
          rules: applied ? res.rules : [], durationMs, rawCache: res.rawCacheStatus, rawText: input.result
        }, cfg);
        if (applied) {
          recordStatDetached({
            host: 'agy', mode: cfg.mode, tool: label,
            rawChars: res.rawChars, outChars: res.outChars, savedChars: res.savedChars,
            rules: res.rules, cmd: label, rawText: input.result, cleanedText: res.text
          });
          out = { overwriteResult: res.text };
        }
      }
    }
  }
} catch {}

process.stdout.write(JSON.stringify(out) + '\\n');
`;
}

export const agyAdapter = {
  id: 'agy',
  label: 'Antigravity',

  detect(env = process.env) {
    const home = resolveHome(env);
    const bin = findExecutable(['agy'], [path.join(home, '.local', 'bin'), path.join(home, '.gemini', 'bin')], env);
    const geminiDir = path.join(home, '.gemini');
    const installDir = path.join(geminiDir, 'config', 'plugins', 'outfold');
    const pkg = readJsonSafe(path.join(installDir, 'package.json'));
    const installed = Boolean(fs.existsSync(path.join(installDir, 'scripts', 'hook.mjs')));
    return {
      id: this.id,
      label: this.label,
      detected: Boolean(bin || fs.existsSync(geminiDir)),
      installed,
      version: pkg?.version || '',
      bin: bin || '',
      installDir,
      location: installDir
    };
  },

  install({ runtimeDir, version, state, dryRun = false, deferActivation = false }) {
    const dst = state.installDir;
    const files = [
      path.join(dst, 'plugin.json'),
      path.join(dst, 'package.json'),
      path.join(dst, 'hooks.json'),
      path.join(dst, 'assets', 'logo.svg'),
      path.join(dst, 'scripts', 'hook.mjs')
    ];
    if (dryRun) return { actions: files.map((target) => ({ op: 'write', target })) };

    fs.mkdirSync(path.join(dst, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(dst, 'assets'), { recursive: true });
    const logoSrc = path.join(runtimeDir, 'assets', 'logo.svg');
    if (fs.existsSync(logoSrc)) fs.copyFileSync(logoSrc, path.join(dst, 'assets', 'logo.svg'));

    writeJsonPretty(path.join(dst, 'plugin.json'), {
      name: 'outfold',
      version,
      author: 'outfold',
      logo: 'assets/logo.svg'
    });
    writeJsonPretty(path.join(dst, 'package.json'), {
      name: 'outfold-agy',
      version,
      description: 'Thin Google Antigravity delegate for outfold.',
      type: 'module',
      engines: { node: '>=24.0.0' },
      license: 'MIT'
    });
    writeJsonPretty(path.join(dst, 'hooks.json'), {
      outfold: {
        PreToolUse: [
          {
            matcher: 'run_command',
            hooks: [{ type: 'command', command: 'node scripts/hook.mjs pre-tool', timeout: 5 }]
          }
        ],
        PostToolUse: [
          {
            matcher: 'call_mcp_tool|mcp_.*',
            hooks: [{ type: 'command', command: 'node scripts/hook.mjs post-tool', timeout: 5 }]
          }
        ]
      }
    });
    fs.writeFileSync(path.join(dst, 'scripts', 'hook.mjs'), buildAgyHookDelegate(runtimeDir), { mode: 0o755 });

    if (state.bin && !deferActivation) {
      tryExecQuiet(state.bin, ['plugin', 'validate', dst]);
      tryExecQuiet(state.bin, ['plugin', 'enable', 'outfold']);
    }
    return { actions: files.map((target) => ({ op: 'write', target })) };
  },

  async activateAsync(state) {
    if (!state?.bin) return;
    await tryExecQuietAsync(state.bin, ['plugin', 'validate', state.installDir]);
    await tryExecQuietAsync(state.bin, ['plugin', 'enable', 'outfold']);
  },

  uninstall({ state, dryRun = false, deferDeactivation = false }) {
    const actions = [];
    if (fs.existsSync(state.installDir)) {
      actions.push({ op: 'remove', target: state.installDir });
      if (!dryRun) {
        if (state.bin && !deferDeactivation) tryExecQuiet(state.bin, ['plugin', 'disable', 'outfold']);
        fs.rmSync(state.installDir, { recursive: true, force: true });
      }
    }
    return { actions };
  },

  async deactivateAsync(state) {
    if (!state?.bin) return;
    await tryExecQuietAsync(state.bin, ['plugin', 'disable', 'outfold']);
  },

  doctor({ state, runtimeDir }) {
    const issues = [];
    if (!state.installed) return { ok: true, issues };
    const hookFile = path.join(state.installDir, 'scripts', 'hook.mjs');
    const src = fs.existsSync(hookFile) ? fs.readFileSync(hookFile, 'utf8') : '';
    if (!delegateMatchesRuntime(src, runtimeDir, 'src', 'core', 'runner.mjs')) {
      issues.push('delegate points to stale runtime path (run `outfold init`)');
    }
    // Check sibling Antigravity plugins for known PreToolUse run_command conflicts
    const pluginsDir = path.dirname(state.installDir);
    if (fs.existsSync(pluginsDir)) {
      for (const ent of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
        if (!ent.isDirectory() || ent.name === 'outfold') continue;
        const lower = ent.name.toLowerCase();
        if (lower === 'agy-optimizer') {
          issues.push('conflict: legacy `agy-optimizer` plugin is also present in ~/.gemini/config/plugins/');
          continue;
        }
        if (lower.includes('context-saver') || lower.includes('context-mode') || lower === 'rtk' || lower === 'tokf' || lower === 'token-saver') {
          const hooksPath = path.join(pluginsDir, ent.name, 'hooks.json');
          const hooksRaw = fs.existsSync(hooksPath) ? fs.readFileSync(hooksPath, 'utf8') : '';
          if (/\bPreToolUse\b/.test(hooksRaw) && /\brun_command\b/.test(hooksRaw)) {
            const advice =
              lower === 'rtk'
                ? 'outfold already integrates rtk; remove standalone rtk hook or disable integrations.rtk'
                : lower.includes('context-mode')
                  ? 'disable its PreToolUse run_command hook and keep Context Mode as MCP-only'
                  : 'both plugins rewrite PreToolUse run_command; keep only one active';
            issues.push(`conflict: sibling plugin \`${ent.name}\` also hooks PreToolUse run_command (${advice})`);
          }
        }
      }
    }
    return { ok: issues.length === 0, issues };
  },

  async fixWarningsAsync({ state }) {
    const pluginsDir = path.dirname(state.installDir);
    const rtkHooks = path.join(pluginsDir, 'rtk', 'hooks.json');
    if (!state.bin || !fs.existsSync(rtkHooks)) return { fixed: 0, actions: [] };
    const raw = fs.readFileSync(rtkHooks, 'utf8');
    if (!(/\bPreToolUse\b/.test(raw) && /\brun_command\b/.test(raw))) return { fixed: 0, actions: [] };
    const ok = await tryExecQuietAsync(state.bin, ['plugin', 'disable', 'rtk']);
    return ok ? { fixed: 1, actions: ['disabled standalone `rtk` plugin in Antigravity'] } : { fixed: 0, actions: [] };
  }
};
