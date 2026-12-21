# outfold (Русская документация)

> **English:** [README.md](./README.md) · **Архитектура:** [ARCHITECTURE.md](./ARCHITECTURE.md)

Детерминированный **компрессор выводов инструментов** для AI-агентов (**Antigravity**, **OpenCode 1.x и 2.x**, **Pi**, **Claude Code**, **DeepSeek Harness**, **Codex** и универсальный CLI) — чистый модульный Node.js ESM (`>= 18`) без сборки и npm-зависимостей, 100% офлайн-рантайм, единое ядро + тонкие 30-строчные делегаты, лаконичный alternate-screen TUI и модульный конвейер lossless и smart сжатия.

## Зачем outfold? (в сравнении с RTK и tokf)

`rtk` и `tokf` опираются на **фильтры под конкретные команды** (Rust-обработчики или TOML-правила). Это хорошо работает для популярных CLI (`git status`, `cargo test`), но оставляет сырым всё остальное — свои скрипты, adb/системные логи, JSON/CSV-дампы, дизассемблер и ответы MCP — либо теряет сигнал при слишком агрессивном шаблоне.

**`outfold` сжимает вывод по структуре, а не по имени команды — и дополняет RTK, а не заменяет его:**

| Возможность | `outfold` | `rtk` | `tokf` |
| :--- | :---: | :---: | :---: |
| Любые CLI, скрипты и сырые логи (без шаблонов под команду) | **Да** | Откат / raw | Нужен TOML-фильтр |
| Ответы MCP-инструментов (safe policy, file-IO не трогается) | **Да** | Нет | Нет |
| Строгий обратимый режим `lossless` (`richness = 1.0`) | **Да** | Нет | Нет |
| CI-инварианты (детерминизм, идемпотентность, скрытые ошибки, diff/JSON) | **Да** | Частично | На каждый фильтр |
| Встроенный каскад с RTK (автообход lossy-перезаписей `find`/`diff`/`grep`) | **Да** | — | Вручную |
| Мульти-агентность из коробки (Antigravity, OpenCode, Pi, Claude Code, DeepSeek Harness, Codex, CLI) | **Да** | В основном Claude/CLI | В основном Claude/CLI |
| Чистый Node.js ESM без сборки (без Rust-бинаря и нативных зависимостей) | **Да** | Rust-бинарь | Rust-бинарь |

> **Уже используете RTK?** Оставьте его. `outfold` запускает опциональный каскад `rtk → outfold`: RTK обрабатывает команды, которые сжимает чисто (`git status`, `docker ps`, `kubectl`), а `outfold` забирает команды, где RTK теряет детали (`find`, `grep`/`rg`, `git diff`, `ls -la`, `cat`, `curl`), и сворачивает всё, что RTK не покрывает.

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
## Категории сжатия (8 категорий · 67 по умолчанию + 3 опционально)

| # | Категория | Правила | Уровень | Покрытие |
| :-: | :--- | :-: | :-: | :--- |
| 1 | `terminal` | 8+1 | `lossless` + `smart` | ANSI/OSC, \r-прогресс, хвостовые пробелы, разделители, отступы колонок, точечные отбивки и пустые строки (lossless) + ls -l шапки/компактизация (lossless/smart) (+ опционально `hidden-unicode`) |
| 2 | `paths_dicts` | 12 | `lossless` + `smart` | $HOME -> ~, пути $P..$P4, path-tree, URL $U..$U3, символы $S1..$S8, литералы $V1..$V4, CSV/TSV $C1..$C8, prefix-group, grep/diff заголовки (lossless) + сжатие результатов поиска (smart) |
| 3 | `structured_data` | 8 | `lossless` + `smart` | Компактный JSON, Struct(k=v), Markdown/web очистка (lossless) + JSON/NDJSON/XML/ASCII таблицы в TSV (smart) |
| 4 | `builds_tests` | 11 | `smart` | Gradle, .NET/MSBuild, Docker BuildKit, pytest/cargo/go/jest, rustc/clippy/gcc, winget, pip, apt, Maven |
| 5 | `logs_errors` | 11+2 | `lossless` + `smart` | Шапки logcat/ISO/syslog/access-log, git-log, повторы строк (lossless) + дедупликация логов, Permission denied и usage-стены (smart) (+ экспериментально `numeric-template`, `cross-output-dedup`) |
| 6 | `stacks_processes` | 4 | `smart` | Свёртка фреймворковых кадров Python/Node/JVM, очистка ps-обёрток, вынесение колонок ps -Af и серий --add-opens |
| 7 | `binary_re` | 7 | `lossless` + `smart` | Нули/FF hexdump, ELF64, <.+0x..>, nop-следы (lossless) + сырые опкоды дизасма и javap -v (smart) |
| 8 | `budgets` | 6 | `smart` | Адаптивная свёртка середины, бюджет крупных diff (stat + ханки + raw-cache), обрезка >4KB строк/блобов и RLE однородных массивов |
<!-- outfold:categories:end -->

## Конфигурация (`schemaVersion: 1`)

Приоритет: **`OUTFOLD_*` env** (`OUTFOLD_DISABLED=1` всегда побеждает) → **`.outfold.json`** (проект) → **`~/.config/outfold/config.json`** (Windows: `%APPDATA%\outfold\config.json`) → **дефолты**.

## Лицензия

Для точного подсчёта изменённых выводов (до 1 млн символов) включено минимальное подмножество `gpt-tokenizer` (`cl100k_base`, MIT): внутри процесса для OpenCode/Pi и через неблокирующий фоновый воркер (0 мс задержки на команде) для CLI-хуков. Это справочная токенизация, а не биллинговые токены провайдера.

[MIT](./LICENSE)
