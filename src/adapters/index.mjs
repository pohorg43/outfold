import { agyAdapter } from './agy/adapter.mjs';
import { opencodeAdapter } from './opencode/adapter.mjs';
import { piAdapter } from './pi/adapter.mjs';
import { claudeAdapter } from './claude/adapter.mjs';

export const ADAPTERS = Object.freeze([agyAdapter, opencodeAdapter, piAdapter, claudeAdapter]);

export function detectAllHosts(env = process.env) {
  return ADAPTERS.map((adapter) => ({ adapter, state: adapter.detect(env) }));
}
