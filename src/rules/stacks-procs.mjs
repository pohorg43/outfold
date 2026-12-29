/**
 * Category: stacks_processes (3 stacktrace & process noise rules). Pure zero-IO.
 */

function extractVendorPathAliases(lines, vendorRe) {
  const aliases = [];
  for (let i = 0; i < Math.min(4, lines.length); i++) {
    const m = lines[i]?.match(/^\[(.+)\]$/);
    if (!m) continue;
    for (const part of m[1].split(' | ')) {
      const eq = part.indexOf(' = ');
      if (eq <= 0) continue;
      const k = part.slice(0, eq).trim();
      const v = part.slice(eq + 3).trim();
      if (/^\$P\d*$/.test(k) && vendorRe.test(`${v}/`)) aliases.push(k);
    }
  }
  return aliases;
}

export function foldPythonTracebacks(lines, rules) {
  if (!lines.some((l) => l.startsWith('Traceback (most recent call last):'))) return lines;

  const PY_VENDOR_PATH_RE = /(?:site-packages|dist-packages|\/usr\/lib\/python|\/lib\/python\d|[\\/]Python\d+[\\/]Lib[\\/]|[\\/]lib[\\/]python\d)/i;
  const vendorAliases = extractVendorPathAliases(lines, PY_VENDOR_PATH_RE);
  const out = [];
  let vendorFrames = [];

  const flushVendor = () => {
    if (vendorFrames.length >= 4) {
      rules.add('tb-vendor');
      out.push(...vendorFrames[0]);
      out.push(`  ... (${vendorFrames.length - 2} middle stdlib/site-packages frames omitted)`);
      out.push(...vendorFrames[vendorFrames.length - 1]);
    } else {
      for (const f of vendorFrames) out.push(...f);
    }
    vendorFrames = [];
  };

  for (let i = 0; i < lines.length; ) {
    const l = lines[i];
    const isFileLine = /^\s{2}File "/.test(l);
    const isVendorFile =
      isFileLine &&
      (PY_VENDOR_PATH_RE.test(l) || vendorAliases.some((a) => l.includes(`"${a}/`) || l.includes(`"${a}\\`)));
    if (isVendorFile) {
      const frameLines = [l];
      let j = i + 1;
      // Consume single-line AND Python 3.13/3.14 multi-line frame bodies (`    code`, `    ...<N lines>...`, `    ~~~^^^`)
      // Frame headers always use 2 leading spaces (`  File "..."`), frame bodies use 4+ spaces, and exception lines start at col 0.
      while (j < lines.length && /^ {4,}\S/.test(lines[j]) && !/^\s{2}File "/.test(lines[j])) {
        frameLines.push(lines[j]);
        j++;
      }
      vendorFrames.push(frameLines);
      i = j;
    } else {
      flushVendor();
      out.push(l);
      i++;
    }
  }
  flushVendor();
  return out;
}

export function foldJvmStackTraces(lines, rules) {
  const JVM_VENDOR_RE =
    /^(?:\s*(?:\d+[:-]\s*)?(?:(?:(?:\d{2}-\d{2}\s+)?(?:\d{2}:\d{2}:)?\d{2}\.\d{3}\s+(?:\d+\s+){0,2})?(?:[VDIWEFA]\s+[^:\n]{1,48}:|[VDIWEFA]\/[^:\n]{1,48}:)\s+))?\s*at\s+(?:org\.gradle\.|java\.base\/|java\.lang\.reflect\.|jdk\.internal\.|sun\.reflect\.|org\.jetbrains\.kotlin\.compiler\.|com\.android\.build\.gradle\.internal\.|androidx\.compose\.runtime\.internal\.|org\.junit\.|junit\.framework\.|org\.robolectric\.internal\.|org\.testng\.|kotlinx\.coroutines\.(?:scheduling\.|DispatchedTask)|android\.os\.(?:Looper\.|Handler\.dispatchMessage|Parcel\.)|android\.view\.(?:IWindowSession|ViewRootImpl)|android\.app\.ActivityThread\.|com\.android\.internal\.os\.(?:ZygoteInit|RuntimeInit))/;
  const out = [];
  let buf = [];
  const flush = () => {
    if (buf.length >= 4) {
      rules.add('tb-vendor');
      out.push(`\t... (${buf.length} Gradle/JVM framework frames omitted)`);
    } else {
      out.push(...buf);
    }
    buf = [];
  };
  for (const l of lines) {
    if (JVM_VENDOR_RE.test(l)) buf.push(l);
    else {
      flush();
      out.push(l);
    }
  }
  flush();
  return out;
}

export function foldNodeStackTraces(lines, rules) {
  const NODE_VENDOR_PATH_RE = /node_modules[\\/]/;
  const vendorAliases = extractVendorPathAliases(lines, NODE_VENDOR_PATH_RE);
  const isNodeVendorLine = (l) =>
    /^\s+at\s+.*(?:\(node:|node:internal\/|node_modules[\\/])/.test(l) ||
    (/^\s+at\s+/.test(l) && vendorAliases.some((a) => l.includes(`${a}/`) || l.includes(`${a}\\`)));

  const out = [];
  let vendorBuf = [];
  const flushVendor = () => {
    if (vendorBuf.length >= 3) {
      rules.add('tb-vendor');
      out.push(`    ... (${vendorBuf.length} node_modules/node:internal frames omitted)`);
    } else {
      out.push(...vendorBuf);
    }
    vendorBuf = [];
  };

  for (const l of lines) {
    if (isNodeVendorLine(l)) {
      vendorBuf.push(l);
    } else {
      flushVendor();
      out.push(l);
    }
  }
  flushVendor();
  return out;
}

/**
 * SMART: Removes outfold's own wrapper subshell rows (`AGY_FILTER_META=... lossless-filter.mjs`)
 * from `ps` process listings, and collapses bursts of >=4 JVM `--add-opens`/`--add-exports` ALL-UNNAMED flags.
 */
export function foldPsAndJvmNoise(lines, rules, allow = () => true) {
  const PS_ROW_RE = /^\s*(?:[A-Za-z0-9_+-]+\s+\d+\s+\d+\s+|\d+\s+(?:pts\/\S+|\?|tty\S*)\s+)/;
  let folded = false;

  let curLines = lines;
  if (allow('ps-self-wrapper')) {
    const nonSelf = lines.filter((l) => {
      if (!PS_ROW_RE.test(l)) return true;
      const isOldSelf = l.includes('AGY_FILTER_META=') && l.includes('lossless-filter.mjs');
      const isNewSelf = l.includes('outfold.mjs') && l.includes('_exec-job');
      return !(isOldSelf || isNewSelf);
    });
    if (nonSelf.length < lines.length && nonSelf.some((l) => l.trim().length > 0)) {
      rules.add('ps-self-wrapper');
      curLines = nonSelf;
    }
  }

  if (!allow('jvm-flags')) return { lines: curLines, folded };
  const ADD_OPENS_RUN_RE = /(?:--add-(?:opens|exports)(?:=|\s+)\S+=ALL-UNNAMED(?:\s+|$)){4,}/g;
  curLines = curLines.map((line) => {
    if (line.length < 140 || (!line.includes('--add-opens') && !line.includes('--add-exports'))) {
      return line;
    }
    return line.replace(ADD_OPENS_RUN_RE, (match) => {
      const cnt = (match.match(/--add-(?:opens|exports)/g) || []).length;
      if (cnt < 4) return match;
      rules.add('jvm-flags');
      folded = true;
      const trail = match.endsWith(' ') ? ' ' : '';
      return `--add-opens/exports=…(×${cnt} ALL-UNNAMED)${trail}`;
    });
  });

  return { lines: curLines, folded };
}

/**
 * SMART: Hoists dominant columns (`user`, `tty`, `stime`, `cpu`) across contiguous
 * `ps -Af` / `ps -ef` runs (>=6 rows), working with OR without a header row.
 */
const PS_AF_RE = /^(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\d{2}:\d{2}:\d{2})\s+(.+)$/;

export function foldPsProcessRows(lines, rules) {
  const out = [];
  let folded = false;

  const findDom = (vals) => {
    const counts = new Map();
    for (const v of vals) counts.set(v, (counts.get(v) || 0) + 1);
    let dom = '';
    let max = 0;
    for (const [v, c] of counts.entries()) {
      if (c > max) {
        dom = v;
        max = c;
      }
    }
    return { dom, max };
  };

  for (let i = 0; i < lines.length; ) {
    const m0 = lines[i].match(PS_AF_RE);
    if (!m0) {
      out.push(lines[i++]);
      continue;
    }
    const parsed = [m0];
    let j = i + 1;
    while (j < lines.length) {
      const mj = lines[j].match(PS_AF_RE);
      if (!mj) break;
      parsed.push(mj);
      j++;
    }
    if (parsed.length >= 6) {
      const users = findDom(parsed.map((p) => p[1]));
      const stimes = findDom(parsed.map((p) => p[5]));
      const ttys = findDom(parsed.map((p) => p[6]));
      const cpus = findDom(parsed.map((p) => p[7]));
      const half = parsed.length / 2;
      const domUser = users.max > half ? users.dom : '';
      const domStime = stimes.max > half ? stimes.dom : '';
      const domTty = ttys.max > half ? ttys.dom : '';
      const domCpu = cpus.max > half ? cpus.dom : '';

      if ((domUser && users.max >= 6) || (domTty && ttys.max >= 6)) {
        const hdrParts = [];
        if (domUser) hdrParts.push(`user=${domUser}`);
        if (domTty) hdrParts.push(`tty=${domTty}`);
        if (domStime) hdrParts.push(`stime=${domStime}`);
        if (domCpu) hdrParts.push(`cpu=${domCpu}`);
        const hdr = `[ps: ${hdrParts.join(' ')}]`;
        const blockLines = [hdr];
        let rawLen = 0;
        let newLen = hdr.length + 1;
        for (const p of parsed) {
          rawLen += p[0].length + 1;
          const [, user, pid, ppid, c, stime, tty, cpu, cmd] = p;
          const toks = [`${pid}/${ppid}`];
          if (!domUser || user !== domUser) toks.push(user);
          if (c !== '0') toks.push(`c=${c}`);
          if (!domStime || stime !== domStime) toks.push(stime);
          if (!domTty || tty !== domTty) toks.push(tty);
          if (!domCpu || cpu !== domCpu) toks.push(cpu);
          toks.push(cmd);
          const row = toks.join(' ');
          newLen += row.length + 1;
          blockLines.push(row);
        }
        if (rawLen - newLen >= 80) {
          rules.add('ps-collapse');
          folded = true;
          out.push(...blockLines);
          i = j;
          continue;
        }
      }
    }
    for (const p of parsed) out.push(p[0]);
    i = j;
  }

  return { lines: folded ? out : lines, folded };
}

const DF_HDR_RE =
  /^Filesystem\s+(?:Type\s+)?(?:Size|1K-blocks|1024-blocks|512-blocks|Blocks)\s+Used\s+Avail(?:able)?\s+(?:Use%|Capacity)\s+.*Mounted on\s*$/;
const DF_PROTECTED_MOUNT_RE =
  /^(?:\/|\/data|\/home(?:\/.*)?|\/var|\/usr|\/boot(?:\/.*)?|\/etc|\/opt|\/srv|\/sdcard|\/storage(?:\/emulated(?:\/.*)?)?|\/mnt|\/mnt\/(?:media_rw|pass_through)\/.*|\/media\/.*|\/Volumes\/.*|\/System\/Volumes\/Data)$/;
const DF_VIRTUAL_FS_RE =
  /^(?:tmpfs|devtmpfs|overlay|squashfs|udev|none|efivarfs|cgroup2?|proc|sysfs|devpts|fusectl|tracefs|debugfs|bpf|pstore|mqueue|hugetlbfs|binfmt_misc|selinuxfs|configfs|securityfs|autofs|devfs|nsfs|ramfs|map\s+auto_home)$/i;
const DF_LOOP_DEV_RE = /^\/dev\/(?:block\/)?loop\d+$/;
const MOUNT_LINE_RE = /^(\S+)\s+on\s+(\S+)\s+type\s+(\S+)\s+\(([^)]*)\)\s*$/;

function formatMountBreakdown(counts) {
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([k, v]) => `${v} ${k}`)
    .join(', ');
}

function classifyVirtualBucket(fsName, mountPoint, fsType = '') {
  if (DF_LOOP_DEV_RE.test(fsName) || /^squashfs$/i.test(fsType)) {
    const seg = mountPoint.match(/^\/[^/\s]+/);
    return seg ? seg[0] : 'loop';
  }
  if (fsType && DF_VIRTUAL_FS_RE.test(fsType)) return fsType.toLowerCase();
  if (DF_VIRTUAL_FS_RE.test(fsName)) return fsName.toLowerCase();
  const seg = mountPoint.match(/^\/[^/\s]+/);
  return seg ? seg[0] : 'virtual';
}

/**
 * SMART (perceptually lossless, backed by raw recall cache):
 * Structurally folds kernel virtual filesystems (`tmpfs`, `overlay`, `squashfs`, `proc`,
 * `sysfs`, `cgroup*`, etc.) and read-only loop package images (`/dev/loop*` with `Avail=0`
 * or `ro` mount option) in `df` (>=4 rows) and `mount` (>=6 rows) without OEM path hardcoding.
 * Always preserves root/user mounts and any writable mount with Use% >= 85%.
 */
export function foldVirtualMounts(lines, rules) {
  if (!lines || lines.length < 6) return { lines, folded: false };

  // Pass A: `df` / `df -h` / `df -hT`
  const dfHdrIdx = lines.findIndex((l) => DF_HDR_RE.test(l));
  if (dfHdrIdx !== -1) {
    const hasTypeCol = /^Filesystem\s+Type\s+/.test(lines[dfHdrIdx]);
    const out = lines.slice(0, dfHdrIdx + 1);
    let hidden = 0;
    let maxUse = 0;
    const buckets = new Map();
    const keptBlock = [];
    let endIdx = dfHdrIdx + 1;

    for (let i = dfHdrIdx + 1; i < lines.length; i++) {
      const l = lines[i];
      if (!l.trim() || l.startsWith('[') || l.startsWith('... (')) {
        endIdx = i;
        break;
      }
      const cols = l.trim().split(/\s+/);
      const pctIdx = cols.findIndex((c) => /^\d+%$/.test(c));
      if (cols.length < 6 || pctIdx === -1) {
        endIdx = i;
        break;
      }
      endIdx = i + 1;
      const fsName = cols[0];
      const fsType = hasTypeCol ? cols[1] : '';
      const availCol = pctIdx > 0 ? cols[pctIdx - 1] : '';
      const usePct = Number(cols[pctIdx].slice(0, -1));
      const mountPoint = cols[cols.length - 1];

      const isReadOnlyLoop =
        /^squashfs$/i.test(fsType) || (DF_LOOP_DEV_RE.test(fsName) && availCol === '0');
      const isKernelVirtual =
        DF_VIRTUAL_FS_RE.test(fsName) || (fsType && DF_VIRTUAL_FS_RE.test(fsType));
      const isProtected =
        (!isReadOnlyLoop && usePct >= 85) || DF_PROTECTED_MOUNT_RE.test(mountPoint);
      const isVirtual = !isProtected && (isReadOnlyLoop || isKernelVirtual);

      if (isVirtual) {
        hidden++;
        if (!isReadOnlyLoop && usePct > maxUse) maxUse = usePct;
        const b = classifyVirtualBucket(fsName, mountPoint, fsType);
        buckets.set(b, (buckets.get(b) || 0) + 1);
      } else {
        keptBlock.push(l);
      }
    }

    if (hidden >= 4) {
      out.push(...keptBlock);
      out.push(`... (${hidden} virtual/system mounts omitted: ${formatMountBreakdown(buckets)}; max Use%=${maxUse}%)`);
      for (let i = endIdx; i < lines.length; i++) out.push(lines[i]);
      rules.add('df-mounts');
      return { lines: out, folded: true };
    }
  }

  // Pass B: POSIX `mount` output (`<dev> on <dir> type <fs> (<opts>)`)
  let mountRows = 0;
  for (let i = 0; i < lines.length && mountRows < 6; i++) {
    if (MOUNT_LINE_RE.test(lines[i])) mountRows++;
  }
  if (mountRows >= 6) {
    const out = [];
    let hidden = 0;
    const buckets = new Map();
    let lastMountOutIdx = -1;
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(MOUNT_LINE_RE);
      if (!m) {
        out.push(lines[i]);
        continue;
      }
      const [, fsName, mountPoint, fsType, opts] = m;
      const isProtected = DF_PROTECTED_MOUNT_RE.test(mountPoint);
      const isRoLoop = DF_LOOP_DEV_RE.test(fsName) && /(?:^|,)ro(?:,|$)/.test(opts);
      const isVirtual = !isProtected && (DF_VIRTUAL_FS_RE.test(fsType) || isRoLoop);
      if (isVirtual) {
        hidden++;
        const b = classifyVirtualBucket(fsName, mountPoint, fsType);
        buckets.set(b, (buckets.get(b) || 0) + 1);
      } else {
        out.push(lines[i]);
        lastMountOutIdx = out.length;
      }
    }
    if (hidden >= 6) {
      const summary = `... (${hidden} virtual/system mounts omitted: ${formatMountBreakdown(buckets)})`;
      if (lastMountOutIdx >= 0 && lastMountOutIdx <= out.length) out.splice(lastMountOutIdx, 0, summary);
      else out.push(summary);
      rules.add('df-mounts');
      return { lines: out, folded: true };
    }
  }

  return { lines, folded: false };
}
