/**
 * Category: binary_re (7 hexdump, ELF64, disasm & javap rules). Pure zero-IO.
 */

export const HEX_UNIFORM_RE = /^([ \t]*(?:0x)?[0-9a-fA-F]{4,16}[:\s]+)([0fF\s]{20,})(?:\|?[.\xffÿ]+\|?)?\s*$/;

export function matchUniformHexLine(line) {
  if (line.length > 260) return null;
  const m = line.match(HEX_UNIFORM_RE);
  if (!m) return null;
  const h = m[2].replace(/\s+/g, '').toLowerCase();
  if (h.length >= 16 && (/^0+$/.test(h) || /^f+$/.test(h))) {
    return { addr: m[1].trim().replace(/:$/, ''), byte: h[0] === '0' ? '00' : 'FF' };
  }
  return null;
}

function trimHex16(hex) {
  return hex.replace(/^0+(?=[0-9a-fA-F])/, '');
}

/**
 * STRICT (100% reversible): Strips redundant leading zero padding on 16-hex-digit ELF64 addresses/sizes
 * across objdump headers, nm/llvm-nm, objdump -T, readelf -s/--dyn-syms, readelf -d, and readelf -S.
 * Never touches MD5/SHA/UUID/hexdump lines.
 */
export function foldElfLeadingZeros(lines, rules) {
  const DISASM_HDR_RE = /^(\s*)0{4,}([0-9a-fA-F]+)(\s+<.+>:)$/;
  const READELF_D_RE = /^(\s*0x)0{4,}([0-9a-fA-F]+)(\s+\([A-Z0-9_]+\)\s+.+)$/;
  const OBJDUMP_T_RE = /^0{4,}([0-9a-fA-F]+)\s+([a-zA-Z][a-zA-Z ]{0,8}?)\s+(\*UND\*|\.[A-Za-z0-9._-]+)\s+0{4,}([0-9a-fA-F]+)\s+(\S.*)$/;
  const NM_RE = /^0{4,}([0-9a-fA-F]+)(?:\s+0{4,}([0-9a-fA-F]+))?\s+([A-Za-z?])\s+(\S.*)$/;
  const READELF_S_RE = /^(\s*\d+:)\s+0{4,}([0-9a-fA-F]+)\s+(\d+)\s+([A-Z0-9_]+)\s+([A-Z0-9_]+)\s+([A-Z0-9_]+)\s+(\S+)\s+(\S.*)$/;
  const READELF_SEC_RE = /^(\s*\[\s*\d+\]\s+\S+\s+[A-Z0-9_]+\s+)0{4,}([0-9a-fA-F]+)(\s+.+)$/;

  let nmCount = 0;
  let objTCount = 0;
  let relfSCount = 0;
  let relfDCount = 0;
  let relfSecCount = 0;
  for (const l of lines) {
    if (l.length < 18) continue;
    if (OBJDUMP_T_RE.test(l)) objTCount++;
    else if (NM_RE.test(l)) nmCount++;
    else if (READELF_S_RE.test(l)) relfSCount++;
    else if (READELF_D_RE.test(l)) relfDCount++;
    else if (READELF_SEC_RE.test(l)) relfSecCount++;
  }

  let changed = false;
  const out = lines.map((l) => {
    let m;
    if ((m = l.match(DISASM_HDR_RE))) {
      changed = true;
      return `${m[1]}${trimHex16(m[2])}${m[3]}`;
    }
    if (relfDCount >= 2 && (m = l.match(READELF_D_RE))) {
      changed = true;
      return `${m[1]}${trimHex16(m[2])}${m[3]}`;
    }
    if (objTCount >= 3 && (m = l.match(OBJDUMP_T_RE))) {
      changed = true;
      const flags = m[2].replace(/\s+/g, ' ').trim();
      return `${trimHex16(m[1])} ${flags} ${m[3]} ${trimHex16(m[4])} ${m[5]}`;
    }
    if (nmCount >= 3 && (m = l.match(NM_RE))) {
      changed = true;
      const addr = trimHex16(m[1]);
      const sz = m[2] ? ` ${trimHex16(m[2])}` : '';
      return `${addr}${sz} ${m[3]} ${m[4]}`;
    }
    if (relfSCount >= 3 && (m = l.match(READELF_S_RE))) {
      changed = true;
      return `${m[1].trimStart()} ${trimHex16(m[2])} ${m[3]} ${m[4]} ${m[5]} ${m[6]} ${m[7]} ${m[8]}`;
    }
    if (relfSecCount >= 3 && (m = l.match(READELF_SEC_RE))) {
      changed = true;
      return `${m[1]}${trimHex16(m[2])}${m[3]}`;
    }
    return l;
  });

  // Collapse runs of >=3 consecutive `0x1 (NEEDED) Shared library: [...]` lines into a single lossless line
  const NEEDED_RE = /^(\s*0x1\s+\(NEEDED\)\s+)Shared library:\s+\[([^\]]+)\]\s*$/;
  const collapsed = [];
  for (let i = 0; i < out.length; ) {
    const m0 = out[i].match(NEEDED_RE);
    if (m0) {
      const libs = [m0[2]];
      let j = i + 1;
      while (j < out.length) {
        const mj = out[j].match(NEEDED_RE);
        if (!mj) break;
        libs.push(mj[2]);
        j++;
      }
      if (libs.length >= 3) {
        changed = true;
        collapsed.push(`${m0[1]}Shared libraries (${libs.length}): ${libs.join(', ')}`);
      } else {
        for (let k = i; k < j; k++) collapsed.push(out[k]);
      }
      i = j;
    } else {
      collapsed.push(out[i++]);
    }
  }

  if (changed) rules.add('elf-zeros');
  return collapsed;
}

/**
 * STRICT (100% reversible): Folds repeated current-function symbol names inside disassembly branch targets
 * (`<LongCppFuncName+0x3a4>` -> `<.+0x3a4>`), plus headerless repeated `<Sym+0x...>` targets (`$F1`, `$F2`).
 */
export function foldDisasmSelfSymbols(lines, rules) {
  const HDR_RE = /^\s*(?:0x)?[0-9a-fA-F]{4,16}\s+<(.+)>:\s*$/;
  const DISASM_ADDR_RE = /^(?:\s*|[^|\n]{1,64}\|\s*|\s*\d+[:-]\s+)(?:0x)?[0-9a-fA-F]{3,16}:\s+/;
  const TARGET_RE = /<([^<>]+?)\+(0x[0-9a-fA-F]+)>/g;

  let curSym = '';
  let usedDot = false;
  const pass1 = lines.map((line) => {
    const hm = line.match(HDR_RE);
    if (hm) {
      curSym = hm[1];
      return line;
    }
    if (curSym.length >= 10 && DISASM_ADDR_RE.test(line)) {
      const needle = `<${curSym}+0x`;
      if (line.includes(needle)) {
        usedDot = true;
        return line.split(needle).join('<.+0x');
      }
    }
    return line;
  });

  // Fallback for headerless/grepped disasm where `<LongSym+0x...>` repeats >=3 times
  const counts = new Map();
  for (const line of pass1) {
    if (!DISASM_ADDR_RE.test(line) || !line.includes('+0x')) continue;
    TARGET_RE.lastIndex = 0;
    let m;
    while ((m = TARGET_RE.exec(line)) !== null) {
      const sym = m[1];
      if (sym !== '.' && sym.length >= 14) {
        counts.set(sym, (counts.get(sym) || 0) + 1);
      }
    }
  }

  const ranked = [...counts.entries()]
    .map(([sym, cnt]) => ({ sym, cnt, sav: (sym.length - 3) * cnt - (sym.length + 10) }))
    .filter((x) => x.cnt >= 3 && x.sav >= 50)
    .sort((a, b) => b.sav - a.sav)
    .slice(0, 2);

  const legends = [];
  if (usedDot) legends.push('. = current fn');

  let out = pass1;
  if (ranked.length) {
    const joined = out.join('\n');
    const subs = [];
    for (let k = 0; k < ranked.length; k++) {
      const tag = `$F${k + 1}`;
      if (!joined.includes(tag)) {
        subs.push({ sym: ranked[k].sym, tag });
        legends.push(`${tag} = ${ranked[k].sym}`);
      }
    }
    if (subs.length) {
      out = out.map((line) => {
        if (!DISASM_ADDR_RE.test(line)) return line;
        let cur = line;
        for (const s of subs) {
          const needle = `<${s.sym}+0x`;
          if (cur.includes(needle)) cur = cur.split(needle).join(`<${s.tag}+0x`);
        }
        return cur;
      });
    }
  }

  if (legends.length) {
    rules.add('disasm-self-sym');
    return [`[${legends.join(' | ')}]`, ...out];
  }
  return out;
}

/**
 * STRICT (100% reversible): Collapses >=3 consecutive alignment `nop` / `int3` instructions in disasm.
 */
export function foldDisasmNopSleds(lines, rules) {
  const NOP_RE = /^\s*((?:0x)?[0-9a-fA-F]{3,16}):(?:\s+(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{2}(?:\s+[0-9a-fA-F]{2}){0,7}))?\s+(nop|int3|udf\s+#0x0)\s*$/;
  const out = [];
  for (let i = 0; i < lines.length; ) {
    const m0 = lines[i].match(NOP_RE);
    if (m0) {
      let j = i + 1;
      let lastAddr = m0[1];
      while (j < lines.length) {
        const mj = lines[j].match(NOP_RE);
        if (!mj || mj[2] !== m0[2]) break;
        lastAddr = mj[1];
        j++;
      }
      if (j - i >= 3) {
        rules.add('disasm-nop-sled');
        out.push(lines[i]);
        out.push(`  ... (${j - i - 2} more ${m0[2]} instructions: ${m0[1]}..${lastAddr})`);
        out.push(lines[j - 1]);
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
 * SMART (perceptually lossless, backed by raw recall cache):
 * Strips raw machine-code hex opcode column from ARM64/ARM32/RISC-V/x86_64 disassembly lines
 * while keeping exact addresses, mnemonics, operands, comments (>=10), and data pseudo-ops (.word/.inst).
 */
export function foldDisasmOpcodes(lines, rules) {
  // Matches:
  //   ARM64/ARM32/RISC-V: `  344ec: 52800080   \tmov\tw0, #0x4 // =4`
  //   Thumb-2:            `  1004: f000 f801 \tbl\t...`
  //   x86/x86_64:         `  401000: 48 89 e5  \tmov\trbp, rsp`
  //   radare2 (`pdf`/`pd`): `0x0013b1ec      3f2303d5                           paciasp`
  //   Optional prefix:    `dap_cpdp_init | 149160: ...` OR grep -n -C `23-  16ee60: ...` / `25:  16ee68: ...`
  const DISASM_RE =
    /^(\s*(?:[^|\n]{1,64}\|\s*|\d+[:-]\s+|[│├└┌─<>]+\s+)?)((?:(?:0x)?[0-9a-fA-F]{3,16}:)\s+|(?:0x[0-9a-fA-F]{4,16})\s{2,})(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{4}(?:\s+[0-9a-fA-F]{4})?|[0-9a-fA-F]{2}(?:\s+[0-9a-fA-F]{2}){0,14})(?:\s*\t|\s{2,})([a-zA-Z_.][a-zA-Z0-9_.]*(?:[\t ]+.*)?)$/;
  const DATA_PSEUDO_RE = /^(?:\.word|\.short|\.byte|\.long|\.quad|\.hword|\.inst|udf|<unknown>|\(bad\))\b/i;
  const HEXDUMP_GUARD_RE = /\|.{8,16}\|\s*$/;
  const NON_HEX_MNEM_RE = /[^0-9a-fA-F]/;

  const matches = lines.map((l) => {
    if (l.length > 420 || HEXDUMP_GUARD_RE.test(l)) return null;
    const m = l.match(DISASM_RE);
    if (!m) return null;
    const rest = m[3];
    const mnem = rest.split(/[\t ]/, 1)[0];
    if (DATA_PSEUDO_RE.test(mnem)) return null;
    const rawPrefix = m[1].trim();
    const prefix = rawPrefix ? `${rawPrefix} ` : '';
    return { prefix, addr: m[2].trim(), rest, mnem };
  });

  const validMatches = matches.filter(Boolean);
  if (validMatches.length < 6) return { lines, folded: false };
  // Ensure block really has assembly mnemonics (not hex pairs like `aa bb cc`)
  const nonHexMnems = validMatches.filter((m) => NON_HEX_MNEM_RE.test(m.mnem)).length;
  if (nonHexMnems < 4) return { lines, folded: false };

  const out = lines.map((l, idx) => {
    const m = matches[idx];
    if (!m) return l;
    let body = m.rest.replace(/\t+/g, ' ');
    // Strip trivial 1-digit decimal comment (`#0x4  // =4`) while keeping useful >=10 comments (`#0x20 // =32`)
    body = body.replace(/(#0x[0-9a-fA-F])\s+\/\/\s*=[0-9]\s*$/, '$1');
    return `${m.prefix}${m.addr} ${body}`;
  });

  rules.add('disasm-opcodes');
  return { lines: ['[disasm: raw opcodes omitted]', ...out], folded: true };
}

/**
 * SMART: Folds `javap -v` / `javap -c` boilerplate sections (`Constant pool:`, `LineNumberTable:`, `StackMapTable:`)
 * while preserving 100% of class/field/method signatures, `LocalVariableTable`, annotations, and bytecode instructions
 * (where `javap` already prints resolved `// Method ...` constant comments inline).
 */
export function foldJavapBoilerplate(lines, rules) {
  const CP_ENTRY_RE = /^\s*#\d+\s+=\s+[A-Z][A-Za-z0-9_]*\b/;
  const LINE_NUM_RE = /^\s*line\s+\d+:\s+\d+\s*$/;
  const STACK_MAP_BODY_RE = /^\s*(?:frame_type\s*=|offset_delta\s*=|locals\s*=|stack\s*=)/;

  const hasCodeSection = lines.some((l) => /^\s*Code:\s*$/.test(l));
  let folded = false;
  const out = [];

  for (let i = 0; i < lines.length; ) {
    // 1. Constant pool (only collapse when bytecode `Code:` is present — never hide standalone constant pool dumps)
    if (hasCodeSection && lines[i].trim() === 'Constant pool:' && i + 1 < lines.length && CP_ENTRY_RE.test(lines[i + 1])) {
      let j = i + 1;
      while (j < lines.length && CP_ENTRY_RE.test(lines[j])) j++;
      const count = j - (i + 1);
      if (count >= 20) {
        rules.add('javap-boiler');
        folded = true;
        out.push(
          lines[i],
          lines[i + 1],
          `   ... (${count - 2} Constant pool entries omitted — resolved inline on bytecode)`,
          lines[j - 1]
        );
        i = j;
        continue;
      }
    }

    // 2. LineNumberTable:
    if (lines[i].trim() === 'LineNumberTable:' && i + 1 < lines.length && LINE_NUM_RE.test(lines[i + 1])) {
      let j = i + 1;
      while (j < lines.length && LINE_NUM_RE.test(lines[j])) j++;
      const count = j - (i + 1);
      if (count >= 6) {
        rules.add('javap-boiler');
        folded = true;
        out.push(`${lines[i]} (${count} entries: ${lines[i + 1].trim()} .. ${lines[j - 1].trim()})`);
        i = j;
        continue;
      }
    }

    // 3. StackMapTable:
    if (/^\s*StackMapTable:\s+number_of_entries\s*=\s*\d+/.test(lines[i])) {
      let j = i + 1;
      while (j < lines.length && STACK_MAP_BODY_RE.test(lines[j])) j++;
      if (j - (i + 1) >= 5) {
        rules.add('javap-boiler');
        folded = true;
        out.push(`${lines[i]} (frames omitted)`);
        i = j;
        continue;
      }
    }

    out.push(lines[i++]);
  }

  return { lines: folded ? out : lines, folded };
}
