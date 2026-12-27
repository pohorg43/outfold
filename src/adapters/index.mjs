import { agyAdapter } from './agy/adapter.mjs';
import { opencodeAdapter } from './opencode/adapter.mjs';
import { piAdapter } from './pi/adapter.mjs';
import { claudeAdapter } from './claude/adapter.mjs';
import { dshAdapter } from './dsh/adapter.mjs';
import { codexAdapter } from './codex/adapter.mjs';
import { hermesAdapter } from './hermes/adapter.mjs';

export const ADAPTERS = Object.freeze([agyAdapter, opencodeAdapter, piAdapter, claudeAdapter, dshAdapter, codexAdapter, hermesAdapter]);

export function detectAllHosts(env = process.env) {
  return ADAPTERS.map((adapter) => ({ adapter, state: adapter.detect(env) }));
}
