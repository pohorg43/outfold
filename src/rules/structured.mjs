/**
 * Category: structured_data (7 JSON, NDJSON, XML, ASCII-table & Struct rules). Pure zero-IO.
 */

import { safePrefixEnd } from './terminal.mjs';
import { jsonStringEnd, stripJsonWhitespace } from '../core/json-tokens.mjs';

function compactJsonSmart(obj, depth = 0) {
  if (obj === null || typeof obj !== 'object') return JSON.stringify(obj);
  if (Array.isArray(obj)) {
    if (obj.length === 0) return '[]';
    const allPrim = obj.every((x) => x === null || typeof x !== 'object');
    if (allPrim) {
      const one = '[' + obj.map((x) => JSON.stringify(x)).join(', ') + ']';
      if (one.length <= 120) return one;
    }
    const pad = ' '.repeat(depth + 1);
    const closePad = ' '.repeat(depth);
    return '[\n' + obj.map((x) => pad + compactJsonSmart(x, depth + 1)).join(',\n') + '\n' + closePad + ']';
  }
  const keys = Object.keys(obj);
  if (keys.length === 0) return '{}';
  const allSimple = keys.every((k) => {
    const v = obj[k];
    return (
      v === null ||
      typeof v !== 'object' ||
      (typeof v === 'object' && !Array.isArray(v) && Object.keys(v).every((k2) => typeof v[k2] !== 'object'))
    );
  });
  if (allSimple) {
    const one = '{' + keys.map((k) => JSON.stringify(k) + ':' + JSON.stringify(obj[k])).join(', ') + '}';
    if (one.length <= 160) return one;
    const tight = '{' + keys.map((k) => JSON.stringify(k) + ':' + JSON.stringify(obj[k])).join(',') + '}';
    if (tight.length <= 1200) return tight;
  }
  const pad = ' '.repeat(depth + 1);
  const closePad = ' '.repeat(depth);
  return (
    '{\n' +
    keys.map((k) => pad + JSON.stringify(k) + ': ' + compactJsonSmart(obj[k], depth + 1)).join(',\n') +
    '\n' +
    closePad +
    '}'
  );
}

function isPlainRecord(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function isFlatTablePrimitive(v) {
  if (v === null || v === undefined) return true;
  if (typeof v === 'object') return false;
  if (typeof v === 'string' && (v.length > 400 || v.includes('\n') || v.includes('\t'))) return false;
  return true;
}

/**
 * Losslessly flattens homogeneous arrays of objects with uniform shallow nested plain objects
 * (up to depth 2, e.g. `author: { login, id }` -> `author.login`, `author.id`, inspired by jsonpack)
 * so `gh`, `aws`, `kubectl`, and REST API JSON payloads convert cleanly to TSV tables.
 */
function flattenHomogeneousObjectArray(arr) {
  if (!Array.isArray(arr) || arr.length < 6) return null;
  let sawNestedObject = false;
  const topKinds = new Map(); // key -> 'prim' | 'obj'
  const objCounts = new Map();

  for (const item of arr) {
    if (!isPlainRecord(item)) return null;
    for (const [k, v] of Object.entries(item)) {
      if (v === null || v === undefined) continue;
      if (isPlainRecord(v)) {
        const subKeys = Object.keys(v);
        if (subKeys.length === 0 || subKeys.length > 6) return null;
        if (topKinds.get(k) === 'prim') return null;
        topKinds.set(k, 'obj');
        objCounts.set(k, (objCounts.get(k) || 0) + 1);
        sawNestedObject = true;
      } else if (isFlatTablePrimitive(v)) {
        if (topKinds.get(k) === 'obj') return null;
        topKinds.set(k, 'prim');
      } else {
        return null;
      }
    }
  }
  if (!sawNestedObject) return null;
  // Require every nested object column to be dense (>=60% of rows); sparse nested fields
  // are better represented as `+{"meta":...}` by formatUnifiedObjectArray.
  const minNestedRows = Math.ceil(arr.length * 0.6);
  for (const count of objCounts.values()) {
    if (count < minNestedRows) return null;
  }

  const flatRows = [];
  const keyOrder = [];
  const keySet = new Set();

  const flattenInto = (obj, prefix, depth, target) => {
    for (const [k, v] of Object.entries(obj)) {
      const fullKey = prefix ? `${prefix}.${k}` : k;
      if (v !== null && v !== undefined && isPlainRecord(v)) {
        if (depth >= 2) return false;
        const subKeys = Object.keys(v);
        if (subKeys.length === 0 || subKeys.length > 6) return false;
        if (!flattenInto(v, fullKey, depth + 1, target)) return false;
      } else {
        if (!isFlatTablePrimitive(v)) return false;
        if (Object.hasOwn(target, fullKey)) return false; // dotted key collision
        target[fullKey] = v;
        if (!keySet.has(fullKey)) {
          keySet.add(fullKey);
          keyOrder.push(fullKey);
          if (keyOrder.length > 24) return false;
        }
      }
    }
    return true;
  };

  for (const item of arr) {
    const row = {};
    if (!flattenInto(item, '', 0, row)) return null;
    flatRows.push(row);
  }
  if (keyOrder.length < 2) return null;
  const minKeysPerRow = Math.ceil(keyOrder.length * 0.65);
  for (const row of flatRows) {
    if (Object.keys(row).length < minKeysPerRow) return null;
  }
  return { rows: flatRows, keys: keyOrder };
}

function isHomogeneousFlatArray(arr) {
  if (!Array.isArray(arr) || arr.length < 6) return null;
  const keyOrder = [];
  const keySet = new Set();

  for (const item of arr) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const ik = Object.keys(item);
    if (ik.length < 2) return null;
    for (const k of ik) {
      if (!keySet.has(k)) {
        keySet.add(k);
        keyOrder.push(k);
      }
      const v = item[k];
      if (v !== null && typeof v === 'object') return null;
      if (typeof v === 'string' && (v.length > 400 || v.includes('\n') || v.includes('\t'))) return null;
    }
  }
  if (keyOrder.length < 2) return null;
  const minKeysPerRow = Math.ceil(keyOrder.length * 0.75);
  for (const item of arr) {
    if (Object.keys(item).length < minKeysPerRow) return null;
  }
  return keyOrder;
}

function formatArrayAsTable(arr, keys, label = 'JSON array') {
  let activeKeys = keys;
  let constNote = '';
  // Hoist constant columns into the header losslessly:
  // - wide tables (>=8 columns): any constant value <=80 chars
  // - narrow tables (2-7 columns, >=6 rows): any constant value <=120 chars
  if (keys.length >= 8 || (arr.length >= 6 && keys.length >= 2)) {
    const constParts = [];
    const varying = [];
    for (const k of keys) {
      const first = arr[0][k];
      if (first !== undefined && arr.every((item) => item[k] === first)) {
        const valStr = first === null ? 'null' : first === '' ? '""' : String(first);
        const qualifies = keys.length >= 8 ? valStr.length <= 80 : valStr.length <= 120;
        if (qualifies) {
          constParts.push(`${k}=${valStr}`);
          continue;
        }
      }
      varying.push(k);
    }
    if (constParts.length >= 1 && varying.length >= 1) {
      activeKeys = varying;
      constNote = ` | const: ${constParts.join(', ')}`;
    }
  }

  const header = `[${label} -> TSV: ${arr.length} rows${constNote}]\n${activeKeys.join('\t')}`;
  const rows = arr.map((item) =>
    activeKeys
      .map((k) => {
        const v = item[k];
        if (v === null) return 'null';
        if (v === undefined) return '';
        return String(v);
      })
      .join('\t')
  );
  return `${header}\n${rows.join('\n')}`;
}

function formatUnifiedObjectArray(arr, label, { baselineLen = 0, minRows = 6 } = {}) {
  if (!Array.isArray(arr) || arr.length < minRows) return null;
  const objIdxs = [];
  for (let i = 0; i < arr.length; i++) {
    const item = arr[i];
    if (item && typeof item === 'object' && !Array.isArray(item)) objIdxs.push(i);
  }
  const minObj = Math.max(minRows, Math.ceil(arr.length * 0.5));
  if (objIdxs.length < minObj) return null;

  const keyOrder = [];
  const keyCounts = new Map();
  for (const idx of objIdxs) {
    for (const k of Object.keys(arr[idx])) {
      if (!keyCounts.has(k)) {
        keyOrder.push(k);
        if (keyOrder.length > 64) return null;
      }
      keyCounts.set(k, (keyCounts.get(k) || 0) + 1);
    }
  }
  if (keyOrder.length < 2) return null;

  const emptyCols = [];
  const constParts = [];
  const coreKeys = [];
  const sparseKeys = [];
  const coreThreshold = Math.ceil(objIdxs.length * 0.5);

  for (const k of keyOrder) {
    let allEmpty = true;
    let firstPrim;
    let allSamePrim = true;
    for (let r = 0; r < objIdxs.length; r++) {
      const v = arr[objIdxs[r]][k];
      const isEmpty = v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0);
      if (!isEmpty) allEmpty = false;
      const isPrim = v === null || (typeof v !== 'object' && v !== undefined);
      if (r === 0) {
        if (isPrim) firstPrim = v;
        else allSamePrim = false;
      } else if (allSamePrim) {
        if (!isPrim || v !== firstPrim) allSamePrim = false;
      }
    }
    if (allEmpty) {
      emptyCols.push(k);
      continue;
    }
    if (allSamePrim && firstPrim !== undefined && keyCounts.get(k) === objIdxs.length) {
      const valStr = firstPrim === null ? 'null' : firstPrim === '' ? '""' : sanitizeTableCell(firstPrim, 120);
      const qualifies = keyOrder.length >= 8 ? valStr.length <= 80 : valStr.length <= 120;
      if (qualifies) {
        constParts.push(`${k}=${valStr}`);
        continue;
      }
    }
    if ((keyCounts.get(k) || 0) >= coreThreshold) coreKeys.push(k);
    else sparseKeys.push(k);
  }

  if (coreKeys.length === 0 && constParts.length > 0) {
    const last = constParts.pop();
    const eq = last.indexOf('=');
    if (eq > 0) coreKeys.push(last.slice(0, eq));
  }
  if (coreKeys.length === 0) return null;
  const sparseSet = new Set(sparseKeys);
  const minCoreMatch = Math.ceil(coreKeys.length * 0.5);
  const isTabular = new Array(arr.length).fill(false);
  let tabularCount = 0;
  for (let i = 0; i < arr.length; i++) {
    const item = arr[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    let hits = 0;
    for (const k of coreKeys) {
      if (Object.prototype.hasOwnProperty.call(item, k)) hits++;
    }
    if (hits >= minCoreMatch) {
      isTabular[i] = true;
      tabularCount++;
    }
  }
  if (tabularCount < minObj) return null;

  const maxCellLen = coreKeys.length <= 8 ? 220 : 120;
  const rows = [];
  for (let i = 0; i < arr.length; i++) {
    const item = arr[i];
    if (!isTabular[i]) {
      rows.push(JSON.stringify(item));
      continue;
    }
    const cells = coreKeys.map((k) => {
      const v = item[k];
      if (v === null) return 'null';
      if (v === undefined) return '';
      if (typeof v === 'string' && v.length <= 400 && !v.includes('\n') && !v.includes('\t')) return v;
      if (typeof v === 'number' || typeof v === 'boolean') return String(v);
      return summarizeNestedValue(v, maxCellLen, 0);
    });
    if (sparseSet.size > 0) {
      const extraObj = {};
      let hasExtra = false;
      for (const sk of sparseKeys) {
        if (!Object.prototype.hasOwnProperty.call(item, sk)) continue;
        const ev = item[sk];
        if (ev === null || ev === undefined || ev === '' || (Array.isArray(ev) && ev.length === 0)) continue;
        extraObj[sk] = ev;
        hasExtra = true;
      }
      if (hasExtra) {
        const extraJson = JSON.stringify(extraObj);
        cells.push(extraJson.length <= 260 ? `+${extraJson}` : `+${summarizeNestedValue(extraObj, 240, 0)}`);
      }
    }
    rows.push(cells.join('\t'));
  }

  const rawCount = arr.length - tabularCount;
  const notes = [];
  if (constParts.length) {
    notes.push(`const: ${constParts.slice(0, 8).join(', ')}${constParts.length > 8 ? ` (+${constParts.length - 8})` : ''}`);
  }
  if (emptyCols.length) {
    notes.push(`empty: ${emptyCols.length <= 4 ? emptyCols.join(', ') : `${emptyCols.length} cols`}`);
  }
  const noteStr = notes.length ? ` | ${notes.join(' | ')}` : '';
  const rowLabel = rawCount > 0 ? `${arr.length} rows (${tabularCount} tabular, ${rawCount} raw JSON)` : `${arr.length} rows`;
  const out = `[${label} -> TSV: ${rowLabel}${noteStr}]\n${coreKeys.join('\t')}\n${rows.join('\n')}`;
  return baselineLen > 0 && out.length >= baselineLen * 0.85 ? null : out;
}

function findNestedQualifyingArray(node, path = [], depth = 0) {
  if (!node || typeof node !== 'object' || Array.isArray(node) || depth >= 3) return null;
  let best = null;
  for (const [k, v] of Object.entries(node)) {
    const nextPath = [...path, k];
    if (Array.isArray(v) && v.length >= 6) {
      const flatKeys = isHomogeneousFlatArray(v);
      const unified = flatKeys ? null : formatUnifiedObjectArray(v, `JSON.${nextPath.join('.')}`, { baselineLen: JSON.stringify(v).length, minRows: 6 });
      if (flatKeys || unified) {
        const score = v.length;
        if (!best || score > best.score) {
          best = { path: nextPath, arr: v, flatKeys, unified, score };
        }
        continue;
      }
    }
    if (Array.isArray(v) && v.length === 1 && v[0] && typeof v[0] === 'object' && !Array.isArray(v[0]) && depth + 1 < 3) {
      const sub = findNestedQualifyingArray(v[0], [...nextPath, 0], depth + 1);
      if (sub && (!best || sub.score > best.score)) best = sub;
      continue;
    }
    if (v && typeof v === 'object' && !Array.isArray(v) && depth + 1 < 3) {
      const sub = findNestedQualifyingArray(v, nextPath, depth + 1);
      if (sub && (!best || sub.score > best.score)) best = sub;
    }
  }
  return best;
}

function cloneReplacingPath(node, targetPath, replacement, depth = 0) {
  if (depth === targetPath.length) return replacement;
  const key = targetPath[depth];
  if (Array.isArray(node)) {
    return node.map((el, idx) => (idx === key ? cloneReplacingPath(el, targetPath, replacement, depth + 1) : el));
  }
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    out[k] = k === key ? cloneReplacingPath(v, targetPath, replacement, depth + 1) : v;
  }
  return out;
}

/**
 * In `smart` mode, converts homogeneous or dominant-schema JSON object arrays (>=6 rows)
 * into compact TSV tables. Supports top-level `[...]` and wrapper objects up to depth 3.
 */
function tryFormatJsonAsTable(parsed, baselineLen) {
  const topKeys = isHomogeneousFlatArray(parsed);
  if (topKeys) {
    const tbl = formatArrayAsTable(parsed, topKeys, 'JSON array');
    if (tbl.length < baselineLen * 0.85) return tbl;
    return null;
  }
  const topFlat = flattenHomogeneousObjectArray(parsed);
  if (topFlat) {
    const tbl = formatArrayAsTable(topFlat.rows, topFlat.keys, 'JSON array');
    if (tbl.length < baselineLen * 0.85) return tbl;
  }
  const topUnified = formatUnifiedObjectArray(parsed, 'JSON array', { baselineLen, minRows: 6 });
  if (topUnified) return topUnified;

  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const entries = Object.entries(parsed);
    const arrayFields = entries.filter(([, v]) => isHomogeneousFlatArray(v) || flattenHomogeneousObjectArray(v));
    if (arrayFields.length === 1) {
      const [arrKey, arrVal] = arrayFields[0];
      const flatKeys = isHomogeneousFlatArray(arrVal);
      const nestedFlat = flatKeys ? null : flattenHomogeneousObjectArray(arrVal);
      const meta = {};
      for (const [k, v] of entries) {
        if (k !== arrKey) meta[k] = v;
      }
      const metaStr = Object.keys(meta).length ? JSON.stringify(meta) + '\n' : '';
      const tbl = metaStr + (flatKeys
        ? formatArrayAsTable(arrVal, flatKeys, `JSON.${arrKey}`)
        : formatArrayAsTable(nestedFlat.rows, nestedFlat.keys, `JSON.${arrKey}`));
      if (tbl.length < baselineLen * 0.85) return tbl;
    }

    const nested = findNestedQualifyingArray(parsed, [], 0);
    if (nested) {
      const label = `JSON.${nested.path.join('.')}`;
      const tblBody = nested.flatKeys
        ? formatArrayAsTable(nested.arr, nested.flatKeys, label)
        : nested.unified;
      if (tblBody) {
        const metaStr = JSON.stringify(cloneReplacingPath(parsed, nested.path, '<TSV below>')) + '\n';
        const out = metaStr + tblBody;
        if (out.length < baselineLen * 0.85) return out;
      }
    }
  }
  return null;
}

function sanitizeTableCell(s, maxLen) {
  const flat = String(s).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim();
  if (flat.length <= maxLen) return flat;
  const keep = safePrefixEnd(flat, Math.max(16, maxLen - 12));
  return `${flat.slice(0, keep)}…(+${flat.length - keep}B)`;
}

function summarizeNestedValue(v, maxLen, depth = 0) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'boolean' || typeof v === 'number') return String(v);
  if (typeof v === 'string') return sanitizeTableCell(v, maxLen);
  if (Array.isArray(v)) {
    if (v.length === 0) return '[]';
    if (depth >= 2) return `[${v.length} items]`;
    const parts = [];
    const lim = Math.min(v.length, 4);
    for (let i = 0; i < lim; i++) {
      const el = v[i];
      if (el !== null && typeof el === 'object' && !Array.isArray(el)) {
        // Pick first short non-empty scalar string/number if small object, else compact obj
        const entries = Object.entries(el).filter(([, ev]) => ev !== null && ev !== undefined && ev !== '');
        const shortStr = entries.find(([, ev]) => typeof ev === 'string' && ev.length > 0 && ev.length <= 40 && !ev.includes('://'));
        parts.push(shortStr ? sanitizeTableCell(shortStr[1], 36) : summarizeNestedValue(el, Math.min(48, maxLen), depth + 1));
      } else {
        parts.push(summarizeNestedValue(el, Math.min(36, maxLen), depth + 1));
      }
    }
    if (v.length > lim) parts.push(`+${v.length - lim}`);
    return sanitizeTableCell(`[${parts.join(', ')}]`, maxLen);
  }
  // Object
  const entries = Object.entries(v).filter(
    ([, ev]) => ev !== null && ev !== undefined && ev !== '' && !(Array.isArray(ev) && ev.length === 0)
  );
  if (entries.length === 0) return '{}';
  // Unwrap single-key $-prefixed BSON/JSON wrapper objects like {"$date":"..."}, {"$oid":"..."}
  if (entries.length === 1 && entries[0][0].startsWith('$') && (entries[0][1] === null || typeof entries[0][1] !== 'object')) {
    return sanitizeTableCell(entries[0][1], maxLen);
  }
  if (depth >= 2) return `{${entries.length} keys}`;
  const parts = [];
  let len = 2;
  for (const [k, ev] of entries) {
    const sub = summarizeNestedValue(ev, Math.min(48, maxLen), depth + 1);
    const pair = `${k}:${sub}`;
    if (parts.length > 0 && len + pair.length + 1 > maxLen) {
      parts.push(`+${entries.length - parts.length}`);
      break;
    }
    parts.push(pair);
    len += pair.length + 1;
  }
  return sanitizeTableCell(`{${parts.join(',')}}`, maxLen);
}

function isObjectRecordArray(arr) {
  if (!Array.isArray(arr) || arr.length < 4) return false;
  let objCount = 0;
  for (const item of arr) {
    if (item && typeof item === 'object' && !Array.isArray(item)) objCount++;
  }
  return objCount / arr.length >= 0.8;
}

function formatRichArrayAsTable(arr, label = 'JSON array', opts = {}) {
  const keyOrder = [];
  const keySet = new Set();
  for (const item of arr) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    for (const k of Object.keys(item)) {
      if (!keySet.has(k)) {
        keySet.add(k);
        keyOrder.push(k);
      }
    }
  }
  if (keyOrder.length < 1) return null;

  const constParts = [];
  const emptyCols = [];
  const activeKeys = [];
  for (const k of keyOrder) {
    let allEmpty = true;
    let firstPrim;
    let allSamePrim = true;
    for (let i = 0; i < arr.length; i++) {
      const v = arr[i]?.[k];
      const isEmpty = v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0);
      if (!isEmpty) allEmpty = false;
      const isPrim = v === null || (typeof v !== 'object' && v !== undefined);
      if (i === 0) {
        if (isPrim) firstPrim = v;
        else allSamePrim = false;
      } else if (allSamePrim) {
        if (!isPrim || v !== firstPrim) allSamePrim = false;
      }
    }
    if (allEmpty) {
      emptyCols.push(k);
      continue;
    }
    if (allSamePrim && firstPrim !== undefined) {
      const valStr = firstPrim === null ? 'null' : firstPrim === '' ? '""' : sanitizeTableCell(firstPrim, 120);
      if (valStr.length <= 120) {
        constParts.push(`${k}=${valStr}`);
        continue;
      }
    }
    activeKeys.push(k);
  }
  if (activeKeys.length === 0) return null;

  const maxCellLen = opts.generous
    ? activeKeys.length <= 8 ? 260 : activeKeys.length <= 14 ? 140 : 80
    : activeKeys.length <= 8 ? 140 : activeKeys.length <= 14 ? 84 : 52;
  const notes = [];
  if (constParts.length) notes.push(`const: ${constParts.slice(0, 8).join(', ')}${constParts.length > 8 ? ` (+${constParts.length - 8})` : ''}`);
  if (emptyCols.length) notes.push(`empty: ${emptyCols.length <= 4 ? emptyCols.join(', ') : `${emptyCols.length} cols`}`);
  const noteStr = notes.length ? ` | ${notes.join(' | ')}` : '';

  const header = `[${label} -> TSV: ${arr.length} rows${noteStr}]\n${activeKeys.join('\t')}`;
  const rows = arr.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return sanitizeTableCell(JSON.stringify(item), 160);
    return activeKeys.map((k) => summarizeNestedValue(item[k], maxCellLen, 0)).join('\t');
  });
  return `${header}\n${rows.join('\n')}`;
}

function pruneLargeJsonNode(node, depth = 0) {
  if (node === null || typeof node !== 'object') {
    if (typeof node === 'string' && node.length > 220) {
      const keep = safePrefixEnd(node, 180);
      return `${node.slice(0, keep)}…(+${node.length - keep}B)`;
    }
    return node;
  }
  if (depth >= 5) {
    return Array.isArray(node) ? `[${node.length} items]` : `{${Object.keys(node).length} keys}`;
  }
  if (Array.isArray(node)) {
    if (node.length <= 10) return node.map((x) => pruneLargeJsonNode(x, depth + 1));
    return [
      ...node.slice(0, 6).map((x) => pruneLargeJsonNode(x, depth + 1)),
      `... (+${node.length - 8} middle items omitted)`,
      ...node.slice(-2).map((x) => pruneLargeJsonNode(x, depth + 1))
    ];
  }
  const out = {};
  const entries = Object.entries(node);
  const lim = entries.length > 40 ? 30 : entries.length;
  for (let i = 0; i < lim; i++) {
    const [k, v] = entries[i];
    out[k] = pruneLargeJsonNode(v, depth + 1);
  }
  if (entries.length > lim) out['...'] = `(+${entries.length - lim} more keys)`;
  return out;
}

/**
 * In `smart` mode, folds oversized JSON payloads (> budget) that did not qualify for lossless flat TSV:
 * - top-level object arrays or `{ meta, mainArray: [...] }` wrappers -> compact rich TSV
 * - oversized deeply nested objects -> pruned structural summary
 */
function tryFoldLargeJson(parsed, baselineLen) {
  if (isObjectRecordArray(parsed)) {
    const tbl = formatRichArrayAsTable(parsed, 'JSON array');
    if (tbl && tbl.length < baselineLen * 0.8) return tbl;
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const entries = Object.entries(parsed);
    let bestKey = '';
    let bestArr = null;
    let bestScore = 0;
    for (const [k, v] of entries) {
      if (isObjectRecordArray(v)) {
        const approxLen = JSON.stringify(v).length;
        if (approxLen > bestScore) {
          bestScore = approxLen;
          bestKey = k;
          bestArr = v;
        }
      }
    }
    if (bestArr && bestScore >= baselineLen * 0.5) {
      const tbl = formatRichArrayAsTable(bestArr, `JSON.${bestKey}`);
      if (tbl) {
        const meta = {};
        for (const [k, v] of entries) {
          if (k !== bestKey) meta[k] = v;
        }
        const metaStr = Object.keys(meta).length ? JSON.stringify(pruneLargeJsonNode(meta, 1)) + '\n' : '';
        const out = metaStr + tbl;
        if (out.length < baselineLen * 0.8) return out;
      }
    }
    const pruned = `[JSON object -> summary: ${Object.keys(parsed).length} keys]\n` + compactJsonSmart(pruneLargeJsonNode(parsed, 0), 0);
    if (pruned.length < baselineLen * 0.75) return pruned;
  }
  return null;
}

// Tables and summaries use parsed values. Require an exact round trip of the entire
// source (including wrapper metadata) before trusting any row or nested array.
function canTabulateJson(parsed, compact) {
  // Copying metadata by assignment can silently drop this key. Avoid decoding
  // control escapes or lone surrogates into TSV. Rich cells can summarize LF,
  // but a multiline key would split the header itself.
  if (compact.includes('"__proto__":') || /[\x80-\x9f]/.test(compact)) return false;
  let stringEnd = -1;
  for (let i = compact.indexOf('\\'); i !== -1; i = compact.indexOf('\\', i + 2)) {
    const escape = compact[i + 1];
    if ('bftu'.includes(escape)) return false;
    if (escape === 'r') {
      // Allow CRLF inside values (e.g. GitHub/Windows text), never lone CR or keys.
      if (compact[i + 2] !== '\\' || compact[i + 3] !== 'n') return false;
      if (i > stringEnd) {
        stringEnd = jsonStringEnd(compact, i + 1);
        if (compact[stringEnd + 1] === ':') return false;
      }
      i += 2;
    } else if (escape === 'n' && i > stringEnd) {
      stringEnd = jsonStringEnd(compact, i + 1);
      if (compact[stringEnd + 1] === ':') return false;
    }
  }
  try {
    return JSON.stringify(parsed) === compact;
  } catch {
    // Deeply nested JSON may parse successfully but exceed the serializer's stack.
    return false;
  }
}

const PRIMARY_URL_KEYS = new Set([
  'url', 'htmlurl', 'weburl', 'cloneurl', 'sshurl', 'giturl', 'httpurltorepo',
  'sshurltorepo', 'downloadurl', 'browserdownloadurl', 'avatarurl', 'iconurl',
  'logourl', 'imageurl', 'homepageurl', 'docsurl', 'redirecturl', 'callbackurl',
  'webhookurl', 'baseurl', 'apiurl', 'endpointurl', 'nexturl', 'prevurl',
  'previousurl', 'selfurl', 'siteurl', 'sourceurl', 'targeturl', 'repositoryurl',
  'repourl', 'permalinkurl', 'self', 'href'
]);
const API_URL_KEY_RE = /(?:_url|Url|_uri|Uri|_href|Href)$/;
const HTTP_ORIGIN_RE = /^(https?:\/\/[^/\s?#]+)/i;

/**
 * SMART (backed by raw recall cache): Vendor-neutral API JSON bloat stripper keeping valid
 * JSON and all primary fields intact:
 * - Kubernetes `metadata.managedFields` arrays (CNCF standard)
 * - Generic HATEOAS/REST `*_url`/`*Url`/`*_uri`/`*_href` link packs (>=4 secondary URL keys
 *   sharing a dominant `https://host` origin on the same object — works for GitHub, GitHub
 *   Enterprise, GitLab, Bitbucket, Gitea, Jira, GCP/Azure/AWS, etc.)
 */
function stripJsonApiBloat(node, depth = 0, stats = { stripped: 0 }) {
  if (!node || typeof node !== 'object' || depth > 8) return node;
  if (Array.isArray(node)) {
    let anyChanged = false;
    const mapped = node.map((item) => {
      const next = stripJsonApiBloat(item, depth + 1, stats);
      if (next !== item) anyChanged = true;
      return next;
    });
    return anyChanged ? mapped : node;
  }

  const keys = Object.keys(node);
  // Structurally detect secondary REST/HATEOAS URL pack (>=4 non-primary URL fields sharing an origin)
  let bloatKeys = null;
  if (keys.length >= 6) {
    const byOrigin = new Map();
    for (const k of keys) {
      if (!API_URL_KEY_RE.test(k)) continue;
      if (PRIMARY_URL_KEYS.has(k.toLowerCase().replace(/[^a-z0-9]/g, ''))) continue;
      const v = node[k];
      if (typeof v !== 'string') continue;
      const om = v.match(HTTP_ORIGIN_RE);
      if (!om) continue;
      const origin = om[1].toLowerCase();
      let list = byOrigin.get(origin);
      if (!list) {
        list = [];
        byOrigin.set(origin, list);
      }
      list.push(k);
    }
    let domList = null;
    for (const list of byOrigin.values()) {
      if (list.length >= 4 && (!domList || list.length > domList.length)) domList = list;
    }
    if (domList) {
      bloatKeys = new Set(domList);
      if (typeof node.gravatar_id === 'string' && node.gravatar_id === '') bloatKeys.add('gravatar_id');
      if (typeof node.node_id === 'string' && node.node_id.length >= 8) bloatKeys.add('node_id');
    }
  }

  // Detect Kubernetes metadata.managedFields array
  const hasK8sMeta =
    Array.isArray(node.managedFields) &&
    node.managedFields.length >= 1 &&
    ('name' in node || 'namespace' in node || 'uid' in node || 'resourceVersion' in node);

  let changed = Boolean(bloatKeys || hasK8sMeta);
  const out = {};
  for (const k of keys) {
    if (bloatKeys && bloatKeys.has(k)) {
      stats.stripped++;
      continue;
    }
    if (hasK8sMeta && k === 'managedFields') {
      out.managedFields = `[omitted managedFields: ${node.managedFields.length} entries]`;
      stats.stripped += node.managedFields.length;
      continue;
    }
    const v = node[k];
    const next = stripJsonApiBloat(v, depth + 1, stats);
    if (next !== v) changed = true;
    out[k] = next;
  }
  if (bloatKeys) out._omitted_urls = bloatKeys.size;
  return changed ? out : node;
}

export function tryCompactJsonBlock(str, mode = 'lossless', allow = () => true, opts = {}) {
  const canTable = mode === 'smart' && allow('json-table');
  const canBloat = mode === 'smart' && allow('json-bloat');
  const canCompact = allow('json-compact');
  if (!canTable && !canBloat && !canCompact && !opts.keepOriginal) return null;
  const t = str.trim();
  const isJsonShape = (t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'));
  const hasNewline = t.includes('\n');
  const eligible = hasNewline ? t.length >= 140 : (canTable || canBloat) && t.length >= 240;
  if (!isJsonShape || (!eligible && !opts.keepOriginal)) return null;

  let parsed;
  try {
    parsed = JSON.parse(str);
  } catch {
    return null;
  }
  const original = opts.keepOriginal ? { text: str, kind: null } : null;
  if (!eligible || (!canTable && !canBloat && !canCompact)) return original;
  const compact = stripJsonWhitespace(t);

  // Optional smart API bloat stripping (Kubernetes managedFields / GitHub REST *_url packs)
  let workParsed = parsed;
  let workCompact = compact;
  let bloatStripped = false;
  if (canBloat && compact.length >= 800 && canTabulateJson(parsed, compact)) {
    const bloatStats = { stripped: 0 };
    const cleaned = stripJsonApiBloat(parsed, 0, bloatStats);
    if (bloatStats.stripped > 0 && cleaned !== parsed) {
      const cleanedJson = JSON.stringify(cleaned);
      if (compact.length - cleanedJson.length >= 200 && cleanedJson.length <= compact.length * 0.85) {
        workParsed = cleaned;
        workCompact = cleanedJson;
        bloatStripped = true;
      }
    }
  }

  if (canTable && (bloatStripped || canTabulateJson(parsed, compact))) {
    const baseline = workCompact.length;
    const table = tryFormatJsonAsTable(workParsed, baseline);
    if (table) return { text: table, kind: 'json-table', bloatStripped };
    const budget = Number(opts?.maxChars) || 24000;
    const largeThreshold = Math.max(16000, Math.floor(budget * 0.85));
    if (baseline > largeThreshold) {
      const folded = tryFoldLargeJson(workParsed, baseline);
      if (folded) return { text: folded, kind: 'json-table', bloatStripped };
    } else if (baseline >= 1500 && isObjectRecordArray(workParsed)) {
      const rich = formatRichArrayAsTable(workParsed, 'JSON array', { generous: true });
      if (rich && rich.length < baseline * 0.78) return { text: rich, kind: 'json-table', bloatStripped };
    }
  }
  if (bloatStripped) {
    return { text: workCompact, kind: 'json-bloat', bloatStripped: true };
  }
  if (hasNewline && canCompact && compact.length < t.length * 0.94 && t.length - compact.length >= 40) {
    return { text: compact, kind: 'json-compact' };
  }
  return original;
}

// Consume a complete top-level block once, even if it turns out not to be worth
// compacting. Trying every possible closing line is costly and can turn a child
// array into TSV inside an otherwise intact (and now invalid) JSON document.
function embeddedJsonEnd(lines, start) {
  let depth = 0;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    for (let j = 0; j < line.length; j++) {
      const c = line[j];
      if (c === '"') j = jsonStringEnd(line, j);
      else if (c === '{' || c === '[') depth++;
      else if (c === '}' || c === ']') {
        if (--depth === 0) return { end: i, complete: !line.slice(j + 1).trim() };
      }
    }
  }
  return { end: lines.length - 1, complete: false };
}

/** Process complete blocks first, then fold adjacent records as JSONL. */
export function compactEmbeddedJsonBlocks(text, mode = 'lossless', allow = () => true) {
  const embAllow = (r) => (r === 'json-compact' ? allow('embedded-json') : allow(r));
  const lines = text.split('\n');
  const out = [];
  const protectedJson = [];
  const rules = new Set();
  let records = [];

  // Protect structured output too: text dedup and padding rules can merge
  // distinct TSV cells (e.g. "a b" and "a   b") or rewrite exact JSON tokens.
  function emitBlock(block) {
    protectedJson.push(block);
    out.push(block);
  }
  function flushRecords() {
    if (!records.length) return;
    if (allow('json-compact')) records = compactNdjsonLines(records, rules);
    if (mode === 'smart' && allow('ndjson-table')) records = foldNdjsonTables(records, rules).lines;
    emitBlock(records.join('\n'));
    records = [];
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!/^(?:\{\s*(?:"|\}|$)|\[\s*(?:[\[{"\]0-9-]|true|false|null|$))/.test(line.trim())) {
      flushRecords();
      out.push(line);
      continue;
    }
    // A line ending with '}' can still be just the first line of a wrapper.
    const { end, complete } = embeddedJsonEnd(lines, i);
    const candidate = end === i ? line : lines.slice(i, end + 1).join('\n');
    const enabled = end - i <= 2000 ? embAllow : () => false;
    i = end;
    const result = complete && tryCompactJsonBlock(candidate, mode, enabled, { keepOriginal: true });
    if (result?.kind) rules.add(result.kind === 'json-table' ? 'json-table' : 'embedded-json');
    if (result && isJsonRecord(result.text) && !result.text.includes('\n')) {
      records.push(result.text);
    } else {
      flushRecords();
      if (result) emitBlock(result.text);
      else out.push(candidate);
    }
  }
  flushRecords();
  const changed = rules.size > 0;
  const usedTable = rules.has('json-table') || rules.has('ndjson-table');
  return { text: changed ? out.join('\n') : text, changed, usedTable, protectedJson, rules };
}

/**
 * ASCII / Unicode Box Tables (`psql` `+---+---+`, `mysql`, `sqlite3 -box` `┌───┬───┐`, `tabulate`/`rich`)
 * & Fixed-Width Underlined CLI Tables (PowerShell `Format-Table`, `tasklist`, `winget`, `dotnet list package`).
 *   - strict: compacts horizontal cell padding & border widths 100% losslessly on bordered tables
 *   - smart:  converts >=6-row bordered or underlined tables into compact TSV
 */
export function foldAsciiTables(lines, rules, mode = 'smart') {
  const BORDER_RE = /^\s*[+┌┬├┼└┴╒╓╔╞╟╠╘╙╚][-═─+┬┼┴╦╬╩╤╪╧]{3,}[+┐┤┘╕╖╗╡╢╣╛╜╝]\s*$/;
  const BOX_ROW_RE = /^\s*([|│║])(.+)\1\s*$/;
  const UNDERLINE_RE = /^(\s*)([-=]{2,})((?:\s+[-=]{2,}){2,})\s*$/;

  const splitBoxCells = (line) => {
    const m = line.match(BOX_ROW_RE);
    if (!m) return null;
    const sep = m[1];
    const cells = m[2].split(sep).map((c) => c.trim());
    return cells.length >= 2 ? { sep, cells } : null;
  };

  let changed = false;
  let usedSmartTsv = false;
  const out = [];

  for (let i = 0; i < lines.length; ) {
    // 1. Bordered ASCII / Unicode box table starting with a top border
    if (BORDER_RE.test(lines[i])) {
      let j = i;
      let borderCount = 0;
      const rows = [];
      let colCount = -1;
      let validBox = true;

      while (j < lines.length) {
        if (BORDER_RE.test(lines[j])) {
          borderCount++;
          j++;
          continue;
        }
        const parsed = splitBoxCells(lines[j]);
        if (!parsed) break;
        if (colCount === -1) colCount = parsed.cells.length;
        else if (parsed.cells.length !== colCount) {
          validBox = false;
          break;
        }
        rows.push(parsed.cells);
        j++;
      }

      if (validBox && borderCount >= 2 && rows.length >= 2 && colCount >= 2) {
        if (mode === 'smart' && rows.length >= 7) {
          const headers = rows[0];
          const dataRows = rows.slice(1);
          out.push(`[Table: ${dataRows.length} rows | columns: ${headers.join('\t')}]`);
          for (const r of dataRows) out.push(r.join('\t'));
          // Drop redundant trailing SQL row-count footer (`12 rows in set (0.01 sec)` / `(12 rows)`)
          // immediately below the converted table when the count matches (preserves multi-statement tables).
          if (j < lines.length) {
            const fm = lines[j].match(/^\s*\(?(\d+)\s+rows?(?:\s+in\s+set)?(?:\s*\(\d+\.\d+\s*sec\))?\)?\s*$/i);
            if (fm && Number(fm[1]) === dataRows.length) j++;
          }
          rules.add('ascii-table');
          changed = true;
          usedSmartTsv = true;
          i = j;
          continue;
        }
        // Strict mode (or small <6 data-row table): trim cell padding & compact borders losslessly
        let emittedChange = false;
        for (let k = i; k < j; k++) {
          if (BORDER_RE.test(lines[k])) {
            const compactBorder = lines[k].trim().replace(/[-═─]{4,}/g, (s) => s[0].repeat(3));
            if (compactBorder !== lines[k]) emittedChange = true;
            out.push(compactBorder);
          } else {
            const p = splitBoxCells(lines[k]);
            const compactRow = `${p.sep} ${p.cells.join(` ${p.sep} `)} ${p.sep}`;
            if (compactRow !== lines[k]) emittedChange = true;
            out.push(compactRow);
          }
        }
        if (emittedChange) {
          rules.add('ascii-table');
          changed = true;
        }
        i = j;
        continue;
      }
    }

    // 2. Fixed-width underlined CLI tables in smart mode (PowerShell Format-Table, tasklist, winget)
    if (
      mode === 'smart' &&
      i + 7 < lines.length &&
      lines[i].trim().length > 0 &&
      !BORDER_RE.test(lines[i]) &&
      UNDERLINE_RE.test(lines[i + 1])
    ) {
      const hdrLine = lines[i];
      const ulLine = lines[i + 1];
      const spans = [];
      const spanRe = /[-=]{2,}/g;
      let sm;
      while ((sm = spanRe.exec(ulLine)) !== null) {
        spans.push({ start: sm.index, end: sm.index + sm[0].length });
      }
      if (spans.length >= 3 && spans.filter((s) => s.end - s.start >= 3).length >= 2) {
        let j = i + 2;
        while (j < lines.length && lines[j].trim().length > 0 && !BORDER_RE.test(lines[j]) && !UNDERLINE_RE.test(lines[j])) {
          // Stop if line looks like a section title (`Windows IP Configuration` or `key : val`)
          if (/^\s*[A-Za-z0-9_()/# -]+(?:\.\s*){3,}:/.test(lines[j]) || /:$/.test(lines[j].trim())) break;
          j++;
        }
        const dataLines = lines.slice(i + 2, j);
        if (dataLines.length >= 6) {
          const allTableLines = [hdrLine, ulLine, ...dataLines];
          // Find vertical whitespace gutter positions between consecutive underline spans
          const splitPoints = [];
          let guttersOk = true;
          for (let c = 0; c < spans.length - 1; c++) {
            const searchFrom = spans[c].end;
            const searchTo = spans[c + 1].start;
            let foundGutter = -1;
            // Search inside [spans[c].start + 1 .. spans[c+1].end - 1] for a column index where EVERY line has a space
            const lo = Math.max(1, searchFrom - 3);
            const hi = Math.min(ulLine.length - 1, searchTo + 3);
            for (let pos = searchFrom; pos < searchTo; pos++) {
              if (allTableLines.every((tl) => pos >= tl.length || tl[pos] === ' ')) {
                foundGutter = pos;
                break;
              }
            }
            if (foundGutter === -1) {
              for (let pos = lo; pos <= hi; pos++) {
                if (allTableLines.every((tl) => pos >= tl.length || tl[pos] === ' ')) {
                  foundGutter = pos;
                  break;
                }
              }
            }
            if (foundGutter === -1) {
              guttersOk = false;
              break;
            }
            splitPoints.push(foundGutter);
          }

          if (guttersOk && splitPoints.length === spans.length - 1) {
            const sliceRow = (str) => {
              const cells = [];
              let prev = 0;
              for (const sp of splitPoints) {
                cells.push(str.slice(prev, sp).trim());
                prev = sp;
              }
              cells.push(str.slice(prev).trim());
              return cells;
            };
            const headers = sliceRow(hdrLine);
            if (headers.every((h) => h.length > 0)) {
              out.push(`[Table: ${dataLines.length} rows | columns: ${headers.join('\t')}]`);
              for (const dl of dataLines) {
                out.push(sliceRow(dl).join('\t'));
              }
              rules.add('ascii-table');
              changed = true;
              usedSmartTsv = true;
              i = j;
              continue;
            }
          }
        }
      }
    }

    out.push(lines[i++]);
  }

  return { lines: changed ? out : lines, changed, usedSmartTsv };
}

/**
 * STRICT (100% lossless): Compresses whitespace-aligned CLI tables with an UPPERCASE header row
 * (`kubectl get pods/nodes/svc`, `top`, `docker ps`, `df -h`, `lsof`, `ss`, `netstat`, `helm list`)
 * by hoisting constant columns (`const:`) and dominant >=75% default columns (`default:`, marked `·` in rows).
 * Anomalous rows (e.g. CrashLoopBackOff pods) show their differing values verbatim.
 */
export function foldSpaceTables(lines, rules) {
  if (lines.length < 7) return { lines, changed: false };
  const HDR_TOKEN_RE = /^(?:[A-Z%][A-Z0-9_%+./-]{0,18})$/;
  const SKIP_HDR_RE = /^\[(?:table|csv-dict|tsv-dict|iso-log|logcat|JSON|NDJSON)/;
  const out = [];
  let changed = false;

  for (let i = 0; i < lines.length; ) {
    const hdrLine = lines[i];
    if (SKIP_HDR_RE.test(hdrLine) || hdrLine.includes('\t')) {
      out.push(lines[i++]);
      continue;
    }
    const trimmedHdr = hdrLine.trim();
    const cols = trimmedHdr ? trimmedHdr.split(/\s+/) : [];
    const colCount = cols.length;
    if (colCount >= 4 && colCount <= 16 && cols.every((c) => HDR_TOKEN_RE.test(c) && /[A-Z]/.test(c))) {
      // Collect contiguous data rows with matching token count
      let j = i + 1;
      const rows = [];
      while (j < lines.length) {
        const dl = lines[j];
        if (!dl || !dl.trim() || SKIP_HDR_RE.test(dl)) break;
        const cells = dl.trim().split(/\s+/);
        if (cells.length !== colCount) break;
        rows.push(cells);
        j++;
      }
      if (rows.length >= 6) {
        const constParts = [];
        const defaultParts = [];
        const defaultCols = [];
        const keepCols = [];
        for (let c = 0; c < colCount; c++) {
          const freq = new Map();
          for (const r of rows) freq.set(r[c], (freq.get(r[c]) || 0) + 1);
          let bestVal = '';
          let bestCnt = 0;
          for (const [v, cnt] of freq.entries()) {
            if (cnt > bestCnt) {
              bestVal = v;
              bestCnt = cnt;
            }
          }
          if (bestCnt === rows.length && bestVal.length <= 40) {
            constParts.push(`${cols[c]}=${bestVal}`);
          } else if (bestCnt >= Math.ceil(rows.length * 0.75) && bestCnt >= 5 && bestVal.length <= 40) {
            defaultCols.push({ c, name: cols[c], val: bestVal });
            defaultParts.push(`${cols[c]}=${bestVal}`);
          } else {
            keepCols.push(c);
          }
        }
        if ((constParts.length > 0 || defaultParts.length > 0) && keepCols.length >= 1) {
          const notes = [];
          if (constParts.length) notes.push(`const: ${constParts.join(', ')}`);
          if (defaultParts.length) notes.push(`default: ${defaultParts.join(', ')}`);
          const marker = `[table: ${rows.length} rows | ${notes.join(' | ')}]`;
          const headerRow = keepCols.map((c) => cols[c]).join('\t');
          const bodyRows = rows.map((r) => {
            const base = keepCols.map((c) => r[c]).join('\t');
            if (!defaultCols.length) return base;
            const diffs = [];
            for (const d of defaultCols) {
              if (r[d.c] !== d.val) diffs.push(`${d.name}=${r[d.c]}`);
            }
            return diffs.length ? `${base}\t! ${diffs.join(' ')}` : base;
          });
          let rawLen = hdrLine.length + 1;
          for (let k = i + 1; k < j; k++) rawLen += lines[k].length + 1;
          const block = [marker, headerRow, ...bodyRows];
          const newLen = block.reduce((s, l) => s + l.length + 1, 0);
          if (newLen < rawLen * 0.85 && rawLen - newLen >= 100) {
            rules.add('ascii-table');
            changed = true;
            out.push(...block);
            i = j;
            continue;
          }
        }
      }
    }
    out.push(lines[i++]);
  }
  return { lines: changed ? out : lines, changed };
}

/**
 * STRICT (100% reversible): Compresses structured diagnostic records across ecosystems
 * (Rust `Debug`, Kotlin/Python `dataclass`, Java `toString`, Android `dumpsys`):
 *  1) Hoists repeated `MM-DD` date inside indented `Local log:` / `Event log:` blocks
 *  2) Folds runs of >=6 homogeneous `StructName(k1=v1, k2=v2, ...)` records
 *     into lossless TSV while hoisting constant columns into the header (`const: ...`).
 */
export function foldStructRecords(lines, rules) {
  if (lines.length < 8) return lines;

  const LOCAL_LOG_HDR_RE = /^\s*(?:Local log|Recent events|Event log):\s*$/i;
  const LOCAL_LOG_LINE_RE = /^(\s+)(\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2}\.\d{3}\s+.*)$/;
  const STRUCT_KV_RE = /^([ \t]*)([A-Za-z][A-Za-z0-9_.-]{1,32})\(([^()\n]{16,})\)\s*$/;

  function parseStructKv(line) {
    if (line.length < 24 || line.length > 1200 || line.indexOf('(') === -1 || line.indexOf('=') === -1) {
      return null;
    }
    const m = line.match(STRUCT_KV_RE);
    if (!m) return null;
    const parts = m[3].split(/,\s+/);
    if (parts.length < 3) return null;
    const keys = [];
    const vals = [];
    for (let i = 0; i < parts.length; i++) {
      const eq = parts[i].indexOf('=');
      if (eq <= 0) return null;
      const k = parts[i].slice(0, eq).trim();
      const v = parts[i].slice(eq + 1).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(k) || v.includes('\t')) return null;
      keys.push(k);
      vals.push(v);
    }
    return { indent: m[1], name: m[2], schema: `${m[1]}|${m[2]}|${keys.join(',')}`, keys, vals };
  }

  const out = [];
  let changed = false;
  let i = 0;

  while (i < lines.length) {
    // 1. Indented `Local log:` date hoisting (O(1) pre-check before regex for huge/hostile lines)
    if (lines[i].length <= 64 && lines[i].indexOf(':') !== -1 && LOCAL_LOG_HDR_RE.test(lines[i])) {
      out.push(lines[i]);
      const baseIndent = lines[i].length - lines[i].trimStart().length;
      let j = i + 1;
      const block = [];
      const dateCounts = new Map();
      while (j < lines.length) {
        const l = lines[j];
        if (!l.trim()) break;
        const ind = l.length - l.trimStart().length;
        if (ind <= baseIndent) break;
        const lm = l.match(LOCAL_LOG_LINE_RE);
        if (!lm) break;
        dateCounts.set(lm[2], (dateCounts.get(lm[2]) || 0) + 1);
        block.push(lm);
        j++;
      }
      if (block.length >= 6) {
        let bestDate = '';
        let bestCnt = 0;
        for (const [d, c] of dateCounts.entries()) {
          if (c > bestCnt) {
            bestDate = d;
            bestCnt = c;
          }
        }
        if (bestCnt >= 6 && bestCnt >= block.length * 0.8) {
          out.push(`${block[0][1]}[local-log date=${bestDate}]`);
          for (let k = 0; k < block.length; k++) {
            const lm = block[k];
            out.push(lm[2] === bestDate ? `${lm[1]}${lm[3]}` : lines[i + 1 + k]);
          }
          changed = true;
          i = j;
          continue;
        }
      }
      i++;
      continue;
    }

    // 2. Homogeneous `StructName(k1=v1, k2=v2, ...)` runs -> lossless TSV + hoisted constant columns
    const first = parseStructKv(lines[i]);
    if (first) {
      const run = [first];
      let j = i + 1;
      while (j < lines.length) {
        const next = parseStructKv(lines[j]);
        if (!next || next.schema !== first.schema) break;
        run.push(next);
        j++;
      }
      if (run.length >= 6) {
        const colCount = first.keys.length;
        const constPairs = [];
        const varIdx = [];
        for (let c = 0; c < colCount; c++) {
          const v0 = run[0].vals[c];
          let allSame = true;
          for (let r = 1; r < run.length; r++) {
            if (run[r].vals[c] !== v0) {
              allSame = false;
              break;
            }
          }
          if (allSame) constPairs.push(`${first.keys[c]}=${v0}`);
          else varIdx.push(c);
        }
        if (varIdx.length >= 1) {
          const ind = first.indent;
          const constNote = constPairs.length ? `, const: ${constPairs.join(' ')}` : '';
          const hdr = `${ind}[records ${first.name} (${run.length} rows${constNote})]`;
          const cols = `${ind}${varIdx.map((c) => first.keys[c]).join('\t')}`;
          const rows = run.map((r) => `${ind}${varIdx.map((c) => r.vals[c]).join('\t')}`);
          let rawLen = 0;
          for (let k = i; k < j; k++) rawLen += lines[k].length + 1;
          let newLen = hdr.length + 1 + cols.length + 1;
          for (let k = 0; k < rows.length; k++) newLen += rows[k].length + 1;
          if (rawLen - newLen >= 120 && newLen <= rawLen * 0.85) {
            out.push(hdr, cols, ...rows);
            changed = true;
            i = j;
            continue;
          }
        }
      }
    }

    out.push(lines[i]);
    i++;
  }

  if (changed) rules.add('struct-table');
  return out;
}

/**
 * SMART (perceptually lossless, backed by raw recall cache):
 * Converts >=6 consecutive homogeneous single-line XML elements into compact TSV tables.
 * Handles both self-closing (`<band_ieq frequency="47" target="150"/>`) and leaf text (`<string name="k">v</string>`).
 */
export function foldXmlTables(lines, rules) {
  const SELF_RE = /^\s*<([A-Za-z_][\w:.-]*)\s+([^<>]+?)\s*\/>\s*$/;
  const LEAF_RE = /^\s*<([A-Za-z_][\w:.-]*)\s+([^<>]+?)>([^<>]*)<\/\1>\s*$/;
  const ATTR_RE = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

  const parseXmlLine = (line) => {
    if (!line.includes('<') || !line.includes('=')) return null;
    let m = line.match(SELF_RE);
    let kind = 'self';
    let textVal = null;
    if (!m) {
      m = line.match(LEAF_RE);
      if (!m) return null;
      kind = 'leaf';
      textVal = m[3];
      if (textVal.includes('\t') || textVal.length > 120) return null;
    }
    const tag = m[1];
    const attrStr = m[2];
    const keys = [];
    const vals = [];
    ATTR_RE.lastIndex = 0;
    let am;
    let consumed = 0;
    while ((am = ATTR_RE.exec(attrStr)) !== null) {
      const val = am[2] !== undefined ? am[2] : am[3];
      if (val.includes('\t') || val.includes('\n') || val.length > 120) return null;
      keys.push(am[1]);
      vals.push(val);
      consumed += am[0].length;
    }
    if (!keys.length || consumed < attrStr.replace(/\s+/g, '').length) return null;
    if (kind === 'leaf') {
      keys.push('#text');
      vals.push(textVal);
    }
    return { tag, kind, keys, keySig: `${kind}:${tag}:${keys.join('\0')}`, vals };
  };

  const out = [];
  let folded = false;
  for (let i = 0; i < lines.length; ) {
    const p0 = parseXmlLine(lines[i]);
    if (p0) {
      const run = [p0];
      let j = i + 1;
      while (j < lines.length) {
        const pj = parseXmlLine(lines[j]);
        if (!pj || pj.keySig !== p0.keySig) break;
        run.push(pj);
        j++;
      }
      if (run.length >= 6) {
        const origLen = lines.slice(i, j).join('\n').length;
        const label = p0.kind === 'self' ? `<${p0.tag}/>` : `<${p0.tag}>`;
        const tblLines = [
          `[XML ${label} -> TSV: ${run.length} rows]`,
          p0.keys.join('\t'),
          ...run.map((r) => r.vals.join('\t'))
        ];
        const tblLen = tblLines.join('\n').length;
        if (tblLen < origLen * 0.82) {
          rules.add('xml-table');
          folded = true;
          out.push(...tblLines);
          i = j;
          continue;
        }
      }
      for (let k = i; k < j; k++) out.push(lines[k]);
      i = j;
    } else {
      out.push(lines[i++]);
    }
  }
  return { lines: out, folded };
}

function isJsonRecord(line) {
  return line?.startsWith('{') && line.endsWith('}');
}

/**
 * STRICT (100% reversible, valid JSONL preserved): Minifies contiguous runs (>=6 lines)
 * of padded JSON objects (`"s":"I",  "c":"CONTROL",   `) without rewriting their tokens.
 */
export function compactNdjsonLines(lines, rules) {
  if (lines.length < 6) return lines;
  const out = [];
  let changed = false;
  for (let i = 0; i < lines.length; ) {
    if (isJsonRecord(lines[i])) {
      const minifiedRun = [];
      let rawLen = 0;
      let minLen = 0;
      let j = i;
      while (j < lines.length && isJsonRecord(lines[j])) {
        try {
          JSON.parse(lines[j]);
          const min = stripJsonWhitespace(lines[j]);
          minifiedRun.push(min);
          rawLen += lines[j].length;
          minLen += min.length;
          j++;
        } catch {
          break;
        }
      }
      if (minifiedRun.length >= 6 && rawLen - minLen >= 60) {
        changed = true;
        for (const line of minifiedRun) out.push(line);
      } else {
        for (let k = i; k < j; k++) out.push(lines[k]);
      }
      if (j === i) out.push(lines[i++]);
      else i = j;
    } else {
      out.push(lines[i++]);
    }
  }
  if (changed) rules.add('json-compact');
  return changed ? out : lines;
}

function isSemiHomogeneousFlatArray(arr) {
  if (!Array.isArray(arr) || arr.length < 8) return null;
  const keyOrder = [];
  const keyCounts = new Map();
  for (const item of arr) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    for (const k of Object.keys(item)) {
      if (!keyCounts.has(k)) {
        keyOrder.push(k);
        if (keyOrder.length > 24) return null;
      }
      keyCounts.set(k, (keyCounts.get(k) || 0) + 1);
      const v = item[k];
      if (v !== null && typeof v === 'object') return null;
      if (typeof v === 'string' && (v.length > 400 || v.includes('\n') || v.includes('\t'))) return null;
    }
  }
  if (keyOrder.length < 2) return null;
  let coreKeys = 0;
  for (const cnt of keyCounts.values()) {
    if (cnt >= arr.length * 0.75) coreKeys++;
  }
  return coreKeys >= 2 ? keyOrder : null;
}

function hasCoreKeys(arr, minKeys = 2) {
  const keyCounts = new Map();
  for (const item of arr) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    for (const k of Object.keys(item)) {
      keyCounts.set(k, (keyCounts.get(k) || 0) + 1);
    }
  }
  let core = 0;
  for (const cnt of keyCounts.values()) {
    if (cnt >= arr.length * 0.75) core++;
  }
  return core >= minKeys;
}

export function foldNdjsonTables(lines, rules) {
  const out = [];
  let folded = false;
  for (let i = 0; i < lines.length; ) {
    if (isJsonRecord(lines[i])) {
      const parsedRun = [];
      let j = i;
      while (j < lines.length && isJsonRecord(lines[j])) {
        try {
          parsedRun.push(JSON.parse(lines[j]));
          j++;
        } catch {
          break;
        }
      }
      if (parsedRun.length >= 8 && parsedRun.every((row, k) => canTabulateJson(row, stripJsonWhitespace(lines[i + k])))) {
        const origLen = lines.slice(i, j).join('\n').length;
        let tbl = null;
        const flatKeys = isHomogeneousFlatArray(parsedRun) || isSemiHomogeneousFlatArray(parsedRun);
        if (flatKeys) {
          tbl = formatArrayAsTable(parsedRun, flatKeys, 'NDJSON');
        } else {
          tbl = formatUnifiedObjectArray(parsedRun, 'NDJSON', { baselineLen: origLen, minRows: 8 });
          if (!tbl && isObjectRecordArray(parsedRun) && hasCoreKeys(parsedRun, 2)) {
            tbl = formatRichArrayAsTable(parsedRun, 'NDJSON');
          }
        }
        if (tbl && tbl.length < origLen * 0.85) {
          rules.add('ndjson-table');
          folded = true;
          for (const line of tbl.split('\n')) out.push(line);
          i = j;
          continue;
        }
      }
      for (let k = i; k < j; k++) out.push(lines[k]);
      if (j === i) {
        out.push(lines[i]);
        i++;
      } else {
        i = j;
      }
    } else {
      out.push(lines[i++]);
    }
  }
  return { lines: out, folded };
}

/**
 * Websearch & Webfetch Markdown hygiene (`web-clean`):
 *  - Lossless (`lossless` + `smart`): trims wide Markdown table separator dashes (`|--------|:-----:|` -> `|---|:-:|`),
 *    strips empty search metadata placeholders (`Published: N/A`, `Author: N/A`, standalone `<br />`).
 *  - Smart (`smart` only): strips image/OG YAML frontmatter keys (keeping `title`/`description`) and folds
 *    long sidebar link lists (>=12 consecutive `* [Label](url)` nav items).
 */
const MD_TABLE_SEP_RE = /^\s*\|(?:\s*:?-{3,}:?\s*\|)+\s*$/;
const EMPTY_WEB_META_RE = /^(?:Published(?:\s+Date)?|Author|Favicon|Image|Subpages):\s*(?:N\/A|null|none|unknown)?\s*$/i;
const STANDALONE_BR_RE = /^\s*<br\s*\/?>\s*$/i;
const NAV_LINK_ITEM_RE = /^\s*(?:[-*+]|\d+\.)\s+\[[^\]\r\n]{1,80}\]\([^)\r\n]{1,200}\)\s*$/;
const FM_NOISE_KEY_RE = /^(?:image|og[_:-]\S+|twitter[_:-]\S+|thumbnail|banner|hero|icon|layout|permalink|slug):\s*/i;

export function foldWebMarkdown(lines, rules, mode = 'smart') {
  const out = [];
  let changed = false;
  let usedSmartFold = false;
  let i = 0;

  if (mode === 'smart' && lines[0] === '---') {
    let fmEnd = -1;
    for (let k = 1; k < Math.min(lines.length, 30); k++) {
      if (lines[k] === '---') {
        fmEnd = k;
        break;
      }
    }
    if (fmEnd > 1) {
      const keptFm = [];
      let strippedFm = false;
      for (let k = 1; k < fmEnd; k++) {
        if (FM_NOISE_KEY_RE.test(lines[k])) strippedFm = true;
        else keptFm.push(lines[k]);
      }
      if (strippedFm) {
        changed = true;
        if (keptFm.length > 0) out.push('---', ...keptFm, '---');
        i = fmEnd + 1;
      }
    }
  }

  while (i < lines.length) {
    const line = lines[i];

    if (EMPTY_WEB_META_RE.test(line) || STANDALONE_BR_RE.test(line)) {
      changed = true;
      i++;
      continue;
    }

    if (line.includes('---') && MD_TABLE_SEP_RE.test(line)) {
      const compactSep = line
        .trim()
        .replace(/:?-{3,}:?/g, (cell) => {
          const l = cell.startsWith(':');
          const r = cell.endsWith(':');
          if (l && r) return ':-:';
          if (l) return ':--';
          if (r) return '--:';
          return '---';
        })
        .replace(/\s*\|\s*/g, '|');
      if (compactSep.length < line.length) {
        out.push(compactSep);
        changed = true;
        i++;
        continue;
      }
    }

    if (mode === 'smart' && NAV_LINK_ITEM_RE.test(line)) {
      let j = i + 1;
      while (j < lines.length && NAV_LINK_ITEM_RE.test(lines[j])) j++;
      if (j - i >= 12) {
        out.push(lines[i], lines[i + 1], `  ... (${j - i - 3} navigation links omitted)`, lines[j - 1]);
        changed = true;
        usedSmartFold = true;
        i = j;
        continue;
      }
    }

    out.push(line);
    i++;
  }

  if (changed) rules.add('web-clean');
  return { lines: changed ? out : lines, changed, usedSmartFold };
}
