/**
 * Thin Pi coding agent adapter (`@mariozechner/pi-coding-agent`) — deploys a thin
 * `tool_result` extension delegate importing from shared `~/.outfold/runtime`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveHome } from '../../config/paths.mjs';
import { delegateMatchesRuntime, findExecutable } from '../runtime.mjs';

function buildPiDelegate(runtimeDir, version) {
  const postUrl = pathToFileURL(path.join(runtimeDir, 'src', 'adapters', 'post-filter.mjs')).href;

  return `// Thin outfold v${version} extension delegate for Pi coding agent.

export default function (pi: any) {
  if (!pi || typeof pi.on !== "function") return
  pi.on("tool_result", async (event: any) => {
    try {
      if (!event || event.isError) return undefined
      const content = event.content
      if (!Array.isArray(content)) return
      const { selectText, filterText } = await import(${JSON.stringify(postUrl)})
      const primary = selectText(content)
      if (!primary || primary.index === -1) return
      const cmd = String(event.input?.command ?? event.input?.pattern ?? event.input?.path ?? "").slice(0, 320)
      const text = filterText("pi", event.toolName, event.input, primary.text, cmd)
      if (!text) return
      const nextContent = [...content]
      nextContent[primary.index] = { ...nextContent[primary.index], text }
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

  doctor({ state, runtimeDir }) {
    const issues = [];
    if (!state.installed) return { ok: true, issues };
    const src = fs.existsSync(state.entryFile) ? fs.readFileSync(state.entryFile, 'utf8') : '';
    if (!delegateMatchesRuntime(src, runtimeDir, 'src', 'adapters', 'post-filter.mjs')) {
      issues.push('delegate points to stale runtime path (run `outfold init`)');
    }
    const extDir = path.dirname(state.installDir);
    const legacy = path.join(extDir, 'agy-optimizer');
    if (fs.existsSync(legacy)) {
      issues.push('conflict: legacy `agy-optimizer` extension is also present in Pi extensions dir');
    }
    if (fs.existsSync(extDir)) {
      const hasStandaloneRtk = fs.readdirSync(extDir).some((n) => /^rtk(?:[-_.]|$)/i.test(n));
      if (hasStandaloneRtk) {
        issues.push('info: standalone `rtk` extension detected in Pi — outfold runs post-tool only, so pre-rewrite works in cascade');
      }
    }
    return { ok: issues.every((i) => i.startsWith('warn:') || i.startsWith('info:')), issues };
  }
};
