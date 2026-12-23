// structured.mjs emits a marker, column names, then exactly N physical rows.
const TABLE = /^\[(?:NDJSON|JSON(?: array|\.[^\t]*?)) -> TSV: (\d+) rows( \(\d+ tabular, \d+ raw JSON\))?(?: \| (.*))?\]$/;

function failurePattern(key) {
  if (/^(?:status|state|result|outcome|conclusion|level|lvl|severity)$/i.test(key)) {
    return /^(?:fail|failed|failure|err|error|errored|fatal|crit|critical|severe|panic|timeout|timed_out)$/i;
  }
  if (/^(?:ok|success)$/i.test(key)) return /^false$/i;
  if (/^(?:error|failure|failed)$/i.test(key)) return /^(?:true|[1-9]\d*)$/i;
  if (/^(?:errors|failures|(?:error|failure)_?count)$/i.test(key)) return /^[1-9]\d*$/;
  if (/^exit_?code$/i.test(key)) return /^-?[1-9]\d*$/;
}

// Raw objects and sparse +extra fields are emitted by JSON.stringify. Walk
// top-level fields in order: the same token may also occur inside a message.
function jsonOffset(line, start) {
  try {
    let pos = start + 1;
    for (const [key, value] of Object.entries(JSON.parse(line.slice(start)))) {
      pos += JSON.stringify(key).length + 1;
      if (typeof value !== 'object' && failurePattern(key)?.test(value)) return pos + (typeof value === 'string' ? 1 : 0);
      pos += JSON.stringify(value).length + 1;
    }
  } catch {
    // Long +extra cells can be lossy summaries instead of JSON.
  }
  return -1;
}

function rowOffset(line, columns) {
  const cells = line.split('\t');
  const extra = cells.length === columns.length + 1 && cells.at(-1).startsWith('+{');
  if (!extra && cells.length !== columns.length) return -1;
  let pos = 0;
  for (let j = 0; j < columns.length; j++) {
    const cell = cells[j];
    if (columns[j]?.test(cell.trim())) return pos + cell.search(/\S/);
    pos += cell.length + 1;
  }
  return extra ? jsonOffset(line, pos + 1) : -1;
}

// Absolute data row -> UTF-16 offset of the first failure, -1 if none.
// A failure hoisted into the marker has no cell; anchor it at the row key (0).
export function tableErrorRows(lines) {
  const offsets = new Map();
  let i = 0;
  while (i + 1 < lines.length) {
    const marker = TABLE.exec(lines[i++]);
    if (!marker) continue;
    const [, count, mixed, notes] = marker;
    const columns = lines[i++].split('\t').map(failurePattern);
    // Hoisted values have no escaping for commas or '='. Only one unambiguous
    // key/value can classify all records; never parse fields out of message text.
    const fixed = notes?.match(/^const: (\w+)=([^,=|]+)$/);
    const constant = fixed && failurePattern(fixed[1])?.test(fixed[2].trim());
    const end = Math.min(i + Number(count), lines.length);
    for (; i < end; i++) {
      const line = lines[i];
      const raw = mixed && line.startsWith('{') && !line.includes('\t');
      const pos = raw ? jsonOffset(line, 0) : rowOffset(line, columns);
      offsets.set(i, !raw && constant && pos < 0 ? 0 : pos);
    }
  }
  return offsets;
}
