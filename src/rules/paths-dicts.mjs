/**
 * Category: paths_dicts (9 reversible dictionary & grouping rules). Pure zero-IO.
 */

import { safePrefixEnd } from './terminal.mjs';

/**
 * Conservative lower-bound estimate of `cl100k_base` BPE tokens for dictionary guards.
 * Prevents char-shrinking rules (`$P`, `$V1`, `$C1`, `[prefix ...]`) from expanding BPE tokens
 * when replacing long whitespace runs (`16 spaces` = 1 token) or short common English segments.
 */
function estimateMinBpeTokens(raw, { quoted = false } = {}) {
  let s = String(raw || '');
  if (!s) return 0;
  let quoteBonus = 0;
  if (quoted && s.length >= 2 && ((s[0] === '"' && s.at(-1) === '"') || (s[0] === "'" && s.at(-1) === "'"))) {
    s = s.slice(1, -1);
    // Opening quote often merges with `=`/`,`, closing quote merges with `\n`/`,` -> at most +1 net token.
    quoteBonus = 1;
  }
  let tokens = quoteBonus;
  let punct = 0;
  for (let i = 0; i < s.length; ) {
    const ch = s[i];
    if (ch === ' ' || ch === '\t') {
      let j = i + 1;
      while (j < s.length && (s[j] === ' ' || s[j] === '\t')) j++;
      // BPE merges up to 16-32 consecutive spaces into 1 token (and space+word often merges).
      if (j - i >= 2) tokens += Math.ceil((j - i) / 16);
      i = j;
      continue;
    }
    if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z')) {
      let j = i + 1;
      let camelSplits = 0;
      while (j < s.length && ((s[j] >= 'A' && s[j] <= 'Z') || (s[j] >= 'a' && s[j] <= 'z'))) {
        if (s[j] >= 'A' && s[j] <= 'Z' && s[j - 1] >= 'a' && s[j - 1] <= 'z') camelSplits++;
        j++;
      }
      // Common English words up to ~14 chars (`authentication`, `configuration`) are 1 BPE token.
      tokens += Math.max(1 + camelSplits, Math.ceil((j - i) / 14));
      i = j;
      continue;
    }
    if (ch >= '0' && ch <= '9') {
      let j = i + 1;
      while (j < s.length && s[j] >= '0' && s[j] <= '9') j++;
      tokens += Math.ceil((j - i) / 3);
      i = j;
      continue;
    }
    if (s[i + 1] === ch) {
      let j = i + 2;
      while (j < s.length && s[j] === ch) j++;
      tokens += Math.ceil((j - i) / 16);
      i = j;
      continue;
    }
    punct++;
    i++;
  }
  // Single separators (`-`, `_`, `.`, `/`) frequently merge with the following subword in BPE.
  tokens += Math.floor(punct / 2);
  return tokens;
}

/**
 * Finds up to two deep repeated directory prefixes (`$P` and `$P2`, absolute OR relative, POSIX, `file:///`, or Windows `\`)
 * and folds them reversibly with a legend line.
 */
export function foldRepeatedDeepPathPrefix(text, rules, allow = () => true, homeDir = "") {
  let cur = text;
  if (cur.startsWith('[') && /(?:^|\n)\[(?:~|\$P\d?) = [^\]]+\](?:\n|$)/.test(cur.slice(0, 1024))) return cur;
  const legends = [];

  // 1. $homeDir folding first (natural ~ notation; handles both POSIX `/` and Windows `\`)
  if (allow('home-prefix') && homeDir && homeDir.length > 6) {
    const homePosix = `${homeDir.replace(/\\/g, '/')}/`;
    const homeWin = homeDir.includes('\\') ? `${homeDir}\\` : '';
    let replacedHome = false;
    if (homeWin && cur.split(homeWin).length - 1 >= 4) {
      cur = cur.split(homeWin).join('~\\');
      replacedHome = true;
    }
    if (cur.split(homePosix).length - 1 >= 4) {
      cur = cur.split(homePosix).join('~/');
      replacedHome = true;
    }
    if (replacedHome) {
      legends.push(`~ = ${homeDir}`);
      rules.add('home-prefix');
    }
  }

  // 2. Deep repeated directory prefixes (>=22 chars), POSIX (`/` & `file:///`) OR Windows (`C:\...` & relative `src\...\`)
  if (!allow('path-prefix')) {
    if (legends.length) return `[${legends.join(' | ')}]\n${cur}`;
    return cur;
  }

  const findBestPrefix = (srcText, tagTok) => {
    const dirCounts = new Map();
    const pathRe = /(?:^|[\s:'"(,])((?:file:\/\/)?(?:~|\$P|\/[A-Za-z]:|\/[a-zA-Z0-9._-]+|[a-zA-Z0-9._-]+)(?:\/[a-zA-Z0-9._-]+){2,}\/)/g;
    let m;
    while ((m = pathRe.exec(srcText)) !== null) {
      const p = m[1];
      if (p.startsWith('.../') || p.startsWith('...\\')) continue;
      if (p.startsWith('$P2') || p.startsWith('$P3') || p.startsWith('$P4')) continue;
      if (p.startsWith('$P') && p.slice(0, 3) !== '$P/') continue;
      // Skip network URLs like https://host/a/b/, while allowing local `file:///`, `file:///C:/`, and `file://~/` URIs
      const prefixStart = m.index + (m[0].length - p.length);
      if (prefixStart >= 3 && srcText.slice(prefixStart - 3, prefixStart) === '://') {
        const schemeSlice = srcText.slice(Math.max(0, prefixStart - 10), prefixStart).toLowerCase();
        if (!schemeSlice.endsWith('file://')) continue;
      }
      const isFileUri = p.startsWith('file://');
      const minLen = p.startsWith('$P/') ? 18 : 22;
      const minSlashIdx = isFileUri ? (p.slice(7, 10).endsWith(':') ? 10 : 8) : 1;
      let cand = p;
      while (cand.length >= minLen) {
        dirCounts.set(cand, (dirCounts.get(cand) || 0) + 1);
        const prevSlash = cand.lastIndexOf('/', cand.length - 2);
        if (prevSlash <= minSlashIdx) break;
        const parent = cand.slice(0, prevSlash + 1);
        const slashBody = isFileUri ? parent.slice(7) : parent;
        if ((slashBody.match(/\//g) || []).length < 3) break;
        cand = parent;
      }
    }

    // Windows backslash directory paths: absolute (`C:\...`, `~\...`, `\\?\C:\...`, `\\server\share\...`) AND relative (`src\MyApp.Core\Services\`)
    if (srcText.includes('\\')) {
      const winPathRe =
        /(?:^|[\s:'"(,])((?:\\\\(?:\?\\(?:UNC\\)?[A-Za-z]:|[A-Za-z0-9._-]+\\[A-Za-z0-9._-]+)|[A-Za-z]:|~|[A-Za-z0-9._-]{2,})(?:\\[A-Za-z0-9._-]+(?: [A-Za-z0-9._-]+)*){2,}\\)/g;
      let wm;
      while ((wm = winPathRe.exec(srcText)) !== null) {
        let cand = wm[1];
        if (cand.startsWith('$P')) continue;
        while (cand.length >= 22) {
          dirCounts.set(cand, (dirCounts.get(cand) || 0) + 1);
          const prevSep = cand.lastIndexOf('\\', cand.length - 2);
          if (prevSep <= 2) break;
          const parent = cand.slice(0, prevSep + 1);
          if ((parent.match(/\\/g) || []).length < 3) break;
          cand = parent;
        }
      }
    }

    // 2-segment absolute POSIX directory prefixes (e.g. `/system/lib64/`, `/usr/local/`)
    // Require higher repetition and tighter BPE guard in scoring loop below.
    const twoSegRe = /(?:^|[\s:'"(,=])(\/[a-zA-Z0-9._-]{2,}\/[a-zA-Z0-9._-]{2,}\/)/g;
    let tsm;
    while ((tsm = twoSegRe.exec(srcText)) !== null) {
      const p = tsm[1];
      if (p.length < 12) continue;
      const prefixStart = tsm.index + (tsm[0].length - p.length);
      if (prefixStart >= 3 && srcText.slice(prefixStart - 3, prefixStart) === '://') continue;
      if (prefixStart >= 1 && srcText[prefixStart - 1] === '/') continue;
      dirCounts.set(p, (dirCounts.get(p) || 0) + 1);
    }

    let bestPrefix = '';
    let bestSavings = 0;
    for (const [prefix, count] of dirCounts.entries()) {
      const isTwoSeg =
        prefix.startsWith('/') &&
        !prefix.startsWith('file://') &&
        prefix.length < 22 &&
        (prefix.match(/\//g) || []).length === 3;
      const minCount = isTwoSeg ? 10 : prefix.length >= 44 ? 3 : 4;
      if (count >= minCount) {
        const savings = (prefix.length - 3) * count - (prefix.length + 10);
        if (savings <= bestSavings) continue;
        // Require positive estimated BPE token savings so short 3-4 segment paths don't expand cl100k_base.
        const estTok = estimateMinBpeTokens(prefix);
        const effTagTok = isTwoSeg ? Math.max(1, tagTok - 1) : tagTok;
        const tokSavings = (estTok - effTagTok) * count - (estTok + effTagTok + 4);
        const minTokSavings = isTwoSeg ? 4 : count === 3 ? 3 : 2;
        if (tokSavings < minTokSavings) continue;
        bestSavings = savings;
        bestPrefix = prefix;
      }
    }
    return { bestPrefix, bestSavings };
  };

  const pathTags = ['$P', '$P2', '$P3', '$P4'];
  const minPathSavings = [80, 60, 70, 80];
  const usedPrefixes = new Set();
  if (cur.includes('/') || cur.includes('\\')) {
    for (let i = 0; i < pathTags.length; i++) {
      const found = findBestPrefix(cur, i === 0 ? 3 : 4);
      if (!found.bestPrefix || found.bestSavings < minPathSavings[i]) break;
      if (usedPrefixes.has(found.bestPrefix)) break;
      const sep = found.bestPrefix.endsWith('\\') ? '\\' : '/';
      const tok = `${pathTags[i]}${sep}`;
      if (cur.includes(tok)) continue;
      usedPrefixes.add(found.bestPrefix);
      cur = cur.split(found.bestPrefix).join(tok);
      legends.push(`${pathTags[i]} = ${found.bestPrefix.slice(0, -1)}`);
      rules.add('path-prefix');
    }
  }

  if (legends.length) {
    cur = `[${legends.join(' | ')}]\n` + cur;
  }
  return cur;
}

/**
 * STRICT (100% reversible): Finds up to three repeated HTTP(S) URL prefixes (`$U`, `$U2`, `$U3`)
 * in markdown/docs/API outputs (e.g. `webfetch`, `websearch`, Gradle JSON) and hoists them into a legend.
 */
export function foldRepeatedUrlPrefix(text, rules) {
  if (!text.includes('http://') && !text.includes('https://')) return text;

  const findBestUrlPrefix = (src) => {
    const counts = new Map();
    const URL_RE = /https?:\/\/[a-zA-Z0-9.-]+(?::\d+)?(?:\/[^\s)"'<>#?`\]]+)*\//g;
    let m;
    while ((m = URL_RE.exec(src)) !== null) {
      let cand = m[0];
      while (cand.length >= 24) {
        counts.set(cand, (counts.get(cand) || 0) + 1);
        const schemeEnd = cand.indexOf('://') + 3;
        const prevSlash = cand.lastIndexOf('/', cand.length - 2);
        if (prevSlash <= schemeEnd) break;
        cand = cand.slice(0, prevSlash + 1);
      }
    }
    let bestPrefix = '';
    let bestSavings = 0;
    for (const [prefix, count] of counts.entries()) {
      if (count >= 4) {
        const savings = (prefix.length - 3) * count - (prefix.length + 10);
        if (savings > bestSavings) {
          bestSavings = savings;
          bestPrefix = prefix;
        }
      }
    }
    return { bestPrefix, bestSavings };
  };

  let cur = text;
  const legends = [];
  const tags = ['$U', '$U2', '$U3'];
  const minSavings = [80, 90, 100];

  for (let i = 0; i < tags.length; i++) {
    const { bestPrefix, bestSavings } = findBestUrlPrefix(cur);
    if (!bestPrefix || bestSavings < minSavings[i]) break;
    const tok = `${tags[i]}/`;
    if (cur.includes(tok)) continue;
    cur = cur.split(bestPrefix).join(tok);
    legends.push(`${tags[i]} = ${bestPrefix.slice(0, -1)}`);
  }

  if (legends.length) {
    rules.add('url-prefix');
    cur = `[${legends.join(' | ')}]\n` + cur;
  }
  return cur;
}

/**
 * STRICT (100% reversible): Dictionary-folds up to 3 high-savings repeated long C++ STL/template prefixes,
 * mangled Itanium C++ prefixes, or Java/Kotlin dotted package prefixes (`$S1`, `$S2`, `$S3`).
 */
export function foldRepeatedSymbols(text, rules) {
  if (text.slice(0, 1024).includes('[$S1 = ')) return text;

  const stripSymDelim = (s) => {
    if (s.endsWith('::')) return s.slice(0, -2);
    if (s.endsWith('.') || s.endsWith('/') || s.endsWith(':') || s.endsWith('-')) return s.slice(0, -1);
    return s;
  };
  const isBpePositivePrefix = (s) => {
    const core = stripSymDelim(s);
    if (core.length >= 26) return true;
    if (core.length < 22) return false;
    let seps = 0;
    for (let i = 0; i < core.length; i++) {
      const ch = core[i];
      if (ch === '.' || ch === '/' || ch === ':' || ch === '-') seps++;
    }
    return seps >= 3;
  };

  const counts = new Map();
  const bump = (s, n = 1) => {
    if (s.length >= 20 && s.length <= 160) {
      counts.set(s, (counts.get(s) || 0) + n);
    }
  };

  // 1. Known verbose libc++ / NDK / HIDL STL types (worth folding even at >=2 occurrences)
  const STL_TYPES = [
    'std::__1::basic_string<char, std::__1::char_traits<char>, std::__1::allocator<char>>',
    'NSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEEE',
    'std::__1::vector<int, std::__1::allocator<int>>',
    'std::__1::basic_ostream<char, std::__1::char_traits<char>>'
  ];
  for (const st of STL_TYPES) {
    const c = text.split(st).length - 1;
    if (c >= 2) bump(st, c);
  }

  // 2. Repeated Java/Kotlin dotted package prefixes (e.g. androidx.compose.material3.),
  //    JVM slash-separated descriptors (e.g. Landroidx/compose/material3/ or androidx/compose/runtime/),
  //    & Maven/Gradle groupIds (e.g. org.springframework:)
  if (text.includes('.')) {
    const DOTTED_PREFIX_RE = /\b([a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_-]*){2,}\.)(?=[A-Za-z])/g;
    let m;
    while ((m = DOTTED_PREFIX_RE.exec(text)) !== null) {
      if (isBpePositivePrefix(m[1])) bump(m[1], 1);
    }
  }
  if (text.includes('-')) {
    const KEBAB_PREFIX_RE = /\b([a-z][a-z0-9]*(?:-[a-z0-9.]+){3,}-)(?=[a-z0-9])/g;
    let km;
    while ((km = KEBAB_PREFIX_RE.exec(text)) !== null) {
      if (isBpePositivePrefix(km[1])) bump(km[1], 1);
    }
  }
  if (text.includes('/')) {
    const JVM_SLASH_PKG_RE = /(?:^|[\s(,:\[L])([a-z][a-z0-9_]*(?:\/[a-z][a-z0-9_]*){2,}\/)(?=[A-Z$])/g;
    let jm;
    while ((jm = JVM_SLASH_PKG_RE.exec(text)) !== null) {
      if (isBpePositivePrefix(jm[1])) bump(jm[1], 1);
    }
  }
  if (text.includes(':')) {
    const MAVEN_GRP_RE = /\b([a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_-]*){1,}:)(?=[a-z][a-z0-9._-]*:)/g;
    let mm;
    while ((mm = MAVEN_GRP_RE.exec(text)) !== null) {
      if (isBpePositivePrefix(mm[1])) bump(mm[1], 1);
    }
  }

  // 3. Repeated demangled C++ namespace/template prefixes ending in `::` (bracket-aware linear scan)
  if (text.includes('::')) {
    const lines = text.split('\n');
    for (const line of lines) {
      if (!line.includes('::')) continue;
      // Find top-level balanced `ns::...::` prefixes
      const starts = [];
      for (let i = 0; i < line.length - 4; i++) {
        const ch = line[i];
        if ((i === 0 || /[\s(,\[<&*]/.test(line[i - 1])) && /[A-Za-z_]/.test(ch)) {
          starts.push(i);
        }
      }
      for (const st of starts) {
        let depth = 0;
        let lastColon = -1;
        let end = Math.min(line.length, st + 160);
        for (let i = st; i < end; i++) {
          const ch = line[i];
          if (ch === '<') depth++;
          else if (ch === '>') {
            if (depth > 0) depth--;
            else break;
          } else if (depth === 0) {
            if (ch === ':' && line[i + 1] === ':') {
              lastColon = i + 2;
              i++;
            } else if (!/[A-Za-z0-9_~]/.test(ch)) {
              break;
            }
          }
        }
        if (lastColon - st >= 22) {
          bump(line.slice(st, lastColon), 1);
        }
      }
    }
  }

  // 4. Repeated Itanium mangled C++ class/template prefixes (`_ZN...` / `_ZNK...`)
  if (text.includes('_ZN')) {
    const mangled = text.match(/_ZNK?[A-Za-z0-9_]{28,}/g);
    if (mangled && mangled.length >= 4) {
      const sorted = [...mangled].sort();
      const lcpCounts = new Map();
      // Compare each adjacent pair to harvest natural shared prefixes, then count via fast scan
      const candSet = new Set();
      for (let i = 0; i < sorted.length - 1; i++) {
        const a = sorted[i];
        const b = sorted[i + 1];
        if (a === b) continue;
        let k = 0;
        const lim = Math.min(a.length, b.length, 140);
        while (k < lim && a[k] === b[k]) k++;
        // Snap back so we don't split inside a length-number prefix
        while (k > 26 && /[0-9]/.test(a[k - 1])) k--;
        if (k >= 26) candSet.add(a.slice(0, k));
      }
      for (const cand of candSet) {
        let cnt = 0;
        for (const tok of mangled) {
          if (tok.startsWith(cand)) cnt++;
        }
        if (cnt >= 4) lcpCounts.set(cand, cnt);
      }
      for (const [k, v] of lcpCounts.entries()) bump(k, v);
    }
  }

  const ranked = [...counts.entries()]
    .map(([sym, cnt]) => {
      const minCnt = STL_TYPES.includes(sym) ? 2 : 4;
      const sav = (sym.length - 3) * cnt - (sym.length + 10);
      return { sym, cnt, minCnt, sav };
    })
    .filter((x) => x.cnt >= x.minCnt && x.sav >= 100)
    .sort((a, b) => b.sav - a.sav);

  if (!ranked.length) return text;

  let cur = text;
  const legends = [];
  const chosen = [];
  const chosenNorm = [];
  const maxSyms = text.length >= 6000 ? 8 : 5;
  for (const item of ranked) {
    if (chosen.length >= maxSyms) break;
    const norm = stripSymDelim(item.sym);
    // Skip if subsumed by or overlapping an already-chosen replacement
    if (chosenNorm.some((c) => c === norm || c.includes(norm) || norm.includes(c))) continue;
    const baseTag = `$S${chosen.length + 1}`;
    // Preserve clean visual delimiters: `$S1.Foo` for Java packages, `$S1/Foo` for JVM descriptors, `$S1::bar` for C++ namespaces, `${S1}...` for mangled prefixes
    let needle = item.sym;
    let legendVal = norm;
    let repl = baseTag;
    if (item.sym.endsWith('::')) {
      repl = `${baseTag}::`;
    } else if (item.sym.endsWith('.')) {
      repl = `${baseTag}.`;
    } else if (item.sym.endsWith('/')) {
      repl = `${baseTag}/`;
    } else if (item.sym.endsWith(':')) {
      repl = `${baseTag}:`;
    } else if (item.sym.endsWith('-')) {
      repl = `${baseTag}-`;
    } else if (item.sym.startsWith('_ZN')) {
      repl = `\${S${chosen.length + 1}}`;
    }
    if (cur.includes(baseTag) || cur.includes(repl)) continue;
    const actualCnt = cur.split(needle).length - 1;
    const actualSav = (needle.length - repl.length) * actualCnt - (legendVal.length + 10);
    if (actualCnt >= item.minCnt && actualSav >= 100) {
      cur = cur.split(needle).join(repl);
      chosen.push(item.sym);
      chosenNorm.push(norm);
      legends.push(`${baseTag} = ${legendVal}`);
    }
  }

  if (legends.length) {
    rules.add('sym-dict');
    cur = `[${legends.join(' | ')}]\n` + cur;
  }
  return cur;
}

/**
 * STRICT (100% reversible): Folds repeated long quoted string literals ('...' / "..."),
 * repeated JAR classpaths (`a.jar:b.jar:...`), and repeated Base64 payload blobs (>=80 chars)
 * into a compact dictionary (`[$V1 = ...]`) when net byte savings >= 120 B.
 * Skipped on NDJSON streams so strict NDJSON stays 100% valid JSONL.
 */
export function foldRepeatedLiterals(text, rules) {
  if (text.length < 180 || text.includes('$V1') || text.includes('${V1}')) return text;

  const lines = text.split('\n');
  const nonEmpty = lines.filter((l) => l.trim().length > 0);
  if (nonEmpty.length > 0 && nonEmpty.every((l) => /^\{\s*"/.test(l) && l.endsWith('}'))) {
    return text;
  }

  const counts = new Map();
  const bump = (lit) => {
    counts.set(lit, (counts.get(lit) || 0) + 1);
  };

  const SQ_RE = /'[^'\r\n]{18,1600}'/g;
  const DQ_RE = /"[^"\\\r\n]{18,1600}"/g;
  const B64_RE = /(?<=[=>:\s\[])([A-Za-z0-9+/]{80,6500}={0,2})(?=[\s\]'",;]|$)/g;

  for (const line of lines) {
    if (line.length < 20 || line.length > 24000) continue;

    if (line.includes("'")) {
      let m;
      SQ_RE.lastIndex = 0;
      while ((m = SQ_RE.exec(line)) !== null) bump(m[0]);
    }
    if (line.includes('"')) {
      let m;
      DQ_RE.lastIndex = 0;
      while ((m = DQ_RE.exec(line)) !== null) bump(m[0]);
    }
    if (line.includes('.jar') && (line.includes(':') || line.includes(';'))) {
      for (const tok of line.split(/\s+/)) {
        if (tok.length >= 80 && tok.length <= 4500 && tok.includes('.jar')) {
          const cleanTok = tok.replace(/^-(?:cp|classpath)=/, '');
          const parts = cleanTok.split(/[:;]/);
          if (parts.length >= 3 && parts.filter((p) => p.endsWith('.jar')).length >= 2) {
            bump(cleanTok);
          }
        }
      }
    }
    if (line.length >= 85) {
      let m;
      B64_RE.lastIndex = 0;
      while ((m = B64_RE.exec(line)) !== null) {
        const b = m[1];
        if (/[A-Z]/.test(b) && /[a-z]/.test(b) && /[0-9]/.test(b)) {
          bump(b);
        }
      }
    }
  }

  if (!counts.size) return text;

  const ranked = [...counts.entries()]
    .map(([lit, cnt]) => {
      const minCnt = lit.length >= 200 ? 2 : lit.length >= 46 ? 3 : 6;
      const minSav = lit.length >= 200 ? 160 : 120;
      const sav = (lit.length - 4) * cnt - (lit.length + 12);
      return { lit, cnt, minCnt, minSav, sav };
    })
    .filter((x) => x.cnt >= x.minCnt && x.sav >= x.minSav)
    .sort((a, b) => b.sav - a.sav);

  if (!ranked.length) return text;

  let cur = text;
  const chosen = [];
  const legends = [];

  const stripQ = (s) => ((s[0] === "'" || s[0] === '"') && s[s.length - 1] === s[0] ? s.slice(1, -1) : s);
  const maxLits = text.length >= 6000 ? 8 : 4;
  for (const item of ranked) {
    if (chosen.length >= maxLits) break;
    const inner = stripQ(item.lit);
    if (chosen.some((c) => {
      const ci = stripQ(c);
      return c.includes(item.lit) || item.lit.includes(c) || ci.includes(inner) || inner.includes(ci);
    })) continue;
    const idx = chosen.length + 1;
    const plainTag = `$V${idx}`;
    const bracedTag = `\${V${idx}}`;
    if (cur.includes(plainTag) || cur.includes(bracedTag)) continue;

    const pieces = cur.split(item.lit);
    const actualCnt = pieces.length - 1;
    if (actualCnt < item.minCnt) continue;

    // Use ${V1} only if any occurrence is immediately followed by an identifier char [A-Za-z0-9_]
    let needsBraces = false;
    for (let p = 1; p < pieces.length; p++) {
      if (/^[A-Za-z0-9_]/.test(pieces[p])) {
        needsBraces = true;
        break;
      }
    }
    const repl = needsBraces ? bracedTag : plainTag;
    const actualSav = (item.lit.length - repl.length) * actualCnt - (item.lit.length + 10);
    if (actualSav < item.minSav) continue;
    const isQuoted = item.lit[0] === '"' || item.lit[0] === "'";
    const estTok = estimateMinBpeTokens(item.lit, { quoted: isQuoted });
    const tagTok = needsBraces ? 5 : 3;
    if ((estTok - tagTok) * actualCnt - (estTok + 6) < 3) continue;

    cur = pieces.join(repl);
    chosen.push(item.lit);
    legends.push(`${plainTag} = ${item.lit}`);
  }

  if (legends.length) {
    rules.add('val-dict');
    // Keep huge legends readable (one bracketed line if total <= 220 chars, otherwise one per literal)
    const joined = legends.join(' | ');
    if (joined.length <= 220) {
      cur = `[${joined}]\n` + cur;
    } else {
      cur = legends.map((lg) => `[${lg}]`).join('\n') + '\n' + cur;
    }
  }
  return cur;
}

/**
 * STRICT (100% reversible): Groups >=3 consecutive `grep`/`rg`/compiler matches from the same file path
 * (including Windows `C:\path\file.ts:42:` and MSBuild/tsc `src\Foo.cs(20,15): ...`)
 * into standard `rg --heading` format (`<file>:\n  <line>: <content>`).
 */
export function foldGrepByFile(lines, rules) {
  const GREP_RE = /^\s*((?:[A-Za-z]:[\\/])?[^\s:()]+?)([:-])(\d+)\2(.*)$/;
  const PAREN_DIAG_RE = /^\s*((?:[A-Za-z]:[\\/])?[^\s:()]+?\.[A-Za-z0-9]{1,8})(\(\d+(?:,\d+)*\):\s+.+)$/;
  const PS_TABLE_GREP_RE = /^\s*((?:[A-Za-z]:[\\/])?[^\s:()]+?\.[A-Za-z0-9]{1,8})\s{2,}(\d+)\s{2,}(.+)$/;
  const isLikelyFile = (f) =>
    f.length >= 10 &&
    (f.includes('/') || f.includes('\\') || /\.[a-zA-Z0-9]{1,8}$/.test(f)) &&
    !/^\d{2}:\d{2}/.test(f);

  const parseLine = (l) => {
    if (!l || l.length < 14 || (!l.includes('/') && !l.includes('\\') && !l.includes('.'))) return null;
    const m = l.match(GREP_RE);
    if (m && isLikelyFile(m[1]) && (m[2] !== '-' || /\.[a-zA-Z0-9]{1,8}$/.test(m[1]))) {
      return { fp: m[1], body: `${m[3]}${m[2]}${m[4]}` };
    }
    const pm = l.match(PAREN_DIAG_RE);
    if (pm && isLikelyFile(pm[1])) {
      return { fp: pm[1], body: pm[2] };
    }
    const ps = l.match(PS_TABLE_GREP_RE);
    if (ps && isLikelyFile(ps[1])) {
      return { fp: ps[1], body: `${ps[2]}: ${ps[3]}` };
    }
    return null;
  };

  const OC_GREP_HDR_RE = /^\s*((?:[A-Za-z]:[\\/]|~[\\/]|\/|\$P\d?[\\/])[^\s:]+):\s*$/;
  const OC_GREP_LINE_RE = /^(\s+)Line\s+(\d+):\s?(.*)$/;

  const out = [];
  for (let i = 0; i < lines.length; ) {
    // OpenCode `grep` tool format: `/path/file.kt:\n  Line 39: ...\n\n  Line 65: ...`
    if (OC_GREP_HDR_RE.test(lines[i]) && i + 1 < lines.length && OC_GREP_LINE_RE.test(lines[i + 1])) {
      let j = i + 1;
      const entries = [];
      while (j < lines.length) {
        const lm = lines[j].match(OC_GREP_LINE_RE);
        if (lm) {
          const body = lm[3].startsWith(' ') ? lm[3] : ` ${lm[3]}`;
          entries.push(`  ${lm[2]}:${body}`);
          j++;
          // Skip redundant single blank separator between consecutive `Line N:` matches in the same file
          if (j < lines.length && lines[j].trim() === '' && j + 1 < lines.length && OC_GREP_LINE_RE.test(lines[j + 1])) {
            j++;
          }
          continue;
        }
        break;
      }
      if (entries.length >= 1) {
        rules.add('grep-group');
        out.push(lines[i]);
        for (const e of entries) out.push(e);
        // Also collapse trailing blank separator between consecutive OpenCode grep file blocks
        if (j < lines.length && lines[j].trim() === '' && j + 1 < lines.length && OC_GREP_HDR_RE.test(lines[j + 1])) {
          j++;
        }
        i = j;
        continue;
      }
    }

    const p0 = parseLine(lines[i]);
    if (p0) {
      const fp = p0.fp;
      let j = i + 1;
      const bodies = [p0.body];
      while (j < lines.length) {
        const pj = parseLine(lines[j]);
        if (!pj || pj.fp !== fp) break;
        bodies.push(pj.body);
        j++;
      }
      const savings = (fp.length - 2) * (bodies.length - 1) - 3;
      if (bodies.length >= 3 && savings >= 40) {
        rules.add('grep-group');
        out.push(`${fp}:`);
        for (const b of bodies) {
          out.push(`  ${b}`);
        }
      } else {
        for (let k = i; k < j; k++) out.push(lines[k]);
      }
      i = j;
    } else {
      out.push(lines[i++]);
    }
  }
  return out;
}

/**
 * STRICT (100% reversible): Groups >=4 consecutive `<unique_key>  <identical_long_value >=32B>` lines
 * into `[N keys -> <value>]\n  key1, key2, ...`.
 */
export function foldSameValueSuffixRuns(lines, rules) {
  const KV_RE = /^([ \t]*)([^\s:][^ \t]{1,80})(?:[ \t]{2,}|\t)(.{32,})$/;
  const isSafeKey = (k) =>
    !/^(?:0x)?[0-9a-fA-F]{4,}$/.test(k) &&
    !/^(?:[-#<>{}\[\]|]|\/\/|\/\*)/.test(k);

  const out = [];
  for (let i = 0; i < lines.length; ) {
    const m0 = lines[i].match(KV_RE);
    if (m0 && isSafeKey(m0[2]) && !m0[3].startsWith(' ')) {
      const indent = m0[1];
      const suffix = m0[3];
      const keys = [m0[2]];
      const keySet = new Set([m0[2]]);
      let j = i + 1;
      while (j < lines.length) {
        const mj = lines[j].match(KV_RE);
        if (!mj || mj[1] !== indent || mj[3] !== suffix || !isSafeKey(mj[2]) || keySet.has(mj[2])) break;
        keys.push(mj[2]);
        keySet.add(mj[2]);
        j++;
      }
      if (keys.length >= 4) {
        const origLen = lines.slice(i, j).join('\n').length;
        const hdr = `${indent}[${keys.length} keys -> ${suffix}]`;
        const body = `${indent}  ${keys.join(', ')}`;
        if (hdr.length + body.length + 1 < origLen * 0.65 && origLen - (hdr.length + body.length + 1) >= 100) {
          rules.add('group-same-value');
          out.push(hdr, body);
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
  return out;
}

const PURE_PATH_FORBIDDEN_RE = /[\s"'`=|;*?<>()[\]{}]/;

function parsePurePathLine(line) {
  if (!line || line.length < 4 || line.length > 512) return null;
  if (line.indexOf(' ') !== -1 || line.indexOf('\t') !== -1) return null;
  if (line[0] === '+' || line[0] === '-' || line.includes('://')) return null;
  const hasSlash = line.includes('/');
  const hasBackslash = line.includes('\\');
  if (hasSlash === hasBackslash) return null;
  if (PURE_PATH_FORBIDDEN_RE.test(line)) return null;

  const sep = hasBackslash ? '\\' : '/';
  let root = '';
  let rest = line;

  if (sep === '\\') {
    const mWin = line.match(/^([A-Za-z]:\\|\.\.?\\)(.*)$/);
    if (mWin) {
      root = mWin[1];
      rest = mWin[2];
    }
    if (rest.includes(':')) return null;
  } else {
    if (line.includes(':')) return null;
    const mPosix = line.match(/^(\/|~\/|\.\.?\/)(.*)$/);
    if (mPosix) {
      root = mPosix[1];
      rest = mPosix[2];
    }
  }

  const isExplicitDir = rest.endsWith(sep);
  const trimmedRest = isExplicitDir ? rest.slice(0, -1) : rest;
  if (!trimmedRest) return null;
  const segs = trimmedRest.split(sep).filter(Boolean);
  if (segs.length === 0) return null;
  if (segs.length === 1 && !root) return null;
  return { sep, root, segs, isExplicitDir };
}

function packTreeFiles(files, indent, maxWidth = 112) {
  if (!files.length) return [];
  if (files.some((f) => f.includes(','))) {
    return files.map((f) => `${indent}${f}`);
  }
  const out = [];
  let cur = '';
  for (const f of files) {
    if (!cur) {
      cur = `${indent}${f}`;
    } else if (cur.length + 2 + f.length <= maxWidth) {
      cur += `, ${f}`;
    } else {
      out.push(cur);
      cur = `${indent}${f}`;
    }
  }
  if (cur) out.push(cur);
  return out;
}

function renderPathTrieNode(label, node, sep, indent, out, isRoot = false) {
  let curLabel = label;
  let curNode = node;

  // Collapse single-child directory chains (`src/` -> `main/` -> `java/` => `src/main/java/`)
  while (curNode.files.length === 0 && curNode.dirs.size === 1) {
    const [[childName, childNode]] = curNode.dirs.entries();
    if (isRoot && curLabel === '') {
      curLabel = childName;
    } else if (curLabel.endsWith(sep)) {
      curLabel = `${curLabel}${childName}`;
    } else {
      curLabel = `${curLabel}${sep}${childName}`;
    }
    curNode = childNode;
    isRoot = false;
  }

  // Deduplicate bare directory entries (e.g. `find` emitting both `src/ui` and `src/ui/App.tsx`)
  const files = curNode.dirs.size > 0 ? curNode.files.filter((f) => !curNode.dirs.has(f)) : curNode.files;

  const prefixStr = curLabel
    ? curLabel.endsWith(sep)
      ? curLabel
      : `${curLabel}${sep}`
    : '';

  if (curNode.dirs.size === 0) {
    if (files.length === 0) {
      if (prefixStr) out.push(`${indent}${prefixStr}`);
      return;
    }
    if (files.length === 1) {
      out.push(`${indent}${prefixStr}${files[0]}`);
      return;
    }
    if (prefixStr && !files.some((f) => f.includes(','))) {
      const inline = `${indent}${prefixStr}: ${files.join(', ')}`;
      if (inline.length <= 112) {
        out.push(inline);
        return;
      }
    }
    if (prefixStr) {
      out.push(`${indent}${prefixStr}`);
      out.push(...packTreeFiles(files, `${indent}  `));
    } else {
      out.push(...packTreeFiles(files, indent));
    }
    return;
  }

  let childIndent = indent;
  if (prefixStr) {
    out.push(`${indent}${prefixStr}`);
    childIndent = `${indent}  `;
  }
  if (files.length > 0) {
    out.push(...packTreeFiles(files, childIndent));
  }
  for (const [dirName, childNode] of curNode.dirs.entries()) {
    renderPathTrieNode(dirName, childNode, sep, childIndent, out, false);
  }
}

/**
 * STRICT (100% lossless): collapses contiguous runs (>=4 lines) of pure file path listings
 * (`find`, `git ls-files`, `tar -tf`, `jar tf`, `apktool`) into a compact indented directory tree
 * with single-child chain folding and packed leaf filenames — zero dropped files, exact insertion order.
 */
export function foldPathTree(text, rules) {
  const rawLines = text.split('\n');
  if (rawLines.length < 4) return text;

  const out = [];
  let changed = false;
  let i = 0;

  while (i < rawLines.length) {
    const first = parsePurePathLine(rawLines[i]);
    if (!first) {
      out.push(rawLines[i++]);
      continue;
    }

    const sep = first.sep;
    const runRaw = [rawLines[i]];
    const runParsed = [first];
    let j = i + 1;
    while (j < rawLines.length) {
      const p = parsePurePathLine(rawLines[j]);
      if (!p || p.sep !== sep) break;
      runRaw.push(rawLines[j]);
      runParsed.push(p);
      j++;
    }

    const deepCount = runParsed.filter((p) => p.segs.length >= 2 || (p.root && p.segs.length >= 1)).length;
    if (runRaw.length >= 4 && deepCount >= 3) {
      const byRoot = new Map();
      for (const p of runParsed) {
        let rootNode = byRoot.get(p.root);
        if (!rootNode) {
          rootNode = { dirs: new Map(), files: [] };
          byRoot.set(p.root, rootNode);
        }
        let cur = rootNode;
        const dirLimit = p.isExplicitDir ? p.segs.length : p.segs.length - 1;
        for (let k = 0; k < dirLimit; k++) {
          const seg = p.segs[k];
          let next = cur.dirs.get(seg);
          if (!next) {
            next = { dirs: new Map(), files: [] };
            cur.dirs.set(seg, next);
          }
          cur = next;
        }
        if (!p.isExplicitDir) {
          cur.files.push(p.segs[p.segs.length - 1]);
        }
      }

      const rendered = [];
      for (const [rootKey, rootNode] of byRoot.entries()) {
        renderPathTrieNode(rootKey, rootNode, sep, '', rendered, true);
      }

      const rawLen = runRaw.reduce((acc, l) => acc + l.length + 1, 0);
      const treeLen = rendered.reduce((acc, l) => acc + l.length + 1, 0);
      if (rendered.length > 0 && rendered.length <= runRaw.length && treeLen < rawLen - 12) {
        out.push(...rendered);
        changed = true;
        rules.add('path-tree');
        i = j;
        continue;
      }
    }

    out.push(...runRaw);
    i = j;
  }

  return changed ? out.join('\n') : text;
}

/**
 * STRICT (100% lossless, hunk-safe): Trims redundant alignment padding in `git diff --stat`
 * lines outside hunks and removes duplicate `diff --git a/<P> b/<P>` lines when followed
 * immediately by matching `--- a/<P>` and `+++ b/<P>` headers (preserving `index` and all hunks).
 */
export function foldDiffHeaders(lines, rules, allow = () => true) {
  const STAT_LINE_RE = /^(\s*)(\S+)\s{2,}\|\s+(\d+(?:\s+[+-]+)?|Bin\s+\d+\s*->\s*\d+\s*bytes)\s*$/;
  const DIFF_GIT_RE = /^diff --git a\/(.+) b\/(.+)$/;
  const HDR_PATH_RE = /^(?:---\s+[ab]\/|\+\+\+\s+[ab]\/|diff --git\s+[ab]\/)/;

  let inHunk = false;
  let changed = false;
  const out = [];
  const headerIdx = [];

  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^@@\s+-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@/.test(l)) {
      inHunk = true;
      out.push(l);
      continue;
    }
    if (l.startsWith('diff --git ') || /^---\s+(?:a\/|\/dev\/null|\S+)/.test(l)) {
      inHunk = false;
    }

    if (!inHunk) {
      // 1. Trim column-alignment padding on `git diff --stat` lines
      const sm = l.match(STAT_LINE_RE);
      if (sm) {
        const compact = `${sm[1]}${sm[2]} | ${sm[3]}`;
        if (compact.length < l.length) {
          changed = true;
          headerIdx.push(out.length);
          out.push(compact);
          continue;
        }
        headerIdx.push(out.length);
        out.push(l);
        continue;
      }

      // 2. Drop duplicate `diff --git a/<P> b/<P>` when identical paths appear verbatim in `--- a/<P>` / `+++ b/<P>`
      const dm = l.match(DIFF_GIT_RE);
      if (dm && dm[1] === dm[2]) {
        const p = dm[1];
        let hasMinus = false;
        let hasPlus = false;
        for (let k = i + 1; k < Math.min(lines.length, i + 5); k++) {
          if (lines[k].startsWith('@@') || lines[k].startsWith('diff --git ')) break;
          if (lines[k] === `--- a/${p}`) hasMinus = true;
          else if (lines[k] === `+++ b/${p}`) hasPlus = true;
        }
        if (hasMinus && hasPlus) {
          changed = true;
          continue;
        }
      }
      if (HDR_PATH_RE.test(l)) headerIdx.push(out.length);
    }

    out.push(l);
  }

  // 3. Reversible `$P` prefix hoisting strictly on non-hunk header lines (never mutates `@@`/`+`/`-`/` ` hunks)
  if (allow('path-prefix') && headerIdx.length >= 4 && !out[0]?.startsWith('[$P = ')) {
    const dirCounts = new Map();
    const hdrPathRe = /(?:^|[\s/])((?:[a-zA-Z0-9._-]+)(?:\/[a-zA-Z0-9._-]+){2,}\/)/g;
    for (const idx of headerIdx) {
      const line = out[idx];
      hdrPathRe.lastIndex = 0;
      let m;
      while ((m = hdrPathRe.exec(line)) !== null) {
        let cand = m[1];
        if (cand.startsWith('.../') || cand.startsWith('$P')) continue;
        while (cand.length >= 22) {
          dirCounts.set(cand, (dirCounts.get(cand) || 0) + 1);
          const prevSlash = cand.lastIndexOf('/', cand.length - 2);
          if (prevSlash <= 1) break;
          const parent = cand.slice(0, prevSlash + 1);
          if ((parent.match(/\//g) || []).length < 3) break;
          cand = parent;
        }
      }
    }
    let bestPrefix = '';
    let bestSavings = 0;
    for (const [prefix, count] of dirCounts.entries()) {
      if (count >= 4) {
        const savings = (prefix.length - 3) * count - (prefix.length + 10);
        if (savings > bestSavings) {
          bestSavings = savings;
          bestPrefix = prefix;
        }
      }
    }
    if (bestPrefix && bestSavings >= 80) {
      for (const idx of headerIdx) {
        out[idx] = out[idx].split(bestPrefix).join('$P/');
      }
      out.unshift(`[$P = ${bestPrefix.slice(0, -1)}]`);
      rules.add('path-prefix');
      changed = true;
    }
  }

  if (changed) rules.add('diff-hdr');
  return changed ? out : lines;
}

const GIT_STATUS_SHORT_RE = /^([ MADRCU?!]{2}) ([^\s].*)$/;
const GIT_MODE_OP_RE = /^\s*(create|delete) mode (\d{6}) (\S.*)$/;
const GIT_STAT_BAR_RE = /^(\s*\S[^|]*\|\s+\d+)\s+([+-]{8,})\s*$/;
const GIT_STAT_SUMMARY_RE = /^\s*\d+\s+files?\s+changed(?:,\s+\d+\s+(?:insertions?\(\+\)|deletions?\(-\)))+/;
const GIT_STATUS_HINT_RE =
  /^(?:\s*\(use "git (?:add|restore|reset|rm|checkout|commit|push|pull|switch|merge|rebase)[^"]*"[^)]*\)|no changes added to commit \(use "git add" and\/or "git commit -a"\)|nothing added to commit but untracked files present \(use "git add" to track\))\s*$/;
const GIT_PUSH_REF_RE =
  /^(?:To \S+|\s*(?:\* \[new (?:branch|tag)\]|[0-9a-f]{7,}\.\.[0-9a-f]{7,}\s+\S+\s+->\s+\S+|Everything up-to-date))/;
const GIT_REMOTE_BANNER_RE =
  /^remote:\s*(?:Create a (?:pull|merge) request for |To create a merge request for |View (?:pull|merge) request for |Visit the (?:pull|merge) request |Pull request for |Resolving deltas:|Counting objects:|Compressing objects:|Enumerating objects:|Total \d+ \(delta \d+\))/i;
const GIT_REMOTE_PR_URL_RE =
  /^remote:\s+https?:\/\/\S+\/(?:pull\/new|merge_requests\/new|compare)\/\S+\s*$/i;

function packGroupedGitItems(prefix, names, maxWidth = 104) {
  const out = [];
  let cur = `${prefix}${names[0]}`;
  for (let i = 1; i < names.length; i++) {
    const next = `${cur}, ${names[i]}`;
    if (next.length > maxWidth && cur !== prefix) {
      out.push(cur);
      cur = `  ${names[i]}`;
    } else {
      cur = next;
    }
  }
  out.push(cur);
  return out;
}

function splitGitDirBase(p) {
  const sepIdx = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  if (sepIdx <= 0) return { dir: '', base: p };
  return { dir: p.slice(0, sepIdx + 1), base: p.slice(sepIdx + 1) };
}

/**
 * MIXED (`lossless` + `smart`):
 * - Lossless/reversible: packs contiguous `git status --short` runs (>=6) and
 *   `git commit`/`merge`/`pull` `create/delete mode` runs (>=4) by `(status/op, dir)`.
 * - Smart: strips `git push` `remote:` PR-banner/progress noise (preserving errors & refs),
 *   strips `git status` verbose `(use "git ...")` hints, and compacts >=8-char `git --stat` bars.
 */
export function foldGitOps(lines, rules, mode = 'smart') {
  if (!lines || lines.length < 4) return { lines, folded: false, usedSmart: false };
  for (let i = 0; i < Math.min(5, lines.length); i++) {
    if (lines[i].startsWith('Showing lines ')) return { lines, folded: false, usedSmart: false };
  }

  let cur = lines;
  let changed = false;
  let usedSmart = false;

  // 1. Reversible grouping of contiguous `git status --short` runs (>=6 lines)
  {
    const out = [];
    let passChanged = false;
    for (let i = 0; i < cur.length; ) {
      const m0 = cur[i].match(GIT_STATUS_SHORT_RE);
      const validShort = (m) => {
        if (!m) return false;
        const xy = m[1];
        const p = m[2].trim();
        if (xy === '  ' || !p || p.includes('  ') || p.includes(' -> ') || p.includes(': ')) return false;
        // Require path-like token (slash, extension, or common root filename)
        return p.includes('/') || p.includes('\\') || /\.[A-Za-z0-9_]{1,12}$/.test(p) || /^[A-Za-z0-9._-]+$/.test(p);
      };
      if (!validShort(m0)) {
        out.push(cur[i++]);
        continue;
      }
      const run = [{ xy: m0[1], path: m0[2].trim(), raw: cur[i] }];
      let j = i + 1;
      while (j < cur.length) {
        const mj = cur[j].match(GIT_STATUS_SHORT_RE);
        if (!validShort(mj)) break;
        run.push({ xy: mj[1], path: mj[2].trim(), raw: cur[j] });
        j++;
      }
      if (run.length >= 6) {
        const groups = new Map();
        const order = [];
        let origLen = 0;
        for (const r of run) {
          origLen += r.raw.length + 1;
          const st = r.xy.trim();
          const { dir, base } = splitGitDirBase(r.path);
          const key = `${st}\0${dir}`;
          if (!groups.has(key)) {
            groups.set(key, { st, dir, raw: r.raw, items: [] });
            order.push(key);
          }
          groups.get(key).items.push(base);
        }
        const packed = [];
        let newLen = 0;
        for (const k of order) {
          const g = groups.get(k);
          if (g.items.length === 1) {
            packed.push(g.raw);
            newLen += g.raw.length + 1;
          } else {
            const pfx = g.dir ? `${g.st} ${g.dir}: ` : `${g.st}: `;
            const rows = packGroupedGitItems(pfx, g.items);
            for (const row of rows) {
              packed.push(row);
              newLen += row.length + 1;
            }
          }
        }
        if (origLen - newLen >= 36 && newLen <= origLen * 0.80) {
          out.push(...packed);
          passChanged = true;
          i = j;
          continue;
        }
      }
      for (let k = i; k < j; k++) out.push(cur[k]);
      i = j;
    }
    if (passChanged) {
      cur = out;
      changed = true;
    }
  }

  // 2. Reversible grouping of contiguous `create mode` / `delete mode` runs (>=4 lines)
  {
    const out = [];
    let passChanged = false;
    for (let i = 0; i < cur.length; ) {
      const m0 = cur[i].match(GIT_MODE_OP_RE);
      if (!m0) {
        out.push(cur[i++]);
        continue;
      }
      const run = [{ op: m0[1], perm: m0[2], path: m0[3].trim(), raw: cur[i] }];
      let j = i + 1;
      while (j < cur.length) {
        const mj = cur[j].match(GIT_MODE_OP_RE);
        if (!mj) break;
        run.push({ op: mj[1], perm: mj[2], path: mj[3].trim(), raw: cur[j] });
        j++;
      }
      if (run.length >= 4) {
        const groups = new Map();
        const order = [];
        let origLen = 0;
        for (const r of run) {
          origLen += r.raw.length + 1;
          const { dir, base } = splitGitDirBase(r.path);
          const key = `${r.op}\0${r.perm}\0${dir}`;
          if (!groups.has(key)) {
            groups.set(key, { op: r.op, perm: r.perm, dir, raw: r.raw, items: [] });
            order.push(key);
          }
          groups.get(key).items.push(base);
        }
        const packed = [];
        let newLen = 0;
        for (const k of order) {
          const g = groups.get(k);
          if (g.items.length === 1) {
            packed.push(g.raw);
            newLen += g.raw.length + 1;
          } else {
            const pfx = g.dir ? `${g.op} ${g.perm} ${g.dir}: ` : `${g.op} ${g.perm}: `;
            const rows = packGroupedGitItems(pfx, g.items);
            for (const row of rows) {
              packed.push(row);
              newLen += row.length + 1;
            }
          }
        }
        if (origLen - newLen >= 36 && newLen <= origLen * 0.80) {
          out.push(...packed);
          passChanged = true;
          i = j;
          continue;
        }
      }
      for (let k = i; k < j; k++) out.push(cur[k]);
      i = j;
    }
    if (passChanged) {
      cur = out;
      changed = true;
    }
  }

  // 3. Smart passes: git push remote banners, git status verbose hints, git --stat long bars
  if (mode === 'smart') {
    const hasPushRef = cur.some((l) => GIT_PUSH_REF_RE.test(l));
    const hasRemote = hasPushRef && cur.some((l) => l.startsWith('remote:'));
    const hasVerboseStatus = cur.some(
      (l) =>
        /^On branch \S+/.test(l) ||
        /^HEAD detached at \S+/.test(l) ||
        /^Changes (?:to be committed|not staged for commit):$/.test(l) ||
        l === 'Untracked files:'
    );
    const hasStatSummary = cur.some((l) => GIT_STAT_SUMMARY_RE.test(l));

    if (hasRemote || hasVerboseStatus || hasStatSummary) {
      const out = [];
      let smartChanged = false;
      let needsRecall = false;
      let afterBanner = false;
      for (let i = 0; i < cur.length; i++) {
        const l = cur[i];
        if (hasRemote && l.startsWith('remote:')) {
          if (/^remote:\s*$/.test(l)) {
            smartChanged = true;
            continue;
          }
          if (GIT_REMOTE_BANNER_RE.test(l)) {
            smartChanged = true;
            afterBanner = true;
            continue;
          }
          if (afterBanner && GIT_REMOTE_PR_URL_RE.test(l)) {
            smartChanged = true;
            needsRecall = true;
            afterBanner = false;
            continue;
          }
          afterBanner = false;
        } else {
          afterBanner = false;
        }

        if (hasVerboseStatus && GIT_STATUS_HINT_RE.test(l)) {
          smartChanged = true;
          continue;
        }

        if (hasStatSummary) {
          const sm = l.match(GIT_STAT_BAR_RE);
          if (sm) {
            const bar = sm[2];
            const sign = bar.includes('+') && bar.includes('-') ? '+-' : bar.includes('+') ? '+' : '-';
            const compact = `${sm[1]} ${sign}`;
            if (compact.length < l.length) {
              out.push(compact);
              smartChanged = true;
              continue;
            }
          }
        }

        out.push(l);
      }
      if (smartChanged) {
        cur = out;
        changed = true;
        if (needsRecall) usedSmart = true;
      }
    }
  }

  if (changed) rules.add('git-ops');
  return { lines: cur, folded: changed, usedSmart };
}

/**
 * SMART: Compacts search outputs (`fast_batch_search`, `grep`, `rg`):
 *  - Shortens long echoed query regexes in `## Query N [type] <pat>` headers (>100 chars)
 *  - Strips leading/post-colon indentation on match/context lines (`  865:        code` -> `865: code`)
 *  - Hoists duplicate `import ...` match lines within each query block and prunes emptied file headers
 *  - Merges identical match bodies within the same file block (`312,317,330: HardwareBentoTile(`)
 */
const SEARCH_XML_LINE_RE = /^<([A-Za-z_][\w:.-]*)((?:\s+[A-Za-z_][\w:.-]*="[^"\t\r\n]*")*)\s*(?:>([^<\t\r\n]*)<\/\1>|(\/>))$/;
const SEARCH_XML_ATTR_RE = /\s+([A-Za-z_][\w:.-]*)="([^"\t\r\n]*)"/g;

function parseSearchXmlEntry(entry) {
  if (entry.sep !== ':' || !entry.code.startsWith('<')) return null;
  const m = entry.code.match(SEARCH_XML_LINE_RE);
  if (!m) return null;
  const tag = m[1];
  const attrStr = m[2] || '';
  const selfClosing = Boolean(m[4]);
  const text = selfClosing ? null : m[3];
  const attrNames = [];
  const attrVals = [];
  SEARCH_XML_ATTR_RE.lastIndex = 0;
  let am;
  while ((am = SEARCH_XML_ATTR_RE.exec(attrStr)) !== null) {
    attrNames.push(am[1]);
    attrVals.push(am[2]);
  }
  if (attrNames.length === 0 && selfClosing) return null;
  const sig = `${tag}|${attrNames.join(',')}|${selfClosing ? '1' : '0'}`;
  return { tag, attrNames, attrVals, text, selfClosing, sig };
}

function emitWithSearchXmlRuns(entries, out, emitSingle) {
  for (let i = 0; i < entries.length; ) {
    const first = parseSearchXmlEntry(entries[i]);
    if (!first) {
      emitSingle(entries[i]);
      i++;
      continue;
    }
    const parsedRun = [first];
    let j = i + 1;
    while (j < entries.length) {
      const next = parseSearchXmlEntry(entries[j]);
      if (!next || next.sig !== first.sig) break;
      parsedRun.push(next);
      j++;
    }
    if (parsedRun.length >= 6) {
      const cols = ['L', ...first.attrNames, ...(first.selfClosing ? [] : ['text'])];
      const attrTpl = first.attrNames.map((n) => ` ${n}="{${n}}"`).join('');
      const tpl = first.selfClosing
        ? `<${first.tag}${attrTpl}/>`
        : `<${first.tag}${attrTpl}>{text}</${first.tag}>`;
      const hdr = `[xml ${tpl}: ${parsedRun.length} rows]`;
      const colHdr = cols.join('\t');
      const rows = [];
      let origLen = 0;
      let newLen = hdr.length + 1 + colHdr.length + 1;
      for (let k = 0; k < parsedRun.length; k++) {
        const e = entries[i + k];
        const p = parsedRun[k];
        origLen += e.num.length + 2 + e.code.length + 1;
        const row = [e.num, ...p.attrVals, ...(p.selfClosing ? [] : [p.text])].join('\t');
        rows.push(row);
        newLen += row.length + 1;
      }
      if (origLen - newLen >= 120 && newLen <= origLen * 0.85) {
        out.push(hdr, colHdr, ...rows);
        i = j;
        continue;
      }
    }
    for (let k = i; k < j; k++) emitSingle(entries[k]);
    i = j;
  }
}

export function foldSearchResults(lines, rules, ctx = {}) {
  if (!lines || lines.length < 3) return { lines, folded: false };
  // Never touch `read_file` outputs
  for (let i = 0; i < Math.min(5, lines.length); i++) {
    if (lines[i].startsWith('Showing lines ')) return { lines, folded: false };
  }

  const SINGLE_GREP_LINE_RE = /^(\d+(?:,\d+)*)([:-])([ \t]*)(.*)$/;
  const isTimestampLike = (num, rest) =>
    num.length <= 2 && /^\d{2}(?::\d{2})?(?:\.\d+)?(?:[\sZ+-]|$)/.test(rest);
  const matchSingleGrep = (line) => {
    const m = line.match(SINGLE_GREP_LINE_RE);
    if (!m) return null;
    if (isTimestampLike(m[1], m[4])) return null;
    return m;
  };

  const QUERY_HDR_RE = /^(## Query \d+ \[[a-z]+\] )(.+?)(\s+\(in ([^)]+)\))?$/;
  const hasQueryHdr = lines.some((l) => QUERY_HDR_RE.test(l));
  const isSearchCmd = Boolean(ctx.cmd && /batch_search|grep|\brg\b|\bag\b|\back\b/i.test(ctx.cmd));
  if (!hasQueryHdr) {
    if (isSearchCmd) {
      let matchLines = 0;
      let hasColon = false;
      for (let i = 0; i < lines.length && (matchLines < 3 || !hasColon); i++) {
        if (/^[ \t]*>?[ \t]*\d+:\s*\S/.test(lines[i])) {
          matchLines++;
          hasColon = true;
        } else {
          const sg = matchSingleGrep(lines[i]);
          if (sg) {
            matchLines++;
            if (sg[2] === ':') hasColon = true;
          }
        }
      }
      if (matchLines < 3 || !hasColon) return { lines, folded: false };
    } else {
      if (lines.length < 6) return { lines, folded: false };
      let nonEmpty = 0;
      let sgCount = 0;
      let indentCount = 0;
      let prevNum = 0;
      let monotonic = true;
      const bodySeen = new Set();
      let dupBodies = 0;
      for (const l of lines) {
        if (!l || l === '--') continue;
        nonEmpty++;
        const sg = matchSingleGrep(l);
        if (!sg) continue;
        sgCount++;
        const n = sg[1].includes(',') ? Number(sg[1].split(',')[0]) : Number(sg[1]);
        if (!Number.isFinite(n) || n < 1 || n < prevNum) {
          monotonic = false;
          break;
        }
        prevNum = n;
        if (sg[3].length >= 4) indentCount++;
        if (sg[2] === ':') {
          if (bodySeen.has(sg[4])) dupBodies++;
          else bodySeen.add(sg[4]);
        }
      }
      if (
        !monotonic ||
        sgCount < 6 ||
        sgCount < Math.ceil(nonEmpty * 0.75) ||
        (indentCount < 3 && dupBodies < 2)
      ) {
        return { lines, folded: false };
      }
    }
  }

  const FILE_HDR_RE = /^(?!\s)(?!\[)(?!##\s)(?!Created At:)(?!Completed At:)(\S+\.[A-Za-z0-9_]{1,12}|\S+[\/\\]\S+)$/;
  const ENCLOSING_HDR_RE =
    /^[ \t]*\[(?:(?:function|method|class|struct|enum|interface|trait|impl|module|object|namespace|type|def|fn|func|constructor|property|component|hook|section|block|rule|target|macro|protocol|extension|companion|record|union|typedef)\s+[^\]]+|[A-Za-z][\w-]*\s+[^\]]+\s+L\d+(?:-L?\d+)?)\]$/i;
  const ELLIPSIS_RE = /^[ \t]*\.\.\.$/;
  const MATCH_LINE_RE = /^([ \t]*)(>)?([ \t]*)(\d+(?:,\d+)*)([:-])([ \t]*)(.*)$/;
  let rawChars = 0;
  for (const l of lines) rawChars += l.length + 1;

  // Split into sections: preamble + one section per `## Query` (or single section if no query headers)
  const sections = [];
  let cur = { header: null, inPath: null, body: [] };
  for (const l of lines) {
    if (QUERY_HDR_RE.test(l)) {
      if (cur.header !== null || cur.body.length) sections.push(cur);
      let hdr = l;
      const qm = l.match(QUERY_HDR_RE);
      if (qm && l.length > 100 && qm[2].length > 64 && !qm[2].endsWith('…')) {
        hdr = `${qm[1]}${qm[2].slice(0, safePrefixEnd(qm[2], 61)).trimEnd()}…${qm[3] || ''}`;
      }
      const inPath = qm && qm[4] && /\.[A-Za-z0-9_]{1,12}$/.test(qm[4].trim()) ? qm[4].trim() : null;
      cur = { header: hdr, inPath, body: [] };
    } else {
      cur.body.push(l);
    }
  }
  if (cur.header !== null || cur.body.length) sections.push(cur);

  const out = [];
  const seenHits = new Map();
  const seenBlocks = new Map();
  let queryIdx = 0;
  for (const sec of sections) {
    if (sec.header !== null) {
      out.push(sec.header);
      const qNum = sec.header.match(/^## Query (\d+)/);
      queryIdx = qNum ? Number(qNum[1]) : queryIdx + 1;
    }
    // Group body into file blocks + loose lines
    const blocks = [];
    let curFile = null;
    const ensureImplicitFile = () => {
      if (!curFile && sec.inPath) {
        curFile = { path: sec.inPath, implicit: true, hasContext: false, entries: [] };
        blocks.push({ type: 'file', data: curFile });
      }
    };
    for (let li = 0; li < sec.body.length; li++) {
      const l = sec.body[li];
      if (curFile?.singleGrep) {
        if (l === '--') {
          curFile.hasContext = true;
          curFile.entries.push({ kind: 'ellipsis', raw: l });
          continue;
        }
        const sg = matchSingleGrep(l);
        if (sg) {
          const sep = sg[2];
          const code = sg[4];
          if (sep === '-' || code === '') curFile.hasContext = true;
          curFile.entries.push({
            kind: 'code',
            marker: '',
            num: sg[1],
            numInt: sg[1].includes(',') ? NaN : Number(sg[1]),
            sep,
            indent: sg[3],
            code,
            raw: l
          });
          continue;
        }
        curFile = null;
      }
      if (FILE_HDR_RE.test(l)) {
        curFile = { path: l, implicit: false, hasContext: false, entries: [] };
        blocks.push({ type: 'file', data: curFile });
      } else if ((curFile || sec.inPath) && ENCLOSING_HDR_RE.test(l)) {
        ensureImplicitFile();
        curFile.hasContext = true;
        curFile.entries.push({ kind: 'enclosing', text: l.trim(), raw: l });
      } else if (curFile && ELLIPSIS_RE.test(l)) {
        curFile.hasContext = true;
        curFile.entries.push({ kind: 'ellipsis', raw: l });
      } else if (curFile || sec.inPath) {
        const m = l.match(MATCH_LINE_RE);
        if (m && (m[6].length > 0 || m[7] === '') && (m[1].length > 0 || Boolean(m[2]) || curFile !== null)) {
          ensureImplicitFile();
          const marker = m[2] || '';
          const sep = m[5];
          const code = m[7];
          const rawLead = m[6];
          const codeIndent = rawLead.length > 0 ? rawLead.slice(1) : '';
          if (marker || sep === '-' || code === '') curFile.hasContext = true;
          curFile.entries.push({
            kind: 'code',
            marker,
            num: m[4],
            numInt: m[4].includes(',') ? NaN : Number(m[4]),
            sep,
            indent: codeIndent,
            code,
            raw: l
          });
        } else {
          curFile = null;
          blocks.push({ type: 'line', data: l });
        }
      } else if (sec.header === null && !sec.inPath && matchSingleGrep(l)) {
        let sgRun = 0;
        for (let k = li; k < sec.body.length && sgRun < 3; k++) {
          const sk = sec.body[k];
          if (sk === '--' || sk === '') continue;
          if (!matchSingleGrep(sk)) break;
          sgRun++;
        }
        if (sgRun >= 3) {
          const sg = matchSingleGrep(l);
          curFile = { path: '', implicit: true, singleGrep: true, hasContext: sg[2] === '-' || sg[4] === '', entries: [] };
          blocks.push({ type: 'file', data: curFile });
          curFile.entries.push({
            kind: 'code',
            marker: '',
            num: sg[1],
            numInt: sg[1].includes(',') ? NaN : Number(sg[1]),
            sep: sg[2],
            indent: sg[3],
            code: sg[4],
            raw: l
          });
        } else {
          blocks.push({ type: 'line', data: l });
        }
      } else {
        curFile = null;
        blocks.push({ type: 'line', data: l });
      }
    }

    // Count duplicate `import ` match lines across files in this query block
    const importMap = new Map();
    const basenames = new Map();
    for (const b of blocks) {
      if (b.type !== 'file') continue;
      const p = b.data.path;
      const bn = p.split('/').pop();
      basenames.set(bn, (basenames.get(bn) || 0) + 1);
      for (const e of b.data.entries) {
        if (e.kind === 'code' && e.sep === ':' && e.code.startsWith('import ') && (!b.data.hasContext || e.marker === '>')) {
          const list = importMap.get(e.code) || [];
          list.push({ path: p, num: e.num });
          importMap.set(e.code, list);
        }
      }
    }
    const hoistedImports = new Set();
    const hoistedLines = [];
    for (const [stmt, refs] of importMap.entries()) {
      if (refs.length >= 2) {
        hoistedImports.add(stmt);
        const refStr = refs
          .map((r) => {
            const parts = r.path.split('/');
            const bn = parts[parts.length - 1];
            const label = (basenames.get(bn) || 0) > 1 && parts.length >= 2 ? parts.slice(-2).join('/') : bn;
            return `${label}:${r.num}`;
          })
          .join(', ');
        hoistedLines.push(`[import ${stmt.slice(7)} -> ${refStr}]`);
      }
    }

    // Emit blocks with trimmed/dedented indentation, hoisted imports removed, and dedup
    const fileBlockCount = blocks.reduce((n, bl) => n + (bl.type === 'file' ? 1 : 0), 0);
    for (const b of blocks) {
      if (b.type === 'line') {
        out.push(b.data);
        continue;
      }
      const isHoisted = (e) =>
        e.kind === 'code' && e.sep === ':' && hoistedImports.has(e.code) && (!b.data.hasContext || e.marker === '>');
      const kept = b.data.entries.filter((e) => !isHoisted(e));
      if (b.data.entries.length > 0 && kept.length === 0) continue;
      const dupInPath =
        Boolean(sec.inPath) &&
        fileBlockCount === 1 &&
        b.data.path.length >= 28 &&
        b.data.path.replace(/\\/g, '/') === sec.inPath.replace(/\\/g, '/');
      if (!b.data.implicit && !dupInPath) out.push(b.data.path);
      if (kept.length === 0) continue;

      if (b.data.hasContext) {
        // Context / enclosing mode: split into contiguous runs, dedent each multi-line run preserving relative nesting
        const emitContextRun = (run) => {
          if (run.length === 0) return;
          if (run.length === 1) {
            const e = run[0];
            if (e.code === '') {
              out.push(`${e.marker}${e.num}${e.sep}`);
              return;
            }
            const hitKey = hasQueryHdr && e.sep === ':' && e.code.length >= 44 ? `${b.data.path}\0${e.num}\0${e.code}` : '';
            const prevQ = hitKey ? seenHits.get(hitKey) : 0;
            if (prevQ && prevQ !== queryIdx) {
              out.push(`${e.marker}${e.num}: (= see Q${prevQ})`);
            } else {
              if (hitKey && queryIdx) seenHits.set(hitKey, queryIdx);
              const gap = b.data.singleGrep && e.indent === '' ? '' : ' ';
              out.push(`${e.marker}${e.num}${e.sep}${gap}${e.code}`);
            }
            return;
          }

          // Cross-query identical contiguous block dedup (>=3 lines, >=140 chars)
          if (hasQueryHdr && run.length >= 3) {
            const firstNum = run[0].num;
            const lastNum = run[run.length - 1].num;
            const sigBody = run.map((e) => `${e.num}:${e.code}`).join('\n');
            if (sigBody.length >= 140) {
              const bKey = `${b.data.path}\0${firstNum}\0${lastNum}\0${sigBody}`;
              const prevQ = seenBlocks.get(bKey);
              if (prevQ && prevQ !== queryIdx) {
                out.push(`L${firstNum}-L${lastNum}: (= see Q${prevQ})`);
                return;
              }
              if (queryIdx) seenBlocks.set(bKey, queryIdx);
            }
          }

          // Compute common leading space indent across non-empty lines in this contiguous block
          let minSpaces = Infinity;
          let allSpaces = true;
          for (const e of run) {
            if (e.code === '') continue;
            if (e.indent.includes('\t')) {
              allSpaces = false;
              break;
            }
            if (e.indent.length < minSpaces) minSpaces = e.indent.length;
          }
          const stripN = allSpaces && Number.isFinite(minSpaces) ? minSpaces : 0;

          for (const e of run) {
            if (e.code === '') {
              out.push(`${e.marker}${e.num}${e.sep}`);
            } else {
              const relIndent = stripN > 0 ? e.indent.slice(stripN) : e.indent;
              const gap = b.data.singleGrep && stripN === 0 && e.indent === '' ? '' : ' ';
              out.push(`${e.marker}${e.num}${e.sep}${gap}${relIndent}${e.code}`);
            }
          }
        };

        let run = [];
        for (const e of kept) {
          if (e.kind !== 'code') {
            emitContextRun(run);
            run = [];
            out.push(e.kind === 'enclosing' ? e.text : (b.data.singleGrep ? '--' : '...'));
            continue;
          }
          if (
            run.length > 0 &&
            (!Number.isFinite(e.numInt) || !Number.isFinite(run[run.length - 1].numInt) || e.numInt !== run[run.length - 1].numInt + 1)
          ) {
            emitContextRun(run);
            run = [];
          }
          run.push(e);
        }
        emitContextRun(run);
        continue;
      }

      // Match-only mode: merge identical `:` match bodies, fold XML tag runs, cross-query dedup
      const codeCounts = new Map();
      const codeNums = new Map();
      for (const e of kept) {
        if (e.sep !== ':') continue;
        codeCounts.set(e.code, (codeCounts.get(e.code) || 0) + 1);
        const arr = codeNums.get(e.code) || [];
        arr.push(e.num);
        codeNums.set(e.code, arr);
      }
      const emittedCode = new Set();
      const emitSingle = (e) => {
        if (e.sep === ':' && (codeCounts.get(e.code) || 0) >= 2) {
          if (emittedCode.has(e.code)) return;
          emittedCode.add(e.code);
          out.push(`${codeNums.get(e.code).join(',')}: ${e.code}`);
        } else {
          const hitKey = hasQueryHdr && e.sep === ':' && e.code.length >= 44 ? `${b.data.path}\0${e.num}\0${e.code}` : '';
          const prevQ = hitKey ? seenHits.get(hitKey) : 0;
          if (prevQ && prevQ !== queryIdx) {
            out.push(`${e.num}: (= see Q${prevQ})`);
          } else {
            if (hitKey && queryIdx) seenHits.set(hitKey, queryIdx);
            const gap = b.data.singleGrep && e.indent === '' ? '' : ' ';
            out.push(`${e.num}${e.sep}${gap}${e.code}`);
          }
        }
      };
      emitWithSearchXmlRuns(kept, out, emitSingle);
    }
    for (const hl of hoistedLines) out.push(hl);
  }

  let outChars = 0;
  for (const l of out) outChars += l.length + 1;
  if (outChars >= rawChars) return { lines, folded: false };
  rules.add('search-compact');
  return { lines: out, folded: true };
}

function splitCsvRow(line) {
  const cells = [];
  let i = 0;
  const n = line.length;
  while (i <= n) {
    if (i < n && line[i] === '"') {
      let j = i + 1;
      while (j < n) {
        if (line[j] === '"') {
          if (j + 1 < n && line[j + 1] === '"') {
            j += 2;
            continue;
          }
          break;
        }
        j++;
      }
      if (j >= n) return null; // unclosed quote
      cells.push({ raw: line.slice(i, j + 1), val: line.slice(i + 1, j).replace(/""/g, '"'), quoted: true });
      i = j + 1;
      if (i < n && line[i] === ',') i++;
      else if (i === n) break;
      else return null;
    } else {
      const nextComma = line.indexOf(',', i);
      if (nextComma === -1) {
        const raw = line.slice(i);
        cells.push({ raw, val: raw, quoted: false });
        break;
      }
      const raw = line.slice(i, nextComma);
      cells.push({ raw, val: raw, quoted: false });
      i = nextComma + 1;
    }
  }
  return cells;
}

/**
 * STRICT (100% reversible): Dictionary-folds repeated long exact cell values (`$C1..$C8`)
 * and uniform ISO timestamp date prefixes (`col(ts)=2026-02-23T*`) inside CSV/TSV tables.
 */
export function foldDelimitedTableDict(lines, rules) {
  if (lines.length < 10) return lines;
  const firstNonEmpty = lines.find((l) => l.trim().length > 0) || '';
  if (
    firstNonEmpty.startsWith('[csv-dict ') ||
    firstNonEmpty.startsWith('[tsv-dict ') ||
    firstNonEmpty.startsWith('[JSON') ||
    firstNonEmpty.startsWith('{') ||
    firstNonEmpty.startsWith('[') ||
    firstNonEmpty.startsWith('+') ||
    firstNonEmpty.startsWith('-') ||
    firstNonEmpty.startsWith('|')
  ) {
    return lines;
  }

  // Probe delimiter on first 20 non-empty lines
  const sample = [];
  for (let i = 0; i < lines.length && sample.length < 20; i++) {
    if (lines[i].trim().length > 0) sample.push(lines[i]);
  }
  if (sample.length < 8) return lines;

  const probe = (delim) => {
    const counts = new Map();
    for (const l of sample) {
      const cells = delim === '\t' ? l.split('\t').map((raw) => ({ raw, val: raw, quoted: false })) : splitCsvRow(l);
      if (!cells || cells.length < 3 || cells.length > 64) continue;
      counts.set(cells.length, (counts.get(cells.length) || 0) + 1);
    }
    let bestCols = 0;
    let bestCnt = 0;
    for (const [c, cnt] of counts.entries()) {
      if (cnt > bestCnt) {
        bestCols = c;
        bestCnt = cnt;
      }
    }
    return bestCnt >= Math.ceil(sample.length * 0.8) ? bestCols : 0;
  };

  let delim = ',';
  let colCount = probe(',');
  if (!colCount) {
    delim = '\t';
    colCount = probe('\t');
  }
  if (!colCount) return lines;

  const parsedRows = new Array(lines.length);
  let matchedRowCount = 0;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l || l.trim().length === 0) {
      parsedRows[i] = null;
      continue;
    }
    const cells = delim === '\t' ? l.split('\t').map((raw) => ({ raw, val: raw, quoted: false })) : splitCsvRow(l);
    if (cells && cells.length === colCount) {
      parsedRows[i] = cells;
      matchedRowCount++;
    } else {
      parsedRows[i] = null;
    }
  }
  if (matchedRowCount < 8) return lines;

  // Detect header row (first matching row with no numeric-only or ISO timestamp cells)
  const firstIdx = parsedRows.findIndex(Boolean);
  const firstCells = parsedRows[firstIdx];
  const looksHeader = firstCells.every((c) => !/^(?:\d+(?:\.\d+)?|\d{4}-\d{2}-\d{2}[T ])/.test(c.val.trim()));
  const dataStart = looksHeader ? firstIdx + 1 : firstIdx;
  const headerNames = looksHeader ? firstCells.map((c) => c.val.trim()) : null;

  // Pass A: repeated long exact cell values
  const cellCounts = new Map();
  let fullTextProbe = '';
  for (let i = dataStart; i < lines.length; i++) {
    const row = parsedRows[i];
    if (!row) continue;
    fullTextProbe += lines[i] + '\n';
    for (let c = 0; c < colCount; c++) {
      const v = row[c].val;
      if (v.length >= 18 && v.length <= 800) {
        cellCounts.set(v, (cellCounts.get(v) || 0) + 1);
      }
    }
  }

  const ranked = [...cellCounts.entries()]
    .map(([val, cnt]) => {
      const estTok = estimateMinBpeTokens(val);
      const tokSav = (estTok - 3) * cnt - (estTok + 6);
      return { val, cnt, sav: (val.length - 4) * cnt - (val.length + 12), tokSav };
    })
    .filter((x) => x.cnt >= 4 && x.sav >= 120 && x.tokSav >= 3)
    .sort((a, b) => b.sav - a.sav);

  const valMap = new Map();
  const legendEntries = [];
  const chosenVals = [];
  let nextTagIdx = 1;
  for (const item of ranked) {
    if (chosenVals.length >= 8) break;
    if (chosenVals.some((c) => c === item.val)) continue;
    let tag = '';
    while (nextTagIdx <= 20) {
      const cand = `$C${nextTagIdx++}`;
      if (!fullTextProbe.includes(cand)) {
        tag = cand;
        break;
      }
    }
    if (!tag) break;
    valMap.set(item.val, tag);
    chosenVals.push(item.val);
    legendEntries.push(`${tag}=${item.val}`);
  }

  // Pass B: uniform ISO timestamp date prefix in a column
  const ISO_CELL_RE = /^(\d{4}-\d{2}-\d{2}[T ])(\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)$/;
  const colPrefix = new Array(colCount).fill('');
  let dataRowCount = 0;
  for (let i = dataStart; i < lines.length; i++) if (parsedRows[i]) dataRowCount++;

  if (dataRowCount >= 10) {
    for (let c = 0; c < colCount; c++) {
      const pfxCounts = new Map();
      for (let i = dataStart; i < lines.length; i++) {
        const row = parsedRows[i];
        if (!row) continue;
        const m = row[c].val.match(ISO_CELL_RE);
        if (m) pfxCounts.set(m[1], (pfxCounts.get(m[1]) || 0) + 1);
      }
      let bestP = '';
      let bestCnt = 0;
      for (const [p, cnt] of pfxCounts.entries()) {
        if (cnt > bestCnt) {
          bestP = p;
          bestCnt = cnt;
        }
      }
      if (bestCnt >= 10 && bestCnt >= dataRowCount * 0.85) {
        colPrefix[c] = bestP;
        const colLabel = headerNames?.[c] || String(c);
        legendEntries.push(`col(${colLabel})=${bestP}*`);
      }
    }
  }

  if (!legendEntries.length) return lines;

  const out = new Array(lines.length);
  let rawLen = 0;
  let newLen = 0;
  for (let i = 0; i < lines.length; i++) {
    rawLen += lines[i].length + 1;
    const row = parsedRows[i];
    if (!row || i < dataStart) {
      out[i] = lines[i];
      newLen += lines[i].length + 1;
      continue;
    }
    let rowChanged = false;
    const parts = new Array(colCount);
    for (let c = 0; c < colCount; c++) {
      const cell = row[c];
      const tag = valMap.get(cell.val);
      if (tag) {
        parts[c] = tag;
        rowChanged = true;
      } else if (colPrefix[c] && cell.val.startsWith(colPrefix[c]) && ISO_CELL_RE.test(cell.val)) {
        parts[c] = cell.val.slice(colPrefix[c].length);
        rowChanged = true;
      } else {
        parts[c] = cell.raw;
      }
    }
    const rebuilt = rowChanged ? parts.join(delim) : lines[i];
    out[i] = rebuilt;
    newLen += rebuilt.length + 1;
  }

  const label = delim === '\t' ? 'tsv-dict' : 'csv-dict';
  const joinedLegend = legendEntries.join(' | ');
  const legendLines =
    joinedLegend.length <= 240
      ? [`[${label} ${joinedLegend}]`]
      : legendEntries.map((e) => `[${label} ${e}]`);
  const legendLen = legendLines.reduce((s, l) => s + l.length + 1, 0);

  if (rawLen - (newLen + legendLen) < 120 || newLen + legendLen >= rawLen * 0.94) {
    return lines;
  }

  rules.add('csv-dict');
  return [...legendLines, ...out];
}

const PREFIX_SKIP_LINE_RE = /^(?:\s*$|\s*[[\]{}<|]|  \.\.\. \()/;
const PREFIX_DIAG_PROTECT_RE = /\b(?:error|err|fail|failed|failure|fatal|panic|exception|traceback|warn|warning)\b/i;

function longestWsBoundedPrefix(a, b) {
  const lim = Math.min(a.length, b.length);
  let k = 0;
  while (k < lim && a[k] === b[k]) k++;
  // Snap back to last whitespace boundary
  while (k > 0 && a[k - 1] !== ' ' && a[k - 1] !== '\t') k--;
  return a.slice(0, k);
}

/**
 * STRICT (100% reversible): Groups contiguous runs (>=5 lines) sharing a long
 * whitespace-bounded common prefix (>=16 chars) under a `[prefix (N lines) | <prefix>]` header.
 * Never folds error/warning/diagnostic lines or already-grouped blocks.
 */
export function foldRepeatedLinePrefixes(lines, rules) {
  if (lines.length < 6) return lines;

  const out = [];
  let changed = false;

  for (let i = 0; i < lines.length; ) {
    const cur = lines[i];
    // Idempotency guard: skip existing `[prefix (N lines) | ...]` blocks verbatim
    if (cur.startsWith('[prefix (')) {
      out.push(cur);
      i++;
      while (i < lines.length && lines[i].startsWith('  ')) {
        out.push(lines[i++]);
      }
      continue;
    }

    if (cur.length < 20 || PREFIX_SKIP_LINE_RE.test(cur) || PREFIX_DIAG_PROTECT_RE.test(cur)) {
      out.push(cur);
      i++;
      continue;
    }

    // Try extending a contiguous run sharing a >=16-char ws-bounded prefix
    if (i + 4 >= lines.length) {
      out.push(cur);
      i++;
      continue;
    }
    let pfx = longestWsBoundedPrefix(cur, lines[i + 1]);
    if (pfx.length < 16 || pfx.trim().length < 10 || PREFIX_SKIP_LINE_RE.test(lines[i + 1]) || PREFIX_DIAG_PROTECT_RE.test(lines[i + 1])) {
      out.push(cur);
      i++;
      continue;
    }

    let j = i + 2;
    let bestPfx = pfx;
    while (j < lines.length) {
      const lj = lines[j];
      if (lj.length < 20 || PREFIX_SKIP_LINE_RE.test(lj) || PREFIX_DIAG_PROTECT_RE.test(lj)) break;
      const nextPfx = longestWsBoundedPrefix(bestPfx, lj);
      if (nextPfx.length < 16 || nextPfx.trim().length < 10) break;
      if (cur.length - nextPfx.length < 2 || lj.length - nextPfx.length < 2) break;
      bestPfx = nextPfx;
      j++;
    }

    const runLen = j - i;
    if (runLen >= 5) {
      let valid = true;
      let origLen = 0;
      for (let k = i; k < j; k++) {
        if (lines[k].length - bestPfx.length < 2) {
          valid = false;
          break;
        }
        origLen += lines[k].length + 1;
      }
      const estSav = (bestPfx.length - 2) * runLen - (bestPfx.length + 18);
      const pfxTok = estimateMinBpeTokens(bestPfx);
      const estTokSav = (pfxTok - 1) * runLen - (pfxTok + 8);
      if (valid && estSav >= 120 && estTokSav >= 3) {
        const hdr = `[prefix (${runLen} lines) | ${bestPfx}]`;
        const body = [];
        let newLen = hdr.length + 1;
        for (let k = i; k < j; k++) {
          const item = `  ${lines[k].slice(bestPfx.length)}`;
          body.push(item);
          newLen += item.length + 1;
        }
        if (newLen < origLen * 0.80) {
          rules.add('prefix-group');
          changed = true;
          out.push(hdr, ...body);
          i = j;
          continue;
        }
      }
    }

    out.push(cur);
    i++;
  }

  return changed ? out : lines;
}
