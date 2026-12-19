# outfold (Русская документация)

> **English:** [README.md](./README.md) · **Архитектура:** [ARCHITECTURE.md](./ARCHITECTURE.md)

Детерминированный **компрессор выводов инструментов** для AI-агентов (**Antigravity**, **OpenCode 1.x и 2.x**, **Pi**, **Claude Code** и универсальный CLI) — чистый модульный Node.js ESM (`>= 18`) без сборки и npm-зависимостей, 100% офлайн-рантайм, единое ядро + тонкие 30-строчные делегаты, лаконичный alternate-screen TUI и модульный конвейер lossless и smart сжатия.

## Быстрый старт

```bash
# Интерактивный TUI-дашборд (установка, режимы, категории, MCP, RTK, статистика, doctor)
./install.sh          # Linux / macOS / Termux / WSL (на Windows: install.bat)
# или через npm
npx outfold
```

Скриптовый CLI (без TUI):
```bash
outfold init --yes --dry-run          # предпросмотр изменений без записи на диск
outfold init --yes                    # установка единого runtime + тонких делегатов
outfold run -- cargo test             # запуск любой команды с точным exit code
cat build.log | outfold filter        # фильтрация stdin -> stdout
outfold stats [--json]                # точные cl100k_base замеры, кэш и RTK
outfold doctor [--json]               # диагностика runtime, хуков и конфликтов
outfold rtk install                   # опционально: установка RTK dev build (SHA-256)
outfold uninstall --yes               # полное удаление делегатов и runtime
```

## Режимы и гарантии

| Режим | Поведение |
| :--- | :--- |
| **`smart`** *(по умолчанию)* | Все активные категории: TSV-таблицы, свёртка сборок/логов/стеков/опкодов + адаптивный бюджет с ограниченным raw-кэшем. |
| **`lossless`** | Только обратимая/форматная очистка (`richness = 1.0`, без обрезки середины и lossy-свёрток). |
| **`off`** | Точная передача байт-в-байт (обёртка не запускается). |

**Инварианты движка (проверяются в `npm test`):**
- **Детерминизм и идемпотентность:** `f(x) === f(x)` и `f(f(x)) === f(x)` байт-в-байт.
- **Fail-open и non-expansion:** не блокирует команды, сохраняет точный `exit code`, пропускает бинарники байт-в-байт и откатывается, если вывод вырос или сломал JSON / diff-ханки.
- **Защита файлов:** никогда не трогает `read`, `read_file`, `read_slices`, `edit`, `write`, `patch`, `apply_edits` (встроенные и MCP); в OpenCode Code Mode сохраняет чистый JSON байт-в-байт.
- **100% офлайн-рантайм:** никакой HTTP-телеметрии; текст выводов никогда не сохраняется в файлы статистики.

<!-- outfold:categories:start -->
## Категории сжатия (8 категорий · 64 по умолчанию + 1 опционально)

| # | Категория | Правила | Уровень | Покрытие |
| :-: | :--- | :-: | :-: | :--- |
| 1 | `terminal` | 8+1 | `lossless` | ANSI/OSC, \r-прогресс, хвостовые пробелы, разделители, отступы колонок, ls -l шапки, точечные отбивки и пустые строки (+ опционально `hidden-unicode`) |
| 2 | `paths_dicts` | 11 | `lossless` | $HOME -> ~, пути $P..$P4, path-tree, URL $U..$U3, символы $S1..$S8, литералы $V1..$V4, CSV/TSV $C1..$C8, prefix-group, grep/diff заголовки |
| 3 | `structured_data` | 8 | `lossless` + `smart` | Компактный JSON, Struct(k=v), Markdown/web очистка (lossless) + JSON/NDJSON/XML/ASCII таблицы в TSV (smart) |
| 4 | `builds_tests` | 11 | `smart` | Gradle, .NET/MSBuild, Docker BuildKit, pytest/cargo/go/jest, rustc/clippy/gcc, winget, pip, apt, Maven |
| 5 | `logs_errors` | 11 | `lossless` + `smart` | Шапки logcat/ISO/syslog/access-log, git-log, повторы строк (lossless) + дедупликация логов, Permission denied и usage-стены (smart) |
| 6 | `stacks_processes` | 3 | `smart` | Свёртка фреймворковых кадров Python/Node/JVM, очистка ps-обёрток и серий --add-opens |
| 7 | `binary_re` | 7 | `lossless` + `smart` | Нули/FF hexdump, ELF64, <.+0x..>, nop-следы (lossless) + сырые опкоды дизасма и javap -v (smart) |
| 8 | `budgets` | 5 | `smart` | Адаптивная свёртка середины, обрезка >4KB строк/блобов и RLE однородных массивов |
<!-- outfold:categories:end -->

## Конфигурация (`schemaVersion: 1`)

Приоритет: **`OUTFOLD_*` env** (`OUTFOLD_DISABLED=1` всегда побеждает) → **`.outfold.json`** (проект) → **`~/.config/outfold/config.json`** (Windows: `%APPDATA%\outfold\config.json`) → **дефолты**.

## Лицензия

Для точного подсчёта изменённых выводов (до 1 млн символов) включено минимальное подмножество `gpt-tokenizer` (`cl100k_base`, MIT): внутри процесса для OpenCode/Pi и через неблокирующий фоновый воркер (0 мс задержки на команде) для CLI-хуков. Это справочная токенизация, а не биллинговые токены провайдера.

[MIT](./LICENSE)
