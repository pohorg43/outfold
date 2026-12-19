/**
 * Thin Pi coding agent adapter (`@mariozechner/pi-coding-agent`) — deploys a ~45-line
 * `tool_result` extension delegate importing from shared `~/.outfold/runtime`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveHome } from '../../config/paths.mjs';
import { findExecutable } from '../runtime.mjs';

function buildPiDelegate(runtimeDir, version) {
  const engineUrl = pathToFileURL(path.join(runtimeDir, 'src', 'core', 'engine.mjs')).href;
  const cfgUrl = pathToFileURL(path.join(runtimeDir, 'src', 'config', 'loader.mjs')).href;
  const pathsUrl = pathToFileURL(path.join(runtimeDir, 'src', 'config', 'paths.mjs')).href;
  const policyUrl = pathToFileURL(path.join(runtimeDir, 'src', 'policy', 'tool-policy.mjs')).href;
  const storageUrl = pathToFileURL(path.join(runtimeDir, 'src', 'storage', 'index.mjs')).href;

  return `// Thin outfold v${version} extension delegate for Pi coding agent.
import { loadConfig } from ${JSON.stringify(cfgUrl)}
import { HOME } from ${JSON.stringify(pathsUrl)}
import { createEngine } from ${JSON.stringify(engineUrl)}
import { evaluateToolPolicy } from ${JSON.stringify(policyUrl)}
import { formatRecallLabel, recordStat, saveRawOutput } from ${JSON.stringify(storageUrl)}

export default function (pi: any) {
  if (!pi || typeof pi.on !== "function") return
  pi.on("tool_result", async (event: any) => {
    try {
      if (!event || event.isError) return undefined
      const cfg = loadConfig({ host: "pi" })
      if (cfg.mode === "off") return undefined
      if (!evaluateToolPolicy({ toolName: String(event.toolName || ""), config: cfg }).allow) return undefined
      const content = event.content
      if (!Array.isArray(content) || !content.length) return undefined

      let idx = -1, raw = ""
      for (let i = 0; i < content.length; i++) {
        const b = content[i]
        if (b?.type === "text" && typeof b.text === "string" && b.text.length > raw.length) {
          idx = i; raw = b.text
        }
      }
      if (idx === -1 || raw.length < 32) return undefined

      const cmd = String(event.input?.command ?? event.input?.pattern ?? event.input?.path ?? "").slice(0, 140)
      const engine = createEngine(cfg, { homeDir: HOME, saveRaw: saveRawOutput, formatRecallLabel })
      const res = engine.process(raw, { cmd })
      recordStat({
        host: "pi", mode: cfg.mode, tool: String(event.toolName || "unknown"),
        rawChars: res.rawChars, outChars: res.outChars, savedChars: res.savedChars,
        rules: res.rules, cmd, rawText: raw, cleanedText: res.text,
      })
      if (!res.changed) return undefined

      const nextContent = [...content]
      nextContent[idx] = { ...nextContent[idx], text: res.text }
      const patch: Record<string, unknown> = { content: nextContent }
      if (event.structuredContent !== undefined) patch.structuredContent = event.structuredContent
      return patch
    } catch {
      return undefined
    }
  })
}
`;
}

export const piAdapter = {
  id: 'pi',
  label: 'Pi',

  detect(env = process.env) {
    const home = resolveHome(env);
    const agentDir = env.PI_CODING_AGENT_DIR?.trim()
      ? path.resolve(env.PI_CODING_AGENT_DIR)
      : path.join(home, '.pi', 'agent');
    const extDir = path.join(agentDir, 'extensions', 'outfold');
    const entryFile = path.join(extDir, 'index.ts');
    const bin = findExecutable(['pi'], [path.join(home, '.local', 'bin'), path.join(home, '.npm-global', 'bin')], env);
    let version = '';
    if (fs.existsSync(entryFile)) {
      const m = fs.readFileSync(entryFile, 'utf8').match(/outfold v([0-9.]+)/);
      version = m ? m[1] : '';
    }
    return {
      id: this.id,
      label: this.label,
      detected: Boolean(bin || fs.existsSync(agentDir) || fs.existsSync(path.join(home, '.pi'))),
      installed: fs.existsSync(entryFile),
      version,
      bin: bin || '',
      agentDir,
      installDir: extDir,
      entryFile,
      location: entryFile
    };
  },

  install({ runtimeDir, version, state, dryRun = false }) {
    const actions = [{ op: 'write', target: state.entryFile }];
    if (dryRun) return { actions };
    fs.mkdirSync(state.installDir, { recursive: true });
    fs.writeFileSync(state.entryFile, buildPiDelegate(runtimeDir, version), 'utf8');
    return { actions };
  },

  uninstall({ state, dryRun = false }) {
    const actions = [];
    if (fs.existsSync(state.installDir)) {
      actions.push({ op: 'remove', target: state.installDir });
      if (!dryRun) fs.rmSync(state.installDir, { recursive: true, force: true });
    }
    return { actions };
  },

  doctor({ state }) {
    const issues = [];
    if (!state.installed) return { ok: true, issues };
    const legacy = path.join(path.dirname(state.installDir), 'agy-optimizer');
    if (fs.existsSync(legacy)) {
      issues.push('conflict: legacy `agy-optimizer` extension is also present in Pi extensions dir');
    }
    return { ok: issues.length === 0, issues };
  }
};
