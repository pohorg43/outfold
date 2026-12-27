/**
 * Thin Hermes Agent (`NousResearch/hermes-agent`) adapter — deploys a native Python
 * plugin (`plugin.yaml` + `__init__.py`) into `$HERMES_HOME/plugins/outfold/` (default
 * `~/.hermes/plugins/outfold/`) and enables `outfold` under `plugins.enabled` in
 * `$HERMES_HOME/config.yaml`.
 *
 * Uses Hermes' native `transform_terminal_output` (covers all terminal backends:
 * local, docker, ssh, modal, daytona, before Hermes' own size truncation) and
 * `transform_tool_result` (covers MCP, search, web, execute_code; skips terminal and
 * immutable file I/O tools). Communicates with `~/.outfold/runtime/src/adapters/hermes/bridge.mjs`
 * over a lazy, fail-open, thread-safe NDJSON stdio worker using Python stdlib only.
 */

import fs from 'node:fs';
import path from 'node:path';
import { resolveHome } from '../../config/paths.mjs';
import { findExecutable } from '../runtime.mjs';

const PLUGIN_NAME = 'outfold';

function expandHome(p, home) {
  const s = String(p || '').trim();
  if (s === '~') return home;
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(home, s.slice(2));
  return s;
}

function buildHermesPluginYaml(version) {
  return [
    `name: ${PLUGIN_NAME}`,
    `version: ${JSON.stringify(String(version || '1.0.0'))}`,
    'description: "Deterministic token-saving output compressor & Privacy Shield (outfold)"',
    'author: "outfold"',
    'provides_hooks:',
    '  - transform_terminal_output',
    '  - transform_tool_result',
    ''
  ].join('\n');
}

function buildHermesPythonDelegate(runtimeDir, version, nodeBin = process.execPath) {
  const bridgePath = path.join(runtimeDir, 'src', 'adapters', 'hermes', 'bridge.mjs');
  return `# Thin outfold v${version} native plugin delegate for Hermes Agent.
# Uses Python stdlib only (passes \`hermes plugins validate\`) and always fails open.
from __future__ import annotations

import atexit
import json
import os
import queue
import shutil
import subprocess
import threading
from typing import Any, Optional

_BRIDGE_PATH = ${JSON.stringify(bridgePath)}
_NODE_HINT = ${JSON.stringify(nodeBin)}
_CALL_TIMEOUT_SEC = 4.0
_SKIP_TOOLS = frozenset({
    "terminal", "read_file", "write_file", "patch", "edit_file", "delete_file",
})

_LOCK = threading.Lock()
_PROC: Optional[subprocess.Popen] = None
_LINES: Optional["queue.Queue[Optional[str]]"] = None


def _resolve_node() -> Optional[str]:
    if _NODE_HINT and os.path.isfile(_NODE_HINT):
        return _NODE_HINT
    return shutil.which("node")


def _reader_loop(stream: Any, q: "queue.Queue[Optional[str]]") -> None:
    try:
        while True:
            line = stream.readline()
            if not line:
                break
            q.put(line)
    except Exception:
        pass
    finally:
        q.put(None)


def _shutdown_worker() -> None:
    global _PROC, _LINES
    proc = _PROC
    _PROC = None
    _LINES = None
    if proc is None:
        return
    try:
        if proc.stdin:
            proc.stdin.close()
    except Exception:
        pass
    try:
        proc.wait(timeout=0.5)
    except Exception:
        try:
            proc.terminate()
            proc.wait(timeout=0.5)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass


def _ensure_worker() -> Optional[tuple[subprocess.Popen, "queue.Queue[Optional[str]]"]]:
    global _PROC, _LINES
    if _PROC is not None and _PROC.poll() is None and _LINES is not None:
        return _PROC, _LINES
    _shutdown_worker()
    node_bin = _resolve_node()
    if not node_bin or not os.path.isfile(_BRIDGE_PATH):
        return None
    try:
        kwargs: dict[str, Any] = {
            "stdin": subprocess.PIPE,
            "stdout": subprocess.PIPE,
            "stderr": subprocess.DEVNULL,
            "text": True,
            "encoding": "utf-8",
            "errors": "replace",
            "bufsize": 1,
        }
        if os.name == "nt":
            kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        proc = subprocess.Popen([node_bin, _BRIDGE_PATH, "--stdio"], **kwargs)
    except Exception:
        return None
    q: "queue.Queue[Optional[str]]" = queue.Queue()
    t = threading.Thread(target=_reader_loop, args=(proc.stdout, q), daemon=True)
    t.start()
    _PROC = proc
    _LINES = q
    return proc, q


atexit.register(_shutdown_worker)


def _call_bridge(payload: dict[str, Any]) -> Optional[str]:
    with _LOCK:
        worker = _ensure_worker()
        if worker is None:
            return None
        proc, q = worker
        try:
            assert proc.stdin is not None
            proc.stdin.write(json.dumps(payload, ensure_ascii=False) + "\\n")
            proc.stdin.flush()
            line = q.get(timeout=_CALL_TIMEOUT_SEC)
        except Exception:
            _shutdown_worker()
            return None
        if line is None:
            _shutdown_worker()
            return None
        try:
            resp = json.loads(line)
        except Exception:
            return None
        text = resp.get("text") if isinstance(resp, dict) else None
        return text if isinstance(text, str) and text else None


def _on_transform_terminal_output(
    command: str = "",
    output: Any = None,
    returncode: Optional[int] = None,
    env_type: Optional[str] = None,
    **_: Any,
) -> Optional[str]:
    if not isinstance(output, str) or len(output) < 32:
        return None
    return _call_bridge({
        "phase": "terminal-output",
        "command": command if isinstance(command, str) else "",
        "output": output,
        "exitCode": returncode if isinstance(returncode, int) else None,
        "envType": env_type if isinstance(env_type, str) else None,
    })


def _on_transform_tool_result(
    tool_name: str = "",
    args: Any = None,
    result: Any = None,
    error_type: Any = None,
    **_: Any,
) -> Optional[str]:
    if not isinstance(result, str) or len(result) < 32:
        return None
    if not isinstance(tool_name, str) or not tool_name or tool_name in _SKIP_TOOLS:
        return None
    if error_type:
        return None
    # Skip terse JSON error envelopes so model diagnostics stay untouched
    if result.startswith("{") and len(result) < 512:
        try:
            parsed = json.loads(result)
            if isinstance(parsed, dict) and "error" in parsed and len(parsed) <= 2:
                return None
        except Exception:
            pass
    return _call_bridge({
        "phase": "tool-result",
        "toolName": tool_name,
        "args": args if isinstance(args, dict) else {},
        "result": result,
    })


def register(ctx: Any) -> None:
    ctx.register_hook("transform_terminal_output", _on_transform_terminal_output)
    ctx.register_hook("transform_tool_result", _on_transform_tool_result)
    if hasattr(ctx, "on_unload"):
        try:
            ctx.on_unload(_shutdown_worker)
        except Exception:
            pass
`;
}

function leadingSpaces(line) {
  let n = 0;
  while (n < line.length && line[n] === ' ') n++;
  return n;
}

function isCommentOrBlank(line) {
  const t = line.trim();
  return !t || t.startsWith('#');
}

function findTopLevelBlock(lines, key) {
  const re = new RegExp(`^${RegExp.escape(key)}:[ \\t]*(.*?)[ \\t]*(?:#.*)?$`);
  for (let i = 0; i < lines.length; i++) {
    const m = re.exec(lines[i]);
    if (!m) continue;
    let end = i + 1;
    while (end < lines.length) {
      if (!isCommentOrBlank(lines[end]) && leadingSpaces(lines[end]) === 0) break;
      end++;
    }
    return { start: i, end, inlineVal: m[1].trim() };
  }
  return null;
}

function findChildKey(lines, blockStart, blockEnd, parentIndent, key) {
  const re = new RegExp(`^([ ]+)${RegExp.escape(key)}:[ \\t]*(.*?)[ \\t]*(?:#.*)?$`);
  for (let i = blockStart + 1; i < blockEnd; i++) {
    if (isCommentOrBlank(lines[i])) continue;
    const indent = leadingSpaces(lines[i]);
    if (indent <= parentIndent) break;
    const m = re.exec(lines[i]);
    if (!m) continue;
    const keyIndent = m[1].length;
    let end = i + 1;
    while (end < blockEnd) {
      if (!isCommentOrBlank(lines[end]) && leadingSpaces(lines[end]) <= keyIndent) break;
      end++;
    }
    return { start: i, end, indent: keyIndent, inlineVal: m[2].trim() };
  }
  return null;
}

function parseInlineList(raw) {
  const m = /^\[(.*)\]$/.exec(raw.trim());
  if (!m) return null;
  const inner = m[1].trim();
  if (!inner) return [];
  return inner
    .split(',')
    .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
    .filter(Boolean);
}

function extractPluginList(rawYaml, listName) {
  const lines = String(rawYaml || '').replace(/\r\n/g, '\n').split('\n');
  const block = findTopLevelBlock(lines, 'plugins');
  if (!block) return [];
  const child = findChildKey(lines, block.start, block.end, 0, listName);
  if (!child) return [];
  if (child.inlineVal.startsWith('[')) return parseInlineList(child.inlineVal) || [];
  const out = [];
  for (let i = child.start + 1; i < child.end; i++) {
    const m = /^[ \t]+-[ \t]+['"]?([^'"#\s]+)['"]?/.exec(lines[i]);
    if (m) out.push(m[1]);
  }
  return out;
}

function removeFromListSection(lines, block, listName, pluginName) {
  const child = findChildKey(lines, block.start, block.end, 0, listName);
  if (!child) return false;
  if (child.inlineVal.startsWith('[')) {
    const items = parseInlineList(child.inlineVal);
    if (!items || !items.includes(pluginName)) return false;
    const next = items.filter((x) => x !== pluginName);
    const pad = ' '.repeat(child.indent);
    lines[child.start] = `${pad}${listName}: [${next.join(', ')}]`;
    return true;
  }
  let removed = false;
  const itemRe = new RegExp(`^[ \\t]+-[ \\t]+['"]?${RegExp.escape(pluginName)}['"]?[ \\t]*(?:#.*)?$`);
  for (let i = child.end - 1; i > child.start; i--) {
    if (itemRe.test(lines[i])) {
      lines.splice(i, 1);
      removed = true;
    }
  }
  if (removed) {
    // Check if the block list is now empty; normalize to `enabled: []` so YAML stays valid
    const updatedBlock = findTopLevelBlock(lines, 'plugins');
    if (updatedBlock) {
      const updatedChild = findChildKey(lines, updatedBlock.start, updatedBlock.end, 0, listName);
      if (updatedChild) {
        let hasItems = false;
        for (let i = updatedChild.start + 1; i < updatedChild.end; i++) {
          if (/^[ \t]+-\s+/.test(lines[i])) {
            hasItems = true;
            break;
          }
        }
        if (!hasItems && !updatedChild.inlineVal) {
          lines[updatedChild.start] = `${' '.repeat(updatedChild.indent)}${listName}: []`;
        }
      }
    }
  }
  return removed;
}

export function upsertHermesPluginEnabled(rawYaml, pluginName = PLUGIN_NAME) {
  const norm = String(rawYaml || '').replace(/\r\n/g, '\n');
  if (!norm.trim()) {
    return `plugins:\n  enabled:\n    - ${pluginName}\n`;
  }
  const lines = norm.split('\n');
  if (lines.at(-1) === '') lines.pop();

  let block = findTopLevelBlock(lines, 'plugins');
  if (!block) {
    const out = [...lines];
    if (out.length && out.at(-1).trim() !== '') out.push('');
    out.push('plugins:', '  enabled:', `    - ${pluginName}`);
    return `${out.join('\n')}\n`;
  }

  // Ensure plugin isn't left in plugins.disabled (Hermes gives disabled precedence)
  removeFromListSection(lines, block, 'disabled', pluginName);
  block = findTopLevelBlock(lines, 'plugins');

  if (block.inlineVal === '{}' || block.inlineVal === 'null' || block.inlineVal === '~') {
    lines[block.start] = 'plugins:';
    lines.splice(block.start + 1, 0, '  enabled:', `    - ${pluginName}`);
    return `${lines.join('\n')}\n`;
  }

  const enabled = findChildKey(lines, block.start, block.end, 0, 'enabled');
  if (!enabled) {
    // Detect child indentation of `plugins:` (default 2)
    let childIndent = 2;
    for (let i = block.start + 1; i < block.end; i++) {
      if (!isCommentOrBlank(lines[i])) {
        childIndent = leadingSpaces(lines[i]);
        break;
      }
    }
    const pad = ' '.repeat(childIndent);
    lines.splice(block.start + 1, 0, `${pad}enabled:`, `${pad}  - ${pluginName}`);
    return `${lines.join('\n')}\n`;
  }

  if (enabled.inlineVal.startsWith('[')) {
    const items = parseInlineList(enabled.inlineVal) || [];
    if (!items.includes(pluginName)) {
      items.push(pluginName);
      lines[enabled.start] = `${' '.repeat(enabled.indent)}enabled: [${items.join(', ')}]`;
    }
    return `${lines.join('\n')}\n`;
  }

  if (enabled.inlineVal === 'null' || enabled.inlineVal === '~') {
    lines[enabled.start] = `${' '.repeat(enabled.indent)}enabled:`;
    lines.splice(enabled.start + 1, 0, `${' '.repeat(enabled.indent + 2)}- ${pluginName}`);
    return `${lines.join('\n')}\n`;
  }

  // Block list under `enabled:`
  const itemRe = new RegExp(`^[ \\t]+-[ \\t]+['"]?${RegExp.escape(pluginName)}['"]?[ \\t]*(?:#.*)?$`);
  let lastItemIdx = enabled.start;
  let itemIndent = enabled.indent + 2;
  for (let i = enabled.start + 1; i < enabled.end; i++) {
    if (itemRe.test(lines[i])) return `${lines.join('\n')}\n`;
    if (/^[ ]+-\s+/.test(lines[i])) {
      lastItemIdx = i;
      itemIndent = leadingSpaces(lines[i]);
    }
  }
  lines.splice(lastItemIdx + 1, 0, `${' '.repeat(itemIndent)}- ${pluginName}`);
  return `${lines.join('\n')}\n`;
}

export function removeHermesPluginEnabled(rawYaml, pluginName = PLUGIN_NAME) {
  const norm = String(rawYaml || '').replace(/\r\n/g, '\n');
  if (!norm.trim()) return { changed: false, text: norm };
  const lines = norm.split('\n');
  if (lines.at(-1) === '') lines.pop();

  const block = findTopLevelBlock(lines, 'plugins');
  if (!block) return { changed: false, text: `${lines.join('\n')}\n` };
  const changed = removeFromListSection(lines, block, 'enabled', pluginName);
  return { changed, text: `${lines.join('\n')}\n` };
}

export function isHermesPluginEnabled(rawYaml, pluginName = PLUGIN_NAME) {
  const enabled = extractPluginList(rawYaml, 'enabled');
  const disabled = extractPluginList(rawYaml, 'disabled');
  return enabled.includes(pluginName) && !disabled.includes(pluginName);
}

export const hermesAdapter = {
  id: 'hermes',
  label: 'Hermes Agent',

  detect(env = process.env) {
    const home = resolveHome(env);
    const hermesHome = env.HERMES_HOME?.trim()
      ? path.resolve(expandHome(env.HERMES_HOME, home))
      : path.join(home, '.hermes');
    const configFile = path.join(hermesHome, 'config.yaml');
    const pluginDir = path.join(hermesHome, 'plugins', PLUGIN_NAME);
    const manifestFile = path.join(pluginDir, 'plugin.yaml');
    const entryFile = path.join(pluginDir, '__init__.py');
    const bin = findExecutable(
      ['hermes'],
      [path.join(home, '.local', 'bin'), path.join(hermesHome, 'bin'), path.join(home, '.hermes', 'bin')],
      env
    );

    let version = '';
    if (fs.existsSync(entryFile)) {
      const m = fs.readFileSync(entryFile, 'utf8').match(/outfold v([0-9.]+)/);
      version = m ? m[1] : '';
    }
    const configRaw = fs.existsSync(configFile) ? fs.readFileSync(configFile, 'utf8') : '';
    const hasFiles = fs.existsSync(manifestFile) && fs.existsSync(entryFile);
    const enabled = isHermesPluginEnabled(configRaw, PLUGIN_NAME);

    return {
      id: this.id,
      label: this.label,
      detected: Boolean(bin || fs.existsSync(hermesHome)),
      installed: Boolean(hasFiles && enabled),
      version,
      bin: bin || '',
      hermesHome,
      configFile,
      pluginDir,
      manifestFile,
      entryFile,
      location: pluginDir
    };
  },

  install({ runtimeDir, version, state, dryRun = false }) {
    const actions = [
      { op: 'write', target: state.manifestFile },
      { op: 'write', target: state.entryFile },
      { op: 'patch', target: state.configFile }
    ];
    if (dryRun) return { actions };

    fs.mkdirSync(state.pluginDir, { recursive: true });
    fs.writeFileSync(state.manifestFile, buildHermesPluginYaml(version), 'utf8');
    fs.writeFileSync(state.entryFile, buildHermesPythonDelegate(runtimeDir, version), 'utf8');

    fs.mkdirSync(path.dirname(state.configFile), { recursive: true });
    const existing = fs.existsSync(state.configFile) ? fs.readFileSync(state.configFile, 'utf8') : '';
    fs.writeFileSync(state.configFile, upsertHermesPluginEnabled(existing, PLUGIN_NAME), 'utf8');
    return { actions };
  },

  uninstall({ state, dryRun = false }) {
    const actions = [];
    if (fs.existsSync(state.pluginDir)) {
      actions.push({ op: 'remove', target: state.pluginDir });
      if (!dryRun) fs.rmSync(state.pluginDir, { recursive: true, force: true });
    }
    if (fs.existsSync(state.configFile)) {
      const existing = fs.readFileSync(state.configFile, 'utf8');
      const next = removeHermesPluginEnabled(existing, PLUGIN_NAME);
      if (next.changed) {
        actions.push({ op: 'patch', target: state.configFile });
        if (!dryRun) fs.writeFileSync(state.configFile, next.text, 'utf8');
      }
    }
    return { actions };
  },

  doctor({ state, runtimeDir }) {
    const issues = [];
    if (!state.installed) {
      if (fs.existsSync(state.entryFile) || fs.existsSync(state.manifestFile)) {
        const raw = fs.existsSync(state.configFile) ? fs.readFileSync(state.configFile, 'utf8') : '';
        const disabled = extractPluginList(raw, 'disabled');
        if (disabled.includes(PLUGIN_NAME)) {
          issues.push('warn: `outfold` is listed under `plugins.disabled` in ~/.hermes/config.yaml');
        } else {
          issues.push('warn: plugin files exist in ~/.hermes/plugins/outfold but `outfold` is not in `plugins.enabled` (run `outfold init`)');
        }
      }
      return { ok: true, issues };
    }
    const src = fs.existsSync(state.entryFile) ? fs.readFileSync(state.entryFile, 'utf8') : '';
    const expectedBridge = path.join(runtimeDir, 'src', 'adapters', 'hermes', 'bridge.mjs');
    if (!src.includes(`_BRIDGE_PATH = ${JSON.stringify(expectedBridge)}`)) {
      issues.push('delegate points to stale runtime path (run `outfold init`)');
    }
    const configRaw = fs.existsSync(state.configFile) ? fs.readFileSync(state.configFile, 'utf8') : '';
    if (!isHermesPluginEnabled(configRaw, PLUGIN_NAME)) {
      issues.push('`outfold` is missing from `plugins.enabled` (or listed in `plugins.disabled`) in config.yaml');
    }
    const hasStandaloneRtk =
      /(?:rtk-rewrite|\brtk\b.*rewrite)/i.test(configRaw) ||
      (fs.existsSync(path.dirname(state.pluginDir)) &&
        fs.readdirSync(path.dirname(state.pluginDir)).some((n) => /^rtk(?:[-_.]|$)/i.test(n)));
    if (hasStandaloneRtk) {
      issues.push('info: standalone `rtk` hook/plugin detected in Hermes — outfold runs in transform hooks, so pre-rewrite works in cascade');
    }
    return { ok: issues.every((i) => i.startsWith('warn:') || i.startsWith('info:')), issues };
  }
};
