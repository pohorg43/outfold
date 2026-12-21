#!/usr/bin/env node
/**
 * Auto-sync compression category/rule counts and tables in README.md and README.ru.md
 * from src/core/registry.mjs (single source of truth).
 *
 * Usage:
 *   node scripts/sync-readme.mjs          # update README.md and README.ru.md in place
 *   node scripts/sync-readme.mjs --check  # exit 1 if any README is out of sync
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CATEGORIES, DEFAULT_RULE_COUNT, OPT_IN_RULES } from '../src/core/registry.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const START_MARKER = '<!-- outfold:categories:start -->';
const END_MARKER = '<!-- outfold:categories:end -->';

const OPT_IN_BY_CATEGORY = new Map();
for (const r of OPT_IN_RULES) {
  const list = OPT_IN_BY_CATEGORY.get(r.category) || [];
  list.push(r);
  OPT_IN_BY_CATEGORY.set(r.category, list);
}

function formatTier(tier) {
  if (tier === 'mixed') return '`lossless` + `smart`';
  return `\`${tier}\``;
}

function buildSection(lang) {
  const isRu = lang === 'ru';
  const heading = isRu
    ? `## Категории сжатия (${CATEGORIES.length} категорий · ${DEFAULT_RULE_COUNT} по умолчанию + ${OPT_IN_RULES.length} опционально)`
    : `## Compression Categories (${CATEGORIES.length} Categories · ${DEFAULT_RULE_COUNT} Default + ${OPT_IN_RULES.length} Opt-in)`;
  const header = isRu
    ? '| # | Категория | Правила | Уровень | Покрытие |'
    : '| # | Category | Rules | Tier | Coverage |';
  const align = '| :-: | :--- | :-: | :-: | :--- |';

  const rows = CATEGORIES.map((cat, idx) => {
    const optRules = OPT_IN_BY_CATEGORY.get(cat.id) || [];
    const defaultCount = cat.rules.length - optRules.length;
    const ruleLabel = optRules.length > 0 ? `${defaultCount}+${optRules.length}` : `${cat.rules.length}`;
    const baseDesc = isRu ? cat.desc.ru : cat.desc.en;
    let optNote = '';
    if (optRules.length) {
      const stable = optRules.filter((r) => !r.experimental).map((r) => r.id);
      const exp = optRules.filter((r) => r.experimental).map((r) => r.id);
      const parts = [];
      if (stable.length) parts.push(isRu ? `опционально \`${stable.join('`, `')}\`` : `opt-in \`${stable.join('`, `')}\``);
      if (exp.length) {
        parts.push(
          isRu
            ? `экспериментально \`${exp.join('`, `')}\``
            : `opt-in experimental \`${exp.join('`, `')}\``
        );
      }
      optNote = ` (+ ${parts.join(', ')})`;
    }
    return `| ${idx + 1} | \`${cat.id}\` | ${ruleLabel} | ${formatTier(cat.tier)} | ${baseDesc}${optNote} |`;
  });

  return [START_MARKER, heading, '', header, align, ...rows, END_MARKER].join('\n');
}

function syncFile(relPath, lang, checkOnly) {
  const absPath = path.join(ROOT, relPath);
  const currentRaw = fs.readFileSync(absPath, 'utf8');
  const current = currentRaw.replace(/\r\n/g, '\n');
  const startIdx = current.indexOf(START_MARKER);
  const endIdx = current.indexOf(END_MARKER);

  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    console.error(`Error: missing or invalid ${START_MARKER} ... ${END_MARKER} markers in ${relPath}`);
    return false;
  }

  const next =
    current.slice(0, startIdx) +
    buildSection(lang) +
    current.slice(endIdx + END_MARKER.length);

  if (next === current) {
    console.log(`[OK] ${relPath} is in sync`);
    return true;
  }

  if (checkOnly) {
    console.error(`[OUT OF SYNC] ${relPath} does not match src/core/registry.mjs. Run 'npm run docs:sync'.`);
    return false;
  }

  fs.writeFileSync(absPath, next, 'utf8');
  console.log(`[UPDATED] ${relPath}`);
  return true;
}

const checkOnly = process.argv.includes('--check');
const okEn = syncFile('README.md', 'en', checkOnly);
const okRu = syncFile('README.ru.md', 'ru', checkOnly);

if (!okEn || !okRu) process.exit(1);
