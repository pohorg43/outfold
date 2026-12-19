/**
 * Thin OpenCode 1.x & 2.x (incl. Code Mode) adapter — deploys a single ~60-line
 * dual-shape TypeScript delegate importing from shared `~/.outfold/runtime`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { IS_WIN, resolveHome } from '../../config/paths.mjs';
import { findExecutable } from '../runtime.mjs';

function buildOpenCodeDelegate(runtimeDir, version) {
  const engineUrl = pathToFileURL(path.join(runtimeDir, 'src', 'core', 'engine.mjs')).href;
  const cfgUrl = pathToFileURL(path.join(runtimeDir, 'src', 'config', 'loader.mjs')).href;
  const pathsUrl = pathToFileURL(path.join(runtimeDir, 'src', 'config', 'paths.mjs')).href;
  const policyUrl = pathToFileURL(path.join(runtimeDir, 'src', 'policy', 'tool-policy.mjs')).href;
  const storageUrl = pathToFileURL(path.join(runtimeDir, 'src', 'storage', 'index.mjs')).href;

  return `// Thin outfold v${version} dual-shape delegate for OpenCode 2.x & 1.x (incl. Code Mode).
import { loadConfig } from ${JSON.stringify(cfgUrl)}
import { HOME } from ${JSON.stringify(pathsUrl)}
import { createEngine } from ${JSON.stringify(engineUrl)}
import { evaluateToolPolicy } from ${JSON.stringify(policyUrl)}
import { formatRecallLabel, recordStat, saveRawOutput } from ${JSON.stringify(storageUrl)}

function cmdPreview(args: unknown): string {
  if (!args || typeof args !== "object") return ""
  const r = args as Record<string, unknown>
  const v = r.command ?? r.cmd ?? r.url ?? r.pattern ?? r.query ?? r.path ?? ""
  return String(v).replace(/\\s+/g, " ").trim().slice(0, 140)
}

function runFilter(tool: unknown, args: unknown, rawText: string, preserveJson = false) {
  const cfg = loadConfig({ host: "opencode" })
  if (cfg.mode === "off") return null
  if (!evaluateToolPolicy({ toolName: String(tool || ""), config: cfg }).allow) return null
  const cmd = cmdPreview(args)
  const engine = createEngine(cfg, { homeDir: HOME, saveRaw: saveRawOutput, formatRecallLabel })
  const res = engine.process(rawText, { cmd, preserveJson })
  recordStat({
    host: "opencode", mode: cfg.mode, tool: String(tool || "unknown"),
    rawChars: res.rawChars, outChars: res.outChars, savedChars: res.savedChars,
    rules: res.rules, cmd, rawText, cleanedText: res.text,
  })
  return res.changed ? res.text : null
}

const plugin = {
  id: "outfold",
  version: ${JSON.stringify(version)},
  async setup(ctx: any) {
    if (!ctx?.tool?.hook) return
    await ctx.tool.hook("execute.after", async (event: any) => {
      try {
        if (!event || (event.status && event.status !== "completed")) return
        const result = event.result
        if (!result || typeof result !== "object") return
        const rawOut = result.output
        const isObjOut = Boolean(rawOut && typeof rawOut === "object" && typeof rawOut.output === "string")
        const outStr = isObjOut ? rawOut.output : (typeof rawOut === "string" ? rawOut : undefined)
        const rawContent = result.content
        let contentStr: string | undefined
        let primaryIdx = -1
        if (typeof rawContent === "string") contentStr = rawContent
        else if (Array.isArray(rawContent)) {
          let best = -1
          for (let i = 0; i < rawContent.length; i++) {
            const it = rawContent[i]
            if (it?.type === "text" && typeof it.text === "string" && it.text.length > best) {
              best = it.text.length; primaryIdx = i; contentStr = it.text
            }
          }
        }
        const isCodemode = event.codemode === true
        const primaryRaw = isCodemode ? (outStr ?? contentStr) : (contentStr ?? outStr)
        if (!primaryRaw || primaryRaw.length < 32) return
        const nextText = runFilter(event.tool, event.input, primaryRaw, isCodemode)
        if (!nextText) return
        const nextResult: Record<string, unknown> = { ...result }
        if (isObjOut && outStr === primaryRaw) nextResult.output = { ...rawOut, output: nextText }
        else if (typeof rawOut === "string" && outStr === primaryRaw) nextResult.output = nextText
        if (typeof rawContent === "string" && contentStr === primaryRaw) nextResult.content = nextText
        else if (Array.isArray(rawContent) && primaryIdx !== -1 && contentStr === primaryRaw) {
          const arr = [...rawContent]
          arr[primaryIdx] = { ...arr[primaryIdx], text: nextText }
          nextResult.content = arr
        }
        event.result = nextResult
      } catch {}
    })
  },
  async server() {
    return {
      "tool.execute.after": async (input: any, output: any) => {
        try {
          if (!output || typeof output.output !== "string" || output.output.length < 32) return
          const next = runFilter(input?.tool, input?.args, output.output, false)
          if (next) output.output = next
        } catch {}
      },
    }
  },
}

export default plugin
`;
}

export const opencodeAdapter = {
  id: 'opencode',
  label: 'OpenCode',

  detect(env = process.env) {
    const home = resolveHome(env);
    const configRoot = env.OPENCODE_CONFIG_DIR
      ? path.resolve(env.OPENCODE_CONFIG_DIR)
      : path.join(IS_WIN && env.APPDATA && !fs.existsSync(path.join(home, '.config', 'opencode')) ? env.APPDATA : path.join(home, '.config'), 'opencode');
    const pluginsDir = path.join(configRoot, 'plugins');
    const entryFile = path.join(pluginsDir, 'outfold.ts');
    const bin = findExecutable(['opencode'], [path.join(home, '.local', 'bin'), path.join(home, '.opencode', 'bin')], env);
    let version = '';
    if (fs.existsSync(entryFile)) {
      const m = fs.readFileSync(entryFile, 'utf8').match(/outfold v([0-9.]+)/);
      version = m ? m[1] : '';
    }
    return {
      id: this.id,
      label: this.label,
      detected: Boolean(bin || fs.existsSync(configRoot)),
      installed: fs.existsSync(entryFile),
      version,
      bin: bin || '',
      pluginsDir,
      entryFile,
      location: entryFile
    };
  },

  install({ runtimeDir, version, state, dryRun = false }) {
    const actions = [{ op: 'write', target: state.entryFile }];
    if (dryRun) return { actions };
    fs.mkdirSync(state.pluginsDir, { recursive: true });
    fs.writeFileSync(state.entryFile, buildOpenCodeDelegate(runtimeDir, version), 'utf8');
    return { actions };
  },

  uninstall({ state, dryRun = false }) {
    const actions = [];
    if (fs.existsSync(state.entryFile)) {
      actions.push({ op: 'remove', target: state.entryFile });
      if (!dryRun) fs.rmSync(state.entryFile, { force: true });
    }
    return { actions };
  },

  doctor({ state }) {
    const issues = [];
    if (!state.installed) return { ok: true, issues };
    for (const legacy of ['agy-optimizer.ts', 'agy-optimizer.mjs']) {
      if (fs.existsSync(path.join(state.pluginsDir, legacy))) {
        issues.push(`conflict: legacy \`${legacy}\` is also present in OpenCode plugins dir`);
      }
    }
    return { ok: issues.length === 0, issues };
  }
};
