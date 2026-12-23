import { quotedPosixFile } from './runtime.mjs';
import { IS_WIN } from '../config/paths.mjs';

// Report the original registration and plan removal (or an idempotent install).
export function planHookRegistration(entries, hookFile, { install = false } = {}) {
  const file = IS_WIN ? hookFile.replace(/\\/g, '/') : hookFile;
  const legacy = `node "${file}"`;
  const command = IS_WIN ? legacy : `node ${quotedPosixFile(file)}`;
  const groups = [];
  let registered = false;
  let kept = false;

  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!Array.isArray(entry?.hooks)) {
      groups.push(entry);
      continue;
    }
    const hooks = [];
    for (const hook of entry.hooks) {
      if (hook?.type !== 'command' || (hook.command !== command && hook.command !== legacy)) {
        hooks.push(hook);
        continue;
      }
      registered = true;
      // Keep the first Bash registration in place, including its options and order.
      if (install && !kept && entry.matcher === 'Bash') {
        hooks.push({ ...hook, command });
        kept = true;
      }
    }
    if (hooks.length || !entry.hooks.length) groups.push({ ...entry, hooks });
  }
  if (install && !kept) groups.push({ matcher: 'Bash', hooks: [{ type: 'command', command }] });
  return { registered, groups };
}
