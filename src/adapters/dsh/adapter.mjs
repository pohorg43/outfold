/**
 * Thin DeepSeek Harness (`@deepseek-ai/dsh`) Cordis plugin adapter.
 * Registers a fail-open `tools/post-execute` waterfall middleware plugin in
 * `$DSH_HOME/cordis.patch.yml` (default `~/.dsh/cordis.patch.yml`), which DSH
 * applies over every profile (`web`, `tui`, custom).
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { IS_WIN, resolveHome, resolveRuntimePaths } from '../../config/paths.mjs';
import { findExecutable } from '../runtime.mjs';

const PATCH_START = '# outfold:start';
const PATCH_END = '# outfold:end';
const PLUGIN_FILENAME = 'outfold-dsh.mjs';

function expandHome(p, home) {
  const s = String(p || '').trim();
  if (s === '~') return home;
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(home, s.slice(2));
  return s;
}

function buildDshDelegate(runtimeDir, version) {
  const engineUrl = pathToFileURL(path.join(runtimeDir, 'src', 'core', 'engine.mjs')).href;
  const cfgUrl = pathToFileURL(path.join(runtimeDir, 'src', 'config', 'loader.mjs')).href;
  const pathsUrl = pathToFileURL(path.join(runtimeDir, 'src', 'config', 'paths.mjs')).href;
  const policyUrl = pathToFileURL(path.join(runtimeDir, 'src', 'policy', 'tool-policy.mjs')).href;
  const storageUrl = pathToFileURL(path.join(runtimeDir, 'src', 'storage', 'index.mjs')).href;

  return `// Thin outfold v${version} Cordis plugin delegate for DeepSeek Harness (dsh).
// Lazy-loads shared runtime inside try/catch so missing/stale files always fail open.
export const name = 'outfold';
export const inject = ['tools'];

let runtimePromise = null;
function loadRuntime() {
  if (!runtimePromise) {
    runtimePromise = Promise.all([
      import(${JSON.stringify(cfgUrl)}),
      import(${JSON.stringify(pathsUrl)}),
      import(${JSON.stringify(engineUrl)}),
      import(${JSON.stringify(policyUrl)}),
      import(${JSON.stringify(storageUrl)})
    ])
      .then(([cfgMod, pathsMod, engineMod, policyMod, storageMod]) => ({
        loadConfig: cfgMod.loadConfig,
        HOME: pathsMod.HOME,
        createEngine: engineMod.createEngine,
        evaluateToolPolicy: policyMod.evaluateToolPolicy,
        formatRecallLabel: storageMod.formatRecallLabel,
        recordStat: storageMod.recordStat,
        saveRawOutput: storageMod.saveRawOutput
      }))
      .catch(() => {
        runtimePromise = null;
        return null;
      });
  }
  return runtimePromise;
}

export function apply(ctx) {
  if (!ctx || typeof ctx.on !== 'function') return;
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next();
    try {
      if (!decision || decision.kind !== 'accept' || Object.hasOwn(decision, 'value')) return decision;
      if (result?.isError || exec?.parent !== undefined) return decision;

      const rt = await loadRuntime();
      if (!rt) return decision;
      const cfg = rt.loadConfig({ host: 'dsh' });
      if (cfg.mode === 'off') return decision;

      const toolName = String(exec?.name || '');
      if (!rt.evaluateToolPolicy({ toolName, config: cfg }).allow) return decision;

      const content = decision.content ?? result?.content;
      if (!Array.isArray(content) || !content.length) return decision;

      let idx = -1;
      let raw = '';
      for (let i = 0; i < content.length; i++) {
        const b = content[i];
        if (b?.type === 'text' && typeof b.text === 'string' && b.text.length > raw.length) {
          idx = i;
          raw = b.text;
        }
      }
      if (idx === -1 || raw.length < 32) return decision;

      const args = exec?.arguments && typeof exec.arguments === 'object' ? exec.arguments : {};
      const cmd = String(args.command ?? args.cmd ?? args.pattern ?? args.path ?? '').slice(0, 140);
      const engine = rt.createEngine(cfg, {
        homeDir: rt.HOME,
        saveRaw: rt.saveRawOutput,
        formatRecallLabel: rt.formatRecallLabel
      });
      const res = engine.process(raw, { cmd });
      rt.recordStat({
        host: 'dsh',
        mode: cfg.mode,
        tool: toolName || 'unknown',
        rawChars: res.rawChars,
        outChars: res.outChars,
        savedChars: res.savedChars,
        rules: res.rules,
        cmd,
        rawText: raw,
        cleanedText: res.text
      });
      if (!res.changed) return decision;

      const nextContent = [...content];
      nextContent[idx] = { ...nextContent[idx], text: res.text };
      return decision.additionalContexts
        ? { kind: 'accept', content: nextContent, additionalContexts: decision.additionalContexts }
        : { kind: 'accept', content: nextContent };
    } catch {
      return decision;
    }
  });
}
`;
}

function buildPatchBlock(pluginFile) {
  const normPath = (IS_WIN ? pluginFile.replace(/\\/g, '/') : pluginFile).replace(/'/g, "''");
  return [
    PATCH_START,
    '- insert:',
    '    - id: outfold',
    `      name: '${normPath}'`,
    PATCH_END
  ].join('\n');
}

function stripPatchBlock(raw) {
  const norm = String(raw || '').replace(/\r\n/g, '\n');
  const startIdx = norm.indexOf(PATCH_START);
  const endIdx = norm.indexOf(PATCH_END);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) return norm;
  const before = norm.slice(0, startIdx).replace(/\n+$/, '');
  const after = norm.slice(endIdx + PATCH_END.length).replace(/^\n+/, '');
  if (before && after) return `${before}\n\n${after}`;
  return before || after;
}

export function upsertDshPatch(existingRaw, pluginFile) {
  const block = buildPatchBlock(pluginFile);
  const stripped = stripPatchBlock(existingRaw).trimEnd();
  const bodyLines = stripped
    .split('\n')
    .filter((l) => {
      const t = l.trim();
      return t.length > 0 && !t.startsWith('#');
    });
  if (bodyLines.length === 0 || (bodyLines.length === 1 && bodyLines[0].trim() === '[]')) {
    const comments = stripped
      .split('\n')
      .filter((l) => l.trim().startsWith('#'))
      .join('\n');
    return comments ? `${comments}\n${block}\n` : `${block}\n`;
  }
  return `${stripped}\n\n${block}\n`;
}

export function removeDshPatch(existingRaw) {
  const stripped = stripPatchBlock(existingRaw).trimEnd();
  const hasEntries = stripped
    .split('\n')
    .some((l) => {
      const t = l.trim();
      return t.length > 0 && !t.startsWith('#');
    });
  if (!hasEntries) return { empty: true, text: '' };
  return { empty: false, text: `${stripped}\n` };
}

function patchHasOutfold(patchFile) {
  if (!fs.existsSync(patchFile)) return false;
  try {
    const raw = fs.readFileSync(patchFile, 'utf8');
    return raw.includes(PATCH_START) && /\bid:\s*outfold\b/.test(raw);
  } catch {
    return false;
  }
}

export const dshAdapter = {
  id: 'dsh',
  label: 'DeepSeek Harness',

  detect(env = process.env) {
    const home = resolveHome(env);
    const dshHome = env.DSH_HOME?.trim()
      ? path.resolve(expandHome(env.DSH_HOME, home))
      : path.join(home, '.dsh');
    const patchFile = path.join(dshHome, 'cordis.patch.yml');
    const pluginFile = path.join(resolveRuntimePaths(env).homeDir, 'hooks', PLUGIN_FILENAME);
    const bin = findExecutable(['dsh'], [path.join(home, '.local', 'bin'), path.join(home, '.npm-global', 'bin')], env);
    let version = '';
    if (fs.existsSync(pluginFile)) {
      const m = fs.readFileSync(pluginFile, 'utf8').match(/outfold v([0-9.]+)/);
      version = m ? m[1] : '';
    }
    return {
      id: this.id,
      label: this.label,
      detected: Boolean(bin || fs.existsSync(dshHome)),
      installed: Boolean(fs.existsSync(pluginFile) && patchHasOutfold(patchFile)),
      version,
      bin: bin || '',
      dshHome,
      patchFile,
      pluginFile,
      location: patchFile
    };
  },

  install({ runtimeDir, version, state, dryRun = false }) {
    const actions = [
      { op: 'write', target: state.pluginFile },
      { op: 'patch', target: state.patchFile }
    ];
    if (dryRun) return { actions };

    fs.mkdirSync(path.dirname(state.pluginFile), { recursive: true });
    fs.writeFileSync(state.pluginFile, buildDshDelegate(runtimeDir, version), 'utf8');

    fs.mkdirSync(path.dirname(state.patchFile), { recursive: true });
    const existing = fs.existsSync(state.patchFile) ? fs.readFileSync(state.patchFile, 'utf8') : '';
    fs.writeFileSync(state.patchFile, upsertDshPatch(existing, state.pluginFile), 'utf8');
    return { actions };
  },

  uninstall({ state, dryRun = false }) {
    const actions = [];
    if (fs.existsSync(state.pluginFile)) {
      actions.push({ op: 'remove', target: state.pluginFile });
      if (!dryRun) fs.rmSync(state.pluginFile, { force: true });
    }
    if (fs.existsSync(state.patchFile) && patchHasOutfold(state.patchFile)) {
      const existing = fs.readFileSync(state.patchFile, 'utf8');
      const next = removeDshPatch(existing);
      if (next.empty) {
        actions.push({ op: 'remove', target: state.patchFile });
        if (!dryRun) fs.rmSync(state.patchFile, { force: true });
      } else {
        actions.push({ op: 'patch', target: state.patchFile });
        if (!dryRun) fs.writeFileSync(state.patchFile, next.text, 'utf8');
      }
    }
    return { actions };
  },

  doctor({ state, runtimeDir }) {
    const issues = [];
    if (!state.installed) return { ok: true, issues };
    const src = fs.existsSync(state.pluginFile) ? fs.readFileSync(state.pluginFile, 'utf8') : '';
    if (!src.includes(pathToFileURL(runtimeDir).href.slice(0, 24))) {
      issues.push('delegate points to stale runtime path (run `outfold init`)');
    }
    if (!patchHasOutfold(state.patchFile)) {
      issues.push('missing `id: outfold` block in cordis.patch.yml (run `outfold init`)');
    }
    const patchRaw = fs.existsSync(state.patchFile) ? fs.readFileSync(state.patchFile, 'utf8') : '';
    if (/dsh-hooks-claude-code/i.test(patchRaw)) {
      issues.push('info: `dsh-hooks-claude-code` bridge detected — if it also runs outfold Claude hooks, disable one to avoid double filtering');
    }
    return { ok: issues.every((i) => i.startsWith('info:')), issues };
  }
};
