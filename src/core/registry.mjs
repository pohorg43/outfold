/**
 * Canonical declarative registry of compression categories and rule IDs.
 * Single source of truth for engine gating, CLI/TUI display, and stats reporting.
 */

export const CATEGORIES = Object.freeze([
  {
    id: 'terminal',
    tier: 'mixed',
    rules: ['ansi', 'cr-progress', 'trailing-ws', 'dividers', 'col-padding', 'dot-leaders', 'ls-long', 'blank-lines', 'hidden-unicode'],
    title: { ru: 'Гигиена терминала', en: 'Terminal Hygiene' },
    desc: {
      ru: 'ANSI/OSC, \\r-прогресс, хвостовые пробелы, разделители, отступы колонок, точечные отбивки и пустые строки (lossless) + ls -l шапки/компактизация (lossless/smart)',
      en: 'ANSI/OSC, \\r progress, trailing spaces, dividers, column padding, dot leaders & blank lines (lossless) + ls -l hoisting/compaction (lossless/smart)'
    }
  },
  {
    id: 'paths_dicts',
    tier: 'mixed',
    rules: ['home-prefix', 'path-prefix', 'path-tree', 'url-prefix', 'sym-dict', 'val-dict', 'csv-dict', 'prefix-group', 'grep-group', 'search-compact', 'diff-hdr', 'group-same-value'],
    title: { ru: 'Пути и обратимые словари', en: 'Paths & Dictionaries' },
    desc: {
      ru: '$HOME -> ~, пути $P..$P4, path-tree, URL $U..$U3, символы $S1..$S8, литералы $V1..$V4, CSV/TSV $C1..$C8, prefix-group, grep/diff заголовки (lossless) + сжатие результатов поиска (smart)',
      en: '$HOME -> ~, $P..$P4 paths, path-tree, $U..$U3 URLs, $S1..$S8 symbols, $V1..$V4 literals, CSV/TSV $C1..$C8, prefix-group, grep/diff headers (lossless) + search result compaction (smart)'
    }
  },
  {
    id: 'structured_data',
    tier: 'mixed',
    rules: ['json-compact', 'embedded-json', 'json-table', 'ndjson-table', 'xml-table', 'ascii-table', 'struct-table', 'web-clean'],
    title: { ru: 'Структурированные данные и веб', en: 'Structured Data, Tables & Web' },
    desc: {
      ru: 'Компактный JSON, Struct(k=v), CLI-таблицы (kubectl/top/df), Markdown/web очистка (lossless) + JSON/NDJSON/XML/ASCII таблицы в TSV (smart)',
      en: 'JSON compaction, Struct(k=v), whitespace CLI tables (kubectl/top/df) & web/Markdown cleanup (lossless) + JSON/NDJSON/XML/ASCII tables to TSV (smart)'
    }
  },
  {
    id: 'builds_tests',
    tier: 'smart',
    rules: ['gradle-tasks', 'dotnet-msbuild', 'docker-buildkit', 'test-runners', 'compiler-diag', 'build-progress', 'block-progress', 'pytest-passed', 'pip-satisfied', 'apt-progress', 'py-warn-dedup'],
    title: { ru: 'Сборки, пакеты и тесты', en: 'Builds, Packages & Tests' },
    desc: {
      ru: 'Gradle, Maven, .NET/MSBuild, Docker BuildKit, Vite/Next, pytest/cargo/go/jest, rustc/clippy/gcc/eslint/ruff/tsc, pip/uv/poetry/bun/npm/yarn, apt, winget',
      en: 'Gradle, Maven, .NET/MSBuild, Docker BuildKit, Vite/Next, pytest/cargo/go/jest, rustc/clippy/gcc/eslint/ruff/tsc, pip/uv/poetry/bun/npm/yarn, apt, winget'
    }
  },
  {
    id: 'logs_errors',
    tier: 'mixed',
    rules: ['logcat-hdr', 'iso-log-hdr', 'syslog-hdr', 'access-log-hdr', 'git-log', 'repeat-lines', 'repeat-long-line', 'log-dedup', 'fs-err-fold', 'usage-wall', 'pipe-warn', 'numeric-template', 'cross-output-dedup'],
    title: { ru: 'Логи, дубли и лавины ошибок', en: 'Logs, Duplicates & Errors' },
    desc: {
      ru: 'Шапки logcat/ISO/CI-табов/syslog/access-log, git-log, повторы строк (lossless) + дедупликация логов, Permission denied и usage-стены (smart)',
      en: 'logcat/ISO/CI-tab/syslog/access-log headers, git-log & line repeats (lossless) + log dedup, fs error floods & usage walls (smart)'
    }
  },
  {
    id: 'stacks_processes',
    tier: 'smart',
    rules: ['tb-vendor', 'ps-self-wrapper', 'ps-collapse', 'jvm-flags'],
    title: { ru: 'Стектрейсы и процессы', en: 'Stack Traces & Processes' },
    desc: {
      ru: 'Свёртка фреймворковых кадров Python/Node/JVM, очистка ps-обёрток, вынесение колонок ps -Af и серий --add-opens',
      en: 'Python/Node/JVM vendor frame folding, ps wrapper cleanup, ps -Af column hoisting, and --add-opens bursts'
    }
  },
  {
    id: 'binary_re',
    tier: 'mixed',
    rules: ['zero-hex', 'ff-hex', 'elf-zeros', 'disasm-self-sym', 'disasm-nop-sled', 'disasm-opcodes', 'javap-boiler'],
    title: { ru: 'Бинарники и реверс', en: 'Binaries & Reverse Engineering' },
    desc: {
      ru: 'Нули/FF hexdump, ELF64, <.+0x..>, nop-следы (lossless) + сырые опкоды дизасма и javap -v (smart)',
      en: 'All-00/FF hexdump, ELF64 zeros, <.+0x..>, nop sleds (lossless) + raw disasm opcodes & javap -v (smart)'
    }
  },
  {
    id: 'budgets',
    tier: 'smart',
    rules: ['head-tail-fold', 'char-budget', 'diff-budget', 'long-line', 'long-blob', 'array-rle', 'baseline-anomalies'],
    title: { ru: 'Бюджет контекста и блобы', en: 'Context Budgets & Blobs' },
    desc: {
      ru: 'Адаптивная свёртка середины, гибридный детектор базлайн-аномалий, бюджет крупных diff (stat + ханки + raw-cache), обрезка >4KB строк/блобов и RLE однородных массивов',
      en: 'Adaptive middle-folding, hybrid baseline novelty anomalies, oversized diff budget (stat + hunks + raw-cache), >4KB single-line/blob trimming, and homogeneous array RLE'
    }
  },
  {
    id: 'privacy',
    tier: 'mixed',
    rules: ['secret-redact', 'cred-file-redact', 'prompt-injection-warn'],
    title: { ru: 'Защита приватности (Privacy Shield)', en: 'Privacy Shield' },
    desc: {
      ru: 'Редакция секретов и токенов в stdout (SHA-безопасно, без правки файлов)',
      en: 'Stdout-curated SHA-safe secret redaction (skips file read/edit tools)'
    }
  }
]);

export const OPT_IN_RULES = Object.freeze([
  {
    id: 'hidden-unicode',
    category: 'terminal',
    tier: 'lossless',
    title: { ru: 'Скрытые Unicode-символы', en: 'Hidden Unicode characters' },
    desc: {
      ru: 'Удаляет BOM и подсвечивает невидимые zero-width/bidi-символы (защита от prompt injection)',
      en: 'Strips BOM and surfaces zero-width/bidi control characters (prompt-injection defense)'
    }
  },
  {
    id: 'cred-file-redact',
    category: 'privacy',
    tier: 'smart',
    title: { ru: 'Редакция credential-файлов в grep/rg', en: 'Credential-file redaction in grep/rg' },
    desc: {
      ru: 'Маскирует содержимое совпадений из .env, .pem, .key, id_rsa, .npmrc, .tfstate (не трогает src/secrets/)',
      en: 'Redacts grep/rg match values from .env, .pem, .key, id_rsa, .npmrc, .tfstate (keeps src/secrets/ intact)'
    }
  },
  {
    id: 'prompt-injection-warn',
    category: 'privacy',
    tier: 'lossless',
    title: { ru: 'Предупреждение о prompt injection', en: 'Hidden prompt-injection warning' },
    desc: {
      ru: 'До очистки разметки проверяет скрытые HTML-комментарии и display:none на попытки override-инструкций',
      en: 'Pre-strip heuristic warning for instruction-override payloads inside HTML comments or hidden markup'
    }
  },
  {
    id: 'numeric-template',
    category: 'logs_errors',
    tier: 'smart',
    experimental: true,
    title: { ru: 'Числовые шаблоны [experimental]', en: 'Numeric templates [experimental]' },
    desc: {
      ru: 'Экспериментально (выкл. по умолчанию): сворачивает 5+ подряд идущих однотипных метрик/строк, отличающихся только числами',
      en: 'Experimental (off by default): folds 5+ consecutive metric/log lines that differ only in numbers'
    }
  },
  {
    id: 'cross-output-dedup',
    category: 'logs_errors',
    tier: 'smart',
    experimental: true,
    title: { ru: 'Межвыводная дедупликация [experimental]', en: 'Cross-output dedup [experimental]' },
    desc: {
      ru: 'Экспериментально (выкл. по умолчанию): сворачивает повторяющиеся блоки между недавними shell-выводами (TTL 5 мин, не трогает MCP)',
      en: 'Experimental (off by default): folds repeated blocks across recent shell outputs (5 min TTL, skips MCP)'
    }
  }
]);

export const CATEGORY_IDS = Object.freeze(CATEGORIES.map((c) => c.id));
export const ALL_RULES = Object.freeze(CATEGORIES.flatMap((c) => c.rules));
export const DEFAULT_RULE_COUNT = ALL_RULES.length - OPT_IN_RULES.length;

const OPT_IN_SET = new Set(OPT_IN_RULES.map((r) => r.id));
const CAT_SET = new Set(CATEGORY_IDS);
const RULE_SET = new Set(ALL_RULES);

export const RULE_TO_CATEGORY = Object.freeze(
  Object.fromEntries(CATEGORIES.flatMap((c) => c.rules.map((r) => [r, c.id])))
);

export function createRuleGate({ disabledCategories = [], disabledRules = [], enabledRules = [] } = {}) {
  const disCats = new Set(disabledCategories.filter((c) => CAT_SET.has(c)));
  const disRules = new Set(disabledRules.filter((r) => RULE_SET.has(r)));
  const enRules = new Set(enabledRules.filter((r) => OPT_IN_SET.has(r)));
  return (ruleId) => {
    if (OPT_IN_SET.has(ruleId) && !enRules.has(ruleId)) return false;
    if (disRules.has(ruleId)) return false;
    const cat = RULE_TO_CATEGORY[ruleId];
    return !cat || !disCats.has(cat);
  };
}

export function countActiveRules({ disabledCategories = [], disabledRules = [], enabledRules = [] } = {}) {
  const allow = createRuleGate({ disabledCategories, disabledRules, enabledRules });
  return ALL_RULES.filter(allow).length;
}
