/**
 * Thin OpenCode 1.x & 2.x (incl. Code Mode) adapter — deploys a single ~60-line
 * dual-shape TypeScript delegate importing from shared `~/.outfold/runtime`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { IS_WIN, resolveHome } from '../../config/paths.mjs';
import { delegateMatchesRuntime, findExecutable, readJsoncSafe } from '../runtime.mjs';

function buildOpenCodeDelegate(runtimeDir, version) {
  const postUrl = pathToFileURL(path.join(runtimeDir, 'src', 'adapters', 'post-filter.mjs')).href;

  return `// Thin outfold v${version} dual-shape delegate for OpenCode 2.x & 1.x (incl. Code Mode).

function cmdPreview(args: unknown): string {
  if (!args || typeof args !== "object") return ""
  const r = args as Record<string, unknown>
  const v = r.command ?? r.cmd ?? r.url ?? r.pattern ?? r.query ?? r.path ?? ""
  return String(v).replace(/\\r\\n/g, "\\n").replace(/[ \\t]+/g, " ").trim().slice(0, 320)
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
        if (!result || result.isError || typeof result !== "object") return
        const rawOut = result.output
        const isObjOut = Boolean(rawOut && typeof rawOut === "object" && typeof rawOut.output === "string")
        const outStr = isObjOut ? rawOut.output : (typeof rawOut === "string" ? rawOut : undefined)
        const rawContent = result.content
        const { selectText, filterText } = await import(${JSON.stringify(postUrl)})
        const primary = selectText(rawContent)
        if (!primary) return
        const { index: primaryIdx, text: contentStr } = primary
        const isCodemode = event.codemode === true
        const primaryRaw = isCodemode ? (outStr ?? contentStr) : (contentStr ?? outStr)
        const nextText = filterText("opencode", event.tool, event.input, primaryRaw, cmdPreview(event.input), isCodemode)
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
          if (!output || output.isError || typeof output.output !== "string" || output.output.length < 32) return
          const { selectText, filterText } = await import(${JSON.stringify(postUrl)})
          if (!selectText(output.content)) return
          const next = filterText("opencode", input?.tool, input?.args, output.output, cmdPreview(input?.args))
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

  doctor({ state, runtimeDir }) {
    const issues = [];
    if (!state.installed) return { ok: true, issues };
    const src = fs.existsSync(state.entryFile) ? fs.readFileSync(state.entryFile, 'utf8') : '';
    if (!delegateMatchesRuntime(src, runtimeDir, 'src', 'adapters', 'post-filter.mjs')) {
      issues.push('delegate points to stale runtime path (run `outfold init`)');
    }
    for (const legacy of ['agy-optimizer.ts', 'agy-optimizer.mjs']) {
      if (fs.existsSync(path.join(state.pluginsDir, legacy))) {
        issues.push(`conflict: legacy \`${legacy}\` is also present in OpenCode plugins dir`);
      }
    }
    const configRoot = path.dirname(state.pluginsDir);
    const pluginDirs = [state.pluginsDir, path.join(configRoot, 'plugin')];
    let rtkPostDetected = false;
    for (const dir of pluginDirs) {
      if (!fs.existsSync(dir)) continue;
      for (const name of fs.readdirSync(dir)) {
        if (!/^rtk(?:[-_].+)?\.(?:ts|mts|js|mjs)$/i.test(name)) continue;
        try {
          const content = fs.readFileSync(path.join(dir, name), 'utf8');
          if (/\b(?:execute\.after|tool\.execute\.after|opencode-after)\b/.test(content)) {
            rtkPostDetected = true;
          }
        } catch {}
      }
    }
    if (!rtkPostDetected) {
      for (const cfgName of ['opencode.jsonc', 'opencode.json']) {
        const cfgObj = readJsoncSafe(path.join(configRoot, cfgName));
        const plugins = Array.isArray(cfgObj?.plugin) ? cfgObj.plugin : Array.isArray(cfgObj?.plugins) ? cfgObj.plugins : [];
        if (plugins.some((p) => /(?:^|[/\\@])rtk[-_]after\b/i.test(String(p || '')))) {
          rtkPostDetected = true;
          break;
        }
      }
    }
    if (rtkPostDetected) {
      issues.push('warn: standalone `rtk` post-tool hook detected in OpenCode — remove it to avoid double filtering with outfold');
    }
    return { ok: issues.every((i) => i.startsWith('warn:') || i.startsWith('info:')), issues };
  }
};
