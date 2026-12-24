/**
 * Category: builds_tests (11 build, package manager & test-runner rules). Pure zero-IO.
 */

export function foldPipSatisfied(lines, rules) {
  const PIP_RE = /^Requirement already satisfied:\s+([^\s]+)(?:\s+in\s+.*?\(([^)]+)\))?/;
  const PIP_COLLECT_RE = /^Collecting\s+(\S+)(?:\s.*)?$/;
  const PIP_CACHE_RE = /^\s+(?:Using cached|Downloading)\s+\S+.*$/;
  const POETRY_INST_RE = /^\s+-\s+(?:Installing|Updating)\s+(\S+)\s+\(([^)]+)\)\s*$/;
  const UV_BUN_ADD_RE = /^\s*\+\s+(\S+(?:==|@)\S+)\s*$/;
  const NPM_WARN_DEP_RE = /^npm\s+(?:WARN|warn)\s+deprecated\s+(\S+):\s+(.+)$/;
  const YARN_PEER_RE = /^warning\s+"([^"]+)"\s+has\s+(?:unmet|incorrect)\s+peer\s+dependency\s+"([^"]+)"\.?$/;
  const peerVarMatch = lines[0]?.match(/\$V(\d+)\s*=\s*"\s+has\s+(?:unmet|incorrect)\s+peer\s+dependency\s+"/);
  const YARN_PEER_VAR_RE = peerVarMatch
    ? new RegExp(`^warning\\s+"[^"]+\\$\\{?V${peerVarMatch[1]}\\}?[^"]+"\\.?$`)
    : null;
  const isYarnPeer = (l) => YARN_PEER_RE.test(l) || Boolean(YARN_PEER_VAR_RE?.test(l));

  const out = [];
  for (let i = 0; i < lines.length; ) {
    if (PIP_RE.test(lines[i])) {
      let j = i;
      const pkgs = [];
      while (j < lines.length) {
        const m = lines[j].match(PIP_RE);
        if (!m) break;
        pkgs.push(m[2] ? `${m[1]}==${m[2]}` : m[1]);
        j++;
      }
      if (pkgs.length >= 4) {
        rules.add('pip-satisfied');
        out.push(`Requirement already satisfied (${pkgs.length} packages): ${pkgs.join(', ')}`);
      } else {
        for (let k = i; k < j; k++) out.push(lines[k]);
      }
      i = j;
    } else if (PIP_COLLECT_RE.test(lines[i])) {
      let j = i;
      const pkgs = [];
      while (j < lines.length) {
        const m = lines[j].match(PIP_COLLECT_RE);
        if (!m) break;
        pkgs.push(m[1]);
        j++;
        while (j < lines.length && PIP_CACHE_RE.test(lines[j])) j++;
      }
      if (pkgs.length >= 6) {
        rules.add('pip-satisfied');
        out.push(lines[i], `  ... (${pkgs.length - 2} more pip packages collected/cached)`, `Collecting ${pkgs[pkgs.length - 1]}`);
      } else {
        for (let k = i; k < j; k++) out.push(lines[k]);
      }
      i = j;
    } else if (POETRY_INST_RE.test(lines[i])) {
      let j = i;
      while (j < lines.length && POETRY_INST_RE.test(lines[j])) j++;
      if (j - i >= 6) {
        rules.add('pip-satisfied');
        out.push(lines[i], `  ... (${j - i - 2} more packages installed/updated)`, lines[j - 1]);
      } else {
        for (let k = i; k < j; k++) out.push(lines[k]);
      }
      i = j;
    } else if (UV_BUN_ADD_RE.test(lines[i])) {
      let j = i;
      while (j < lines.length && UV_BUN_ADD_RE.test(lines[j])) j++;
      if (j - i >= 8) {
        rules.add('pip-satisfied');
        out.push(lines[i], `  ... (${j - i - 2} more packages added)`, lines[j - 1]);
      } else {
        for (let k = i; k < j; k++) out.push(lines[k]);
      }
      i = j;
    } else if (NPM_WARN_DEP_RE.test(lines[i])) {
      let j = i;
      while (j < lines.length && NPM_WARN_DEP_RE.test(lines[j])) j++;
      if (j - i >= 5) {
        rules.add('pip-satisfied');
        out.push(lines[i], `  ... (${j - i - 2} more npm deprecation warnings collapsed)`, lines[j - 1]);
      } else {
        for (let k = i; k < j; k++) out.push(lines[k]);
      }
      i = j;
    } else if (isYarnPeer(lines[i])) {
      let j = i;
      while (j < lines.length && isYarnPeer(lines[j])) j++;
      if (j - i >= 5) {
        rules.add('pip-satisfied');
        out.push(lines[i], `  ... (${j - i - 2} more peer-dependency warnings collapsed)`, lines[j - 1]);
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

export function dedupPythonWarnings(lines, rules) {
  // Matches standard Python warning header: "<file>:<line>: <SomeWarning>: <message>"
  const WARN_RE = /^.+:\d+:\s+[A-Za-z_]*Warning:\s+.+$/;
  const out = [];
  for (let i = 0; i < lines.length; ) {
    if (WARN_RE.test(lines[i])) {
      const hdr = lines[i];
      const hasCodeLine = i + 1 < lines.length && /^  \S/.test(lines[i + 1]) && !WARN_RE.test(lines[i + 1]);
      const codeLine = hasCodeLine ? lines[i + 1] : null;
      const step = hasCodeLine ? 2 : 1;

      let count = 1;
      let j = i + step;
      while (j < lines.length && lines[j] === hdr) {
        if (hasCodeLine) {
          if (j + 1 < lines.length && lines[j + 1] === codeLine) {
            count++;
            j += 2;
          } else {
            break;
          }
        } else {
          count++;
          j += 1;
        }
      }

      out.push(hdr);
      if (hasCodeLine) out.push(codeLine);
      if (count >= 3) {
        rules.add('py-warn-dedup');
        out.push(`  ... (×${count - 1} identical warning blocks)`);
      } else if (count === 2) {
        out.push(hdr);
        if (hasCodeLine) out.push(codeLine);
      }
      i = j;
    } else {
      out.push(lines[i++]);
    }
  }
  return out;
}

export function foldPytestPassed(lines, rules) {
  const PASSED_RE = /^\S+::\S+\s+PASSED(?:\s+\[\s*\d+%\])?$/;
  const DOT_PASS_RE = /^\S+\.py\s+[.sSxX]+\s+\[\s*\d+%\]\s*$/;
  const out = [];
  for (let i = 0; i < lines.length; ) {
    if (PASSED_RE.test(lines[i])) {
      let j = i;
      while (j < lines.length && PASSED_RE.test(lines[j])) j++;
      if (j - i >= 5) {
        rules.add('pytest-passed');
        out.push(lines[i]);
        out.push(`  ... (${j - i - 2} more PASSED tests collapsed)`);
        out.push(lines[j - 1]);
      } else {
        for (let k = i; k < j; k++) out.push(lines[k]);
      }
      i = j;
    } else if (DOT_PASS_RE.test(lines[i])) {
      let j = i;
      while (j < lines.length && DOT_PASS_RE.test(lines[j])) j++;
      if (j - i >= 5) {
        rules.add('pytest-passed');
        out.push(lines[i]);
        out.push(`  ... (${j - i - 2} more passing pytest modules collapsed)`);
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

export function foldGradleTasks(lines, rules) {
  // 1. Quiet Gradle task lines + 2. Failed-build `* Try:` boilerplate + 3. `gradle dependencies` empty configs & `(*)`/`(c)` repeats
  const QUIET_TASK_RE = /^> Task :[^\s]+\s+(?:UP-TO-DATE|FROM-CACHE|NO-SOURCE|SKIPPED)$/;
  const ANY_TASK_RE = /^> Task :[^\s]+$/;
  const DEP_OMITTED_RE = /^[|+\\ -]+--- .+\s+\([*c]\)\s*$/;
  const CFG_HDR_RE = /^[A-Za-z][A-Za-z0-9_-]*(?:\s+-\s+.+|\s+\([nc]\))?$/;

  const isCollapsibleTaskAt = (idx) => {
    if (QUIET_TASK_RE.test(lines[idx])) return true;
    if (ANY_TASK_RE.test(lines[idx])) {
      let next = idx + 1;
      while (next < lines.length && lines[next].trim() === '') next++;
      if (next < lines.length && (/^> Task :/.test(lines[next]) || /^BUILD SUCCESSFUL/.test(lines[next]))) {
        return true;
      }
    }
    return false;
  };

  const isEmptyDepConfigAt = (idx) =>
    idx + 1 < lines.length && CFG_HDR_RE.test(lines[idx]) && lines[idx + 1].trim() === 'No dependencies';

  const hasKotlinErrorsAbove = lines.some((l) => /^e:\s+/.test(l));

  let folded = false;
  const out = [];
  for (let i = 0; i < lines.length; ) {
    // Strip Gradle Daemon startup chatter & `[Incubating] Problems report` line
    if (/^Starting a Gradle Daemon\b/.test(lines[i]) || /^\[Incubating\] Problems report is available at:/.test(lines[i])) {
      rules.add('gradle-tasks');
      folded = true;
      i++;
      continue;
    }

    // Strip Gradle Daemon environment warning block
    if (/^Warning:\s+Unable to set daemon's environment variables to match the client because:/.test(lines[i])) {
      let j = i + 1;
      while (j < lines.length && /^\s+(?:There is no native integration|If the daemon was started|relies on environment variables)/.test(lines[j])) {
        j++;
      }
      rules.add('gradle-tasks');
      folded = true;
      i = j;
      continue;
    }

    // Deduplicate Gradle 9 / Kotlin BuildToolsApiCompilationWork repeated error tree when `e:` lines are already above
    if (
      hasKotlinErrorsAbove &&
      /^>\s*A failure occurred while executing org\.jetbrains\.kotlin\.compilerRunner\.btapi\.BuildToolsApiCompilationWork\b/.test(lines[i])
    ) {
      let j = i + 1;
      while (j < lines.length) {
        const cur = lines[j];
        const t = cur.trim();
        if (t === '' || t === '* Try:' || /^BUILD FAILED\b/.test(t)) break;
        if (/^\s+>/.test(cur) || /^\s{3,}\S/.test(cur)) {
          j++;
          continue;
        }
        break;
      }
      rules.add('gradle-tasks');
      folded = true;
      out.push('> BuildToolsApiCompilationWork: Kotlin compilation failed (see e: errors above)');
      i = j;
      continue;
    }

    if (isCollapsibleTaskAt(i)) {
      let j = i;
      while (j < lines.length && isCollapsibleTaskAt(j)) j++;
      if (j - i >= 5) {
        rules.add('gradle-tasks');
        folded = true;
        out.push(lines[i]);
        out.push(`  ... (${j - i - 2} Gradle tasks collapsed)`);
        out.push(lines[j - 1]);
      } else {
        for (let k = i; k < j; k++) out.push(lines[k]);
      }
      i = j;
      continue;
    }

    // Strip standard Gradle `* Try:` / `https://help.gradle.org` boilerplate on failed builds
    if (
      lines[i].trim() === '* Try:' &&
      i + 1 < lines.length &&
      lines[i + 1].trim().startsWith('> Run with --')
    ) {
      let j = i + 1;
      while (
        j < lines.length &&
        (lines[j].trim().startsWith('> Run with ') ||
          lines[j].trim() === '' ||
          lines[j].trim().startsWith('* Get more help at https://help.gradle.org') ||
          lines[j].trim().startsWith('> Get more help at https://help.gradle.org'))
      ) {
        j++;
      }
      rules.add('gradle-tasks');
      folded = true;
      i = j;
      continue;
    }

    // Collapse >=3 consecutive empty `No dependencies` configurations in `gradle dependencies`
    if (isEmptyDepConfigAt(i)) {
      let j = i;
      let emptyCount = 0;
      while (isEmptyDepConfigAt(j)) {
        emptyCount++;
        j += 2;
        while (j < lines.length && lines[j].trim() === '') j++;
      }
      if (emptyCount >= 3) {
        rules.add('gradle-tasks');
        folded = true;
        out.push(`  ... (${emptyCount} empty Gradle configurations: No dependencies)`);
        i = j;
        continue;
      }
    }

    // Collapse >=4 consecutive already-listed `(*)` or constraint `(c)` transitive dependency lines
    if (DEP_OMITTED_RE.test(lines[i])) {
      let j = i + 1;
      while (j < lines.length && DEP_OMITTED_RE.test(lines[j])) j++;
      if (j - i >= 4) {
        rules.add('gradle-tasks');
        folded = true;
        out.push(lines[i]);
        out.push(`  ... (${j - i - 1} repeated/constraint transitive dependencies (*)/(c) omitted)`);
        i = j;
        continue;
      }
    }

    // Strip repetitive Gradle 8/9 deprecation help & configuration-cache promo footer lines
    const trimmedGradle = lines[i].trim();
    if (
      /^You can use '--warning-mode all' to show the individual deprecation warnings\b/.test(trimmedGradle) ||
      /^For more on this, please refer to https:\/\/docs\.gradle\.org\//.test(trimmedGradle) ||
      /^Consider enabling configuration cache to speed up this build:\s*https:\/\/docs\.gradle\.org\//.test(trimmedGradle)
    ) {
      rules.add('gradle-tasks');
      folded = true;
      i++;
      continue;
    }

    out.push(lines[i++]);
  }
  return { lines: out, folded };
}

export function foldAptProgress(lines, rules) {
  const APT_NOISE_RE =
    /^(?:Reading package lists|Building dependency tree|Reading state information|Get:\d+\s+http|Hit:\d+\s+http|Ign:\d+\s+http|Fetched\s+\d|Selecting previously unselected package|Preparing to unpack|Unpacking\s+\S+|\(Reading database\s+\.\.\.|Processing triggers for)/;
  const out = [];
  for (let i = 0; i < lines.length; ) {
    if (APT_NOISE_RE.test(lines[i])) {
      let j = i;
      let matchCount = 0;
      let lastMatch = i;
      while (j < lines.length) {
        if (APT_NOISE_RE.test(lines[j])) {
          matchCount++;
          lastMatch = j;
          j++;
        } else if (lines[j].trim() === '' && j + 1 < lines.length && APT_NOISE_RE.test(lines[j + 1])) {
          j++;
        } else {
          break;
        }
      }
      if (matchCount >= 5) {
        rules.add('apt-progress');
        out.push(`... (${matchCount} apt/dpkg progress lines collapsed)`);
      } else {
        for (let k = i; k <= lastMatch; k++) out.push(lines[k]);
      }
      i = lastMatch + 1;
    } else {
      out.push(lines[i++]);
    }
  }
  return out;
}

export function foldBuildProgress(lines, rules) {
  // Matches:
  // - ninja/cmake/meson `[12/150] Compiling ...`, `[ 42%] Building CXX object ...`, `-- Detecting ...`
  // - cargo `   Compiling foo v1.0`, `go: downloading mod v1.0`
  // - terraform/terragrunt `- Installing ...`, `aws_instance.web: Refreshing state...`
  // - nix `copying/fetching/building '/nix/store/...'` & indented `/nix/store/<32>-...` derivation lists
  // - flutter/dart pub dependency resolution chatter
  const BUILD_RE =
    /^(?:\[\d+\/\d+\]\s+(?:Compiling|Building|Linking|Generating|Copying|Scanning)\s+.+|\[\s*\d{1,3}%\]\s+(?:Building|Linking|Generating|Scanning|Built target|Consolidate compiler generated dependencies)\b.+|--\s+(?:Detecting|Check(?:ing)? for|Looking for|Found|Performing Test)\b.+|\s{2,}(?:Compiling|Downloading|Downloaded|Fresh|Checking)\s+\S+\s+v[\d.]+.*|go:\s+downloading\s+\S+\s+v\S+|-\s+(?:Finding|Installing|Installed|Reusing previous version|Using previously-installed)\s+.+|[A-Za-z0-9_.\-\[\]"]+:\s+(?:Refreshing state|Reading|Read complete after|Still creating|Still modifying|Still destroying)\.\.\..*|(?:copying|fetching|building)\s+'\/nix\/store\/[^']+'.*|unpacking source archive \/nix\/store\/.+|\s{2,}\/nix\/store\/[0-9a-z]{32}-.+|\s*[+>-]\s+[a-z][a-z0-9_]*\s+\d+\.\d+\.\d+.*)$/;
  const XCODE_RE =
    /^(?:(?:Compile(?:Swift|C|SwiftSources|AssetCatalog|Storyboard|XIB)|Ld|Process(?:InfoPlistFile|PCH|ProductPackaging)|Copy(?:SwiftLibs|PlistFile)|CpResource|Touch|WriteAuxiliaryFile|MkDir|CreateBuildDirectory|PhaseScriptExecution|CodeSign|Validate|RegisterExecutionPolicyException|SymLink|Libtool)\s+.+|\s{2,}(?:cd\s+\S+|export\s+[A-Z0-9_]+=\S*|\/Applications\/Xcode\.app\/\S+|builtin-\S+).*)$/;
  const ASSET_RE =
    /^(?:\s*asset\s+\S+\s+[\d.]+\s*[KMG]?i?B\s+\[(?:emitted|cached|immutable)|\S+\.[a-z0-9]{2,6}\s+[\d.]+\s*[kMG]?B\s*[│|]\s*gzip:\s*[\d.]+\s*[kMG]?B|[├└┌│]\s+[○●ƒλ]\s+\/\S+\s+[\d.]+\s*[kMG]?B(?:\s+[\d.]+\s*[kMG]?B)?\s*$)/;
  const out = [];
  for (let i = 0; i < lines.length; ) {
    if (BUILD_RE.test(lines[i])) {
      let j = i;
      while (j < lines.length && BUILD_RE.test(lines[j])) j++;
      if (j - i >= 5) {
        rules.add('build-progress');
        out.push(lines[i]);
        out.push(`  ... (${j - i - 2} build progress steps collapsed)`);
        out.push(lines[j - 1]);
      } else {
        for (let k = i; k < j; k++) out.push(lines[k]);
      }
      i = j;
    } else if (XCODE_RE.test(lines[i])) {
      let j = i;
      while (j < lines.length && (XCODE_RE.test(lines[j]) || (lines[j].trim() === '' && j + 1 < lines.length && XCODE_RE.test(lines[j + 1])))) j++;
      const nonEmpty = lines.slice(i, j).filter((l) => l.trim() !== '');
      if (nonEmpty.length >= 4) {
        rules.add('build-progress');
        out.push(nonEmpty[0]);
        out.push(`  ... (${nonEmpty.length - 2} Xcode build steps collapsed)`);
        out.push(nonEmpty[nonEmpty.length - 1]);
      } else {
        for (let k = i; k < j; k++) out.push(lines[k]);
      }
      i = j;
    } else if (ASSET_RE.test(lines[i])) {
      let j = i;
      while (j < lines.length && ASSET_RE.test(lines[j])) j++;
      if (j - i >= 6) {
        rules.add('build-progress');
        out.push(lines[i]);
        out.push(`  ... (${j - i - 2} bundler assets collapsed)`);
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
 * SMART: Folds Windows `.NET` / `MSBuild` / `NuGet` restore lists, clean `.dll` compile lines,
 * multi-TFM (`[::TargetFramework=netX.Y]`) duplicate warnings, and `dotnet test` `Passed` lines.
 */
export function foldDotnetMsbuild(lines, rules) {
  const RESTORE_RE = /^\s*Restored\s+.+\.(?:csproj|fsproj|vbproj|vcxproj)\s+\(in\s+[\d.]+\s*(?:ms|sec|s)\)\.?$/i;
  const DLL_OUT_RE = /^\s{1,6}[A-Za-z0-9_.-]+\s+->\s+.+\.(?:dll|exe)$/i;
  const DOTNET_PASS_RE = /^\s*Passed\s+\S+(?:\s+\[[\d<\s]+(?:ms|s)\])?$/;
  const TFM_DIAG_RE = /^(.+?:\s+(?:warning|error)\s+[A-Z]{2,4}\d+:\s+.+?)\s+\[([^\]]+?)::TargetFramework=([A-Za-z0-9._-]+)\]\s*$/;

  let folded = false;

  // Pass 1: Collapse multi-TFM identical warnings/errors across target frameworks while keeping order
  const tfmGroups = new Map();
  for (const l of lines) {
    const tm = l.match(TFM_DIAG_RE);
    if (tm) {
      const key = tm[1].trim();
      if (!tfmGroups.has(key)) tfmGroups.set(key, []);
      const list = tfmGroups.get(key);
      if (!list.includes(tm[3])) list.push(tm[3]);
    }
  }

  const emittedTfmKeys = new Set();
  const pass1 = [];
  for (const l of lines) {
    const tm = l.match(TFM_DIAG_RE);
    if (tm) {
      const key = tm[1].trim();
      const tfms = tfmGroups.get(key);
      if (tfms && tfms.length >= 2) {
        if (!emittedTfmKeys.has(key)) {
          emittedTfmKeys.add(key);
          pass1.push(`${tm[1]} [TFMs: ${tfms.join(', ')}]`);
          rules.add('dotnet-msbuild');
          folded = true;
        }
        continue;
      }
    }
    pass1.push(l);
  }

  // Pass 2: Collapse consecutive Restored / -> .dll / Passed runs
  const out = [];
  for (let i = 0; i < pass1.length; ) {
    if (RESTORE_RE.test(pass1[i])) {
      let j = i + 1;
      while (j < pass1.length && RESTORE_RE.test(pass1[j])) j++;
      if (j - i >= 3) {
        rules.add('dotnet-msbuild');
        folded = true;
        out.push(pass1[i], `  ... (${j - i - 1} more NuGet projects restored)`);
        i = j;
        continue;
      }
    }
    if (DLL_OUT_RE.test(pass1[i])) {
      let j = i + 1;
      while (j < pass1.length && DLL_OUT_RE.test(pass1[j])) j++;
      if (j - i >= 4) {
        rules.add('dotnet-msbuild');
        folded = true;
        out.push(pass1[i], `  ... (${j - i - 2} intermediate project -> .dll outputs collapsed)`, pass1[j - 1]);
        i = j;
        continue;
      }
    }
    if (DOTNET_PASS_RE.test(pass1[i])) {
      let j = i + 1;
      while (j < pass1.length && DOTNET_PASS_RE.test(pass1[j])) j++;
      if (j - i >= 4) {
        rules.add('dotnet-msbuild');
        folded = true;
        out.push(`  ... (${j - i} dotnet tests Passed)`);
        i = j;
        continue;
      }
    }
    out.push(pass1[i++]);
  }

  return { lines: folded ? out : lines, folded };
}

/**
 * SMART: Folds Docker BuildKit plain DAG (`#1 ... #1 DONE`), BuildKit TTY (` => ... 0.0s`),
 * and legacy `Step N/M :` + ` ---> Using cache` blocks while keeping image digests/tags and 100% of `#N ERROR` failures.
 */
export function foldDockerBuildkit(lines, rules) {
  const PLAIN_BK_RE = /^#(\d+)\s+(.*)$/;
  const TTY_BK_NOISE_RE = /^\s*=>\s+(?:=>\s+(?:transferring|extracting|exporting layers)|\[internal\]|CACHED\s+\[)/;
  const LEGACY_STEP_RE = /^Step \d+\/\d+\s*:\s+/;
  const LAYER_PULL_RE = /^[0-9a-f]{6,16}:\s+(?:Pulling fs layer|Waiting|Downloading|Verifying Checksum|Download complete|Extracting|Pull complete|Already exists|Preparing|Pushing|Pushed|Layer already exists)\b/;

  // Identify any BuildKit step IDs `#N` that experienced an ERROR so we NEVER fold their output
  const errorStepIds = new Set();
  for (const l of lines) {
    const m = l.match(PLAIN_BK_RE);
    if (m && /^(?:ERROR\b|process ".+" did not complete)/i.test(m[2])) {
      errorStepIds.add(m[1]);
    }
  }

  const isImportantBkLine = (rest) =>
    /^(?:writing image sha256:|naming to \S+|ERROR\b)/i.test(rest);

  let folded = false;
  const out = [];
  for (let i = 0; i < lines.length; ) {
    // 1. BuildKit plain non-TTY `#N ...` runs
    const pm = lines[i].match(PLAIN_BK_RE);
    if (pm && !errorStepIds.has(pm[1]) && !isImportantBkLine(pm[2])) {
      let j = i;
      const stagesSeen = new Set();
      const keptHighlights = [];
      while (j < lines.length) {
        const mj = lines[j].match(PLAIN_BK_RE);
        if (!mj || errorStepIds.has(mj[1])) break;
        if (isImportantBkLine(mj[2])) {
          keptHighlights.push(lines[j]);
        } else {
          const stg = mj[2].match(/^\[([^\]]+)\]/);
          if (stg) stagesSeen.add(stg[1]);
        }
        j++;
      }
      if (j - i - keptHighlights.length >= 6) {
        rules.add('docker-buildkit');
        folded = true;
        const stageSummary = stagesSeen.size ? ` (${[...stagesSeen].slice(0, 5).join(', ')}${stagesSeen.size > 5 ? ', ...' : ''})` : '';
        out.push(`  ... (${j - i - keptHighlights.length} Docker BuildKit step lines collapsed${stageSummary})`);
        out.push(...keptHighlights);
        i = j;
        continue;
      }
    }

    // 1b. Inside any BuildKit step (even one that later errors), fold pure apt/download chatter
    if (pm && /^\d+(?:\.\d+)?\s+(?:Get:\d+|Hit:\d+|Ign:\d+|Fetched\s|Selecting previously unselected\s|Preparing to unpack\s|Unpacking\s)/.test(pm[2])) {
      let j = i + 1;
      while (j < lines.length) {
        const mj = lines[j].match(PLAIN_BK_RE);
        if (!mj || mj[1] !== pm[1]) break;
        if (!/^\d+(?:\.\d+)?\s+(?:Get:\d+|Hit:\d+|Ign:\d+|Fetched\s|Selecting previously unselected\s|Preparing to unpack\s|Unpacking\s)/.test(mj[2])) break;
        j++;
      }
      if (j - i >= 6) {
        rules.add('docker-buildkit');
        folded = true;
        out.push(lines[i], `  ... (${j - i - 2} BuildKit #${pm[1]} package download/unpack lines collapsed)`, lines[j - 1]);
        i = j;
        continue;
      }
    }

    // 2. BuildKit TTY ` => ` internal/cached/transfer lines
    if (TTY_BK_NOISE_RE.test(lines[i])) {
      let j = i + 1;
      while (j < lines.length && TTY_BK_NOISE_RE.test(lines[j])) j++;
      if (j - i >= 3) {
        rules.add('docker-buildkit');
        folded = true;
        out.push(`  ... (${j - i} cached/internal BuildKit lines collapsed)`);
        i = j;
        continue;
      }
    }

    // 3. Legacy Docker builder cached `Step N/M :` blocks
    if (LEGACY_STEP_RE.test(lines[i])) {
      let j = i;
      let stepsCollapsed = 0;
      while (
        j + 2 < lines.length &&
        LEGACY_STEP_RE.test(lines[j]) &&
        /^\s*--->\s+Using cache\s*$/.test(lines[j + 1]) &&
        /^\s*--->\s+[0-9a-fA-F.]+\s*$/.test(lines[j + 2])
      ) {
        stepsCollapsed++;
        j += 3;
      }
      if (stepsCollapsed >= 2) {
        rules.add('docker-buildkit');
        folded = true;
        out.push(`  ... (${stepsCollapsed} cached Docker legacy steps collapsed)`);
        i = j;
        continue;
      }
    }

    // 4. `docker pull` / `podman pull` / `docker push` layer progress lines (never matches ERROR/failed/denied)
    if (LAYER_PULL_RE.test(lines[i])) {
      let j = i + 1;
      while (j < lines.length && LAYER_PULL_RE.test(lines[j])) j++;
      if (j - i >= 5) {
        rules.add('docker-buildkit');
        folded = true;
        out.push(lines[i], `  ... (${j - i - 2} container layer progress lines collapsed)`, lines[j - 1]);
        i = j;
        continue;
      }
    }

    out.push(lines[i++]);
  }

  return { lines: folded ? out : lines, folded };
}

/**
 * SMART: Folds passing test runs across `cargo test`, `go test -v`, `jest`/`vitest`/`playwright`,
 * and Maven `[INFO] Downloading/Downloaded from ...` artifact transfer chatter.
 */
export function foldTestRunners(lines, rules) {
  const CARGO_OK_RE = /^test\s+\S+\s+\.\.\.\s+ok$/;
  const CARGO_SUITE_EMPTY_RE = /^(?:running 0 tests|test result: ok\. 0 passed; 0 failed;.*)$/;
  const NEXTEST_PASS_RE = /^\s*(PASS|SKIP)\s+\[\s*[\d.]+s\s*\]\s+(?:\(\s*\d+\/\d+\)\s+)?\S+/;
  const GO_PURE_PASS_LINE_RE =
    /^\s*(?:=== (?:RUN|PAUSE|CONT)\s+\S+|--- PASS:\s+\S+\s+\([^)]+\)|PASS)\s*$/;
  const GO_PASS_CNT_RE = /^\s*--- PASS:\s+(\S+)\s+\(/;
  const GO_NOTEST_RE = /^\?\s+\S+\s+\[no test files\]\s*$/;
  const JS_PASS_RE = /^\s*(?:✓|√|✔)\s+.+(?:\([\d.]+\s*m?s\))?\s*$/;
  const ASCII_PASS_RE = /^\s*PASS\s+\S+/;
  const TAP_OK_RE = /^ok\s+\d+\s+-\s+.+$/;
  const NPM_NOTICE_RE = /^npm notice run \S+/;
  const NODE_TEST_INFO_RE = /^ℹ\s+(tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\s+([\d.]+)\s*$/;
  const MAVEN_DL_RE = /^\[INFO\]\s+Download(?:ing|ed)\s+from\s+\S+:\s+(?:https?:\/\/|\$U\d?\/)\S+/;
  const MAVEN_PASS_RE = /^\[INFO\]\s+Tests run:\s+(\d+),\s+Failures:\s+0,\s+Errors:\s+0,\s+Skipped:\s+(\d+),\s+Time elapsed:.*-\s+in\s+(\S+)\s*$/;

  let folded = false;
  const out = [];

  for (let i = 0; i < lines.length; ) {
    // 1. `cargo test`: consecutive `test foo::bar ... ok` (and 0-test doc/integration boilerplate blocks)
    if (CARGO_OK_RE.test(lines[i])) {
      let j = i + 1;
      while (j < lines.length && CARGO_OK_RE.test(lines[j])) j++;
      if (j - i >= 5) {
        rules.add('test-runners');
        folded = true;
        out.push(lines[i], `  ... (${j - i - 1} more cargo tests ok)`);
        i = j;
        continue;
      }
    }
    if (
      CARGO_SUITE_EMPTY_RE.test(lines[i]) &&
      i + 2 < lines.length &&
      lines[i].startsWith('running 0 tests') &&
      lines[i + 1].trim() === '' &&
      lines[i + 2].startsWith('test result: ok. 0 passed; 0 failed;')
    ) {
      rules.add('test-runners');
      folded = true;
      i += 3;
      continue;
    }

    // 1b. `cargo nextest`: consecutive PASS / SKIP lines (FAIL / LEAK / TIMEOUT always preserved intact)
    if (NEXTEST_PASS_RE.test(lines[i])) {
      let j = i;
      let passCount = 0;
      let skipCount = 0;
      while (j < lines.length) {
        const nm = lines[j].match(NEXTEST_PASS_RE);
        if (!nm) break;
        if (nm[1] === 'SKIP') skipCount++;
        else passCount++;
        j++;
      }
      if (j - i >= 4) {
        rules.add('test-runners');
        folded = true;
        const more = j - i - 1;
        const skipNote = skipCount > 0 ? `, ${skipCount} skipped` : '';
        out.push(lines[i], `  ... (${more} more nextest tests passed${skipNote})`);
        i = j;
        continue;
      }
    }

    // 2. `go test -v`: contiguous pure-passing blocks (`=== RUN/PAUSE/CONT` + `--- PASS:` + `PASS`, including subtests & parallel tests)
    if (GO_PURE_PASS_LINE_RE.test(lines[i])) {
      let j = i;
      const passedNames = [];
      while (j < lines.length && GO_PURE_PASS_LINE_RE.test(lines[j])) {
        const pm = lines[j].match(GO_PASS_CNT_RE);
        if (pm) passedNames.push(pm[1]);
        j++;
      }
      if (j - i >= 6 && passedNames.length >= 3) {
        rules.add('test-runners');
        folded = true;
        const lastTest = passedNames[passedNames.length - 1];
        out.push(`  ... (${passedNames.length} go tests PASS, first=${passedNames[0]}, last=${lastTest})`);
        i = j;
        continue;
      }
    }
    if (GO_NOTEST_RE.test(lines[i])) {
      let j = i + 1;
      while (j < lines.length && GO_NOTEST_RE.test(lines[j])) j++;
      if (j - i >= 3) {
        rules.add('test-runners');
        folded = true;
        out.push(`  ... (${j - i} Go packages with [no test files])`);
        i = j;
        continue;
      }
    }

    // 3. Jest / Vitest / Playwright / Node `node --test` passing lines, TAP `ok N - ...`, npm notice & `ℹ tests` footer
    if (NPM_NOTICE_RE.test(lines[i])) {
      rules.add('test-runners');
      folded = true;
      i++;
      continue;
    }
    if (lines[i].startsWith('▶ ')) {
      // Pure-passing `node --test` suite block: `▶ Suite\n  ✔ sub1\n  ✔ sub2...\n✔ Suite (123.456ms)`
      let j = i + 1;
      const subs = [];
      while (j < lines.length && /^\s+✔\s+/.test(lines[j])) {
        subs.push(lines[j]);
        j++;
      }
      if (subs.length >= 2 && j < lines.length && /^✔\s+/.test(lines[j])) {
        rules.add('test-runners');
        folded = true;
        const summaryLine = lines[j].replace(/\((\d+\.\d)\d*ms\)/, '($1ms)');
        out.push(`${summaryLine} [${subs.length} passed]`);
        i = j + 1;
        continue;
      }
    }
    if (JS_PASS_RE.test(lines[i])) {
      let j = i + 1;
      while (j < lines.length && JS_PASS_RE.test(lines[j])) j++;
      if (j - i >= 4) {
        rules.add('test-runners');
        folded = true;
        const first = lines[i].replace(/\((\d+\.\d)\d*ms\)/, '($1ms)');
        out.push(first, `  ... (${j - i - 1} more passing tests)`);
        i = j;
        continue;
      }
    }
    if (ASCII_PASS_RE.test(lines[i])) {
      let j = i + 1;
      while (j < lines.length && ASCII_PASS_RE.test(lines[j])) j++;
      if (j - i >= 5) {
        rules.add('test-runners');
        folded = true;
        out.push(lines[i], `  ... (${j - i - 2} more PASS test suites collapsed)`, lines[j - 1]);
        i = j;
        continue;
      }
    }
    if (TAP_OK_RE.test(lines[i])) {
      let j = i + 1;
      while (j < lines.length && TAP_OK_RE.test(lines[j])) j++;
      if (j - i >= 5) {
        rules.add('test-runners');
        folded = true;
        out.push(lines[i], `  ... (${j - i - 1} more TAP tests ok)`);
        i = j;
        continue;
      }
    }
    if (NODE_TEST_INFO_RE.test(lines[i])) {
      let j = i;
      const stats = {};
      while (j < lines.length) {
        const m = lines[j].match(NODE_TEST_INFO_RE);
        if (!m) break;
        stats[m[1]] = m[2];
        j++;
      }
      if (j - i >= 4 && stats.tests !== undefined && stats.pass !== undefined) {
        rules.add('test-runners');
        folded = true;
        const dur = stats.duration_ms ? ` in ${(Number(stats.duration_ms) / 1000).toFixed(2)}s` : '';
        const extra = Number(stats.skipped || 0) > 0 ? `, ${stats.skipped} skipped` : '';
        out.push(`[node:test: ${stats.pass}/${stats.tests} passed, ${stats.fail || 0} failed${extra}${dur}]`);
        i = j;
        continue;
      }
    }

    // 4. Maven `[INFO] Downloading / Downloaded from ...` artifact lines & passing Surefire test classes
    if (MAVEN_DL_RE.test(lines[i])) {
      let j = i + 1;
      while (j < lines.length && MAVEN_DL_RE.test(lines[j])) j++;
      if (j - i >= 4) {
        rules.add('test-runners');
        folded = true;
        out.push(`  ... (${j - i} Maven artifact download lines collapsed)`);
        i = j;
        continue;
      }
    }
    if (MAVEN_PASS_RE.test(lines[i])) {
      let j = i;
      let totalTests = 0;
      let totalSkipped = 0;
      while (j < lines.length) {
        const mm = lines[j].match(MAVEN_PASS_RE);
        if (!mm) break;
        totalTests += Number(mm[1]);
        totalSkipped += Number(mm[2]);
        j++;
      }
      if (j - i >= 4) {
        rules.add('test-runners');
        folded = true;
        const skipNote = totalSkipped ? `, ${totalSkipped} skipped` : '';
        out.push(`[maven: ${j - i} test classes passed (${totalTests} tests, 0 failures, 0 errors${skipNote})]`);
        i = j;
        continue;
      }
    }

    out.push(lines[i++]);
  }

  return { lines: folded ? out : lines, folded };
}

/**
 * SMART: Collapses consecutive piped Unicode/ASCII block progress bars (`████▒▒░░ 12 MB / 200 MB`, `[====>   ] 45%`)
 * emitted by `winget`, installers, and non-TTY downloaders down to their final state line.
 */
export function foldBlockProgress(lines, rules) {
  const BLOCK_BAR_RE =
    /^(?:\s*[█▓▒░■□▪▫]{6,}\s+\d|\s*\[[=#>-]{5,}\s*\]\s*\d{1,3}%|\s*\d{1,3}%\s*\[[=#>-]{5,}\s*\])/;
  const PKG_PROGRESS_RE =
    /^(?:Progress:\s+resolved\s+\d+,\s+reused\s+\d+|Downloading\s+\S+:\s+[\d.]+\s*[KMG]?B\/[\d.]+\s*[KMG]?B)/;
  const XFER_TICK_RE =
    /^\S+\s+\d{1,3}%\s+[\d.]+\s*[KMG]?i?B?\s+[\d.]+\s*[KMG]?i?B\/s\s+(?:\d+:\d+|--:--)(?:\s+ETA)?\s*$/;
  let folded = false;
  const out = [];
  for (let i = 0; i < lines.length; ) {
    if (BLOCK_BAR_RE.test(lines[i])) {
      let j = i + 1;
      while (j < lines.length && BLOCK_BAR_RE.test(lines[j])) j++;
      if (j - i >= 3) {
        rules.add('block-progress');
        folded = true;
        out.push(lines[j - 1]);
        i = j;
        continue;
      }
    }
    if (PKG_PROGRESS_RE.test(lines[i])) {
      let j = i + 1;
      let lastProgress = lines[i].startsWith('Progress:') ? lines[i] : '';
      while (j < lines.length && PKG_PROGRESS_RE.test(lines[j])) {
        if (lines[j].startsWith('Progress:')) lastProgress = lines[j];
        j++;
      }
      if (j - i >= 4) {
        rules.add('block-progress');
        folded = true;
        out.push(`  ... (${j - i - 1} package download/progress ticks collapsed)`, lastProgress || lines[j - 1]);
        i = j;
        continue;
      }
    }
    if (XFER_TICK_RE.test(lines[i])) {
      let j = i + 1;
      while (j < lines.length && XFER_TICK_RE.test(lines[j])) j++;
      if (j - i >= 4) {
        rules.add('block-progress');
        folded = true;
        out.push(lines[j - 1]);
        i = j;
        continue;
      }
    }
    out.push(lines[i++]);
  }
  return { lines: folded ? out : lines, folded };
}

/**
 * SMART: Folds compiler diagnostic walls:
 *   1) `gcc`/`clang` long `In file included from ...` chains & cascading template/overload `note:` bursts
 *   2) `rustc`/`cargo clippy` repeated identical `(error|warning): <msg>` blocks (keeps 1st full block + code snippet,
 *      groups duplicate locations `2..N` cleanly, and strips repeated clippy doc URLs)
 */
export function foldCompilerDiagnostics(lines, rules) {
  const INCLUDE_START_RE = /^In file included from\s+.+[:,]\s*$/;
  const INCLUDE_CONT_RE = /^\s+from\s+.+[:,]\s*$/;
  const CPP_NOTE_RE =
    /^.+:\d+(?::\d+)?:\s+note:\s+(?:candidate |in instantiation of |expanded from |while substituting )/;
  const RUST_HDR_RE = /^(error|warning)(?:\[[A-Z0-9]+\])?:\s+(.+)$/;
  const RUST_LOC_RE = /^\s*-->\s+(\S+:\d+:\d+)\s*$/;
  const CLIPPY_URL_RE = /^\s*=\s*help:\s+for further information visit (?:https?:\/\/rust-lang\.github\.io\/rust-clippy\/|\$U\d?\/(?:rust-[\d.]+\/)?index\.html#)/;

  let folded = false;

  // Pass 1: gcc/clang `#include` chains & template/overload `note:` cascades
  const pass1 = [];
  for (let i = 0; i < lines.length; ) {
    if (INCLUDE_START_RE.test(lines[i])) {
      let j = i + 1;
      while (j < lines.length && INCLUDE_CONT_RE.test(lines[j])) j++;
      if (j - i >= 4) {
        rules.add('compiler-diag');
        folded = true;
        pass1.push(lines[i], `                 ... (${j - i - 2} intermediate #include frames omitted)`, lines[j - 1]);
        i = j;
        continue;
      }
    }
    if (CPP_NOTE_RE.test(lines[i])) {
      let j = i + 1;
      while (j < lines.length && CPP_NOTE_RE.test(lines[j])) j++;
      if (j - i >= 4) {
        rules.add('compiler-diag');
        folded = true;
        pass1.push(lines[i], `  ... (${j - i - 2} compiler template/candidate notes omitted)`, lines[j - 1]);
        i = j;
        continue;
      }
    }
    pass1.push(lines[i++]);
  }

  // Pass 1b: gcc/clang verbose source-gutter + caret lines (`   42 | code` + `      | ^~~~`)
  // When >=4 C/C++ diagnostic headers appear, keep the first error's gutter intact and strip
  // redundant caret/pipe gutters from remaining diagnostics (never touching error/fatal/warning/note lines).
  const GCC_DIAG_RE = /^[^:\s][^:]*:\d+(?::\d+)?:\s+(?:fatal\s+error|error|warning|note):\s+/;
  const GCC_CODE_GUTTER_RE = /^\s*\d+\s*\|\s*/;
  const GCC_CARET_GUTTER_RE = /^\s*\|\s*[\^~+\-\s]+$/;
  let gccDiagCount = 0;
  for (const l of pass1) if (GCC_DIAG_RE.test(l)) gccDiagCount++;
  if (gccDiagCount >= 4) {
    const cleaned = [];
    let keptFirstErrorGutter = false;
    let lastWasError = false;
    for (let i = 0; i < pass1.length; ) {
      const line = pass1[i];
      if (GCC_DIAG_RE.test(line)) {
        lastWasError = /:\s+(?:fatal\s+error|error):\s+/.test(line);
        cleaned.push(line);
        i++;
        continue;
      }
      if (GCC_CODE_GUTTER_RE.test(line) && i + 1 < pass1.length && GCC_CARET_GUTTER_RE.test(pass1[i + 1])) {
        if (lastWasError && !keptFirstErrorGutter) {
          keptFirstErrorGutter = true;
          cleaned.push(line, pass1[i + 1]);
        } else {
          rules.add('compiler-diag');
          folded = true;
        }
        i += 2;
        while (i < pass1.length && GCC_CARET_GUTTER_RE.test(pass1[i])) {
          rules.add('compiler-diag');
          folded = true;
          i++;
        }
        continue;
      }
      cleaned.push(line);
      i++;
    }
    pass1.length = 0;
    pass1.push(...cleaned);
  }

  // Pass 2: rustc / cargo clippy repeated identical diagnostic blocks
  const rustBlocks = [];
  for (let i = 0; i < pass1.length; ) {
    const hm = pass1[i].match(RUST_HDR_RE);
    const lm = hm && i + 1 < pass1.length ? pass1[i + 1].match(RUST_LOC_RE) : null;
    if (hm && lm) {
      let j = i + 2;
      while (j < pass1.length && pass1[j].trim() !== '' && !RUST_HDR_RE.test(pass1[j])) {
        j++;
      }
      // Consume single trailing blank separator if present
      const endWithBlank = j < pass1.length && pass1[j].trim() === '' ? j + 1 : j;
      rustBlocks.push({
        isBlock: true,
        key: `${hm[1]}|${hm[2]}`,
        loc: lm[1],
        lines: pass1.slice(i, j),
        hadBlank: endWithBlank > j
      });
      i = endWithBlank;
    } else {
      rustBlocks.push({ isBlock: false, line: pass1[i++] });
    }
  }

  const keyOccurrences = new Map();
  for (const item of rustBlocks) {
    if (item.isBlock) {
      if (!keyOccurrences.has(item.key)) keyOccurrences.set(item.key, []);
      keyOccurrences.get(item.key).push(item.loc);
    }
  }

  const hasRepeats = [...keyOccurrences.values()].some((locs) => locs.length >= 2);
  let out;
  if (!hasRepeats) {
    let clippyUrlCount = 0;
    for (const l of pass1) if (CLIPPY_URL_RE.test(l)) clippyUrlCount++;
    if (clippyUrlCount >= 2) {
      rules.add('compiler-diag');
      folded = true;
      out = pass1.filter((l) => !CLIPPY_URL_RE.test(l));
    } else {
      out = pass1;
    }
  } else {
    const emittedRustKeys = new Set();
    out = [];
    for (const item of rustBlocks) {
      if (!item.isBlock) {
        out.push(item.line);
        continue;
      }
      const locs = keyOccurrences.get(item.key) || [];
      if (locs.length >= 3) {
        if (!emittedRustKeys.has(item.key)) {
          emittedRustKeys.add(item.key);
          rules.add('compiler-diag');
          folded = true;
          const cleanedFirst = item.lines.filter((l) => !CLIPPY_URL_RE.test(l));
          out.push(...cleanedFirst);
          out.push(`  [+${locs.length - 1} identical diagnostics at: ${locs.slice(1).join(', ')}]`);
          if (item.hadBlank) out.push('');
        }
      } else {
        const cleaned = item.lines.filter((l) => {
          if (CLIPPY_URL_RE.test(l)) {
            rules.add('compiler-diag');
            folded = true;
            return false;
          }
          return true;
        });
        out.push(...cleaned);
        if (item.hadBlank) out.push('');
      }
    }
  }

  // Pass 3: gcc/clang repeated diagnostic blocks (exact multi-ABI repeats & >=3 same msg across locations)
  const GCC_HDR_RE = /^([^:\s][^:\n]*:\d+(?::\d+)?):\s+(warning|error):\s+(.+)$/;
  const GCC_SNIP_RE = /^\s*\d*\s*\|/;
  const GCC_SUM_RE = /^\d+ warnings?(?: and \d+ errors?)? generated\.$/;
  const gccBlocks = [];
  for (let i = 0; i < out.length; ) {
    const m = out[i].match(GCC_HDR_RE);
    if (m && !/^https?:\/\//i.test(m[1])) {
      let j = i + 1;
      while (j < out.length && (GCC_SNIP_RE.test(out[j]) || GCC_SUM_RE.test(out[j]))) j++;
      gccBlocks.push({
        isBlock: true,
        exactKey: `${m[1]}|${m[2]}|${m[3]}`,
        msgKey: `${m[2]}|${m[3]}`,
        loc: m[1],
        kind: m[2],
        lines: out.slice(i, j)
      });
      i = j;
    } else {
      gccBlocks.push({ isBlock: false, line: out[i++] });
    }
  }

  const exactCounts = new Map();
  const msgLocs = new Map();
  for (const b of gccBlocks) {
    if (!b.isBlock) continue;
    exactCounts.set(b.exactKey, (exactCounts.get(b.exactKey) || 0) + 1);
    if (!msgLocs.has(b.msgKey)) msgLocs.set(b.msgKey, []);
    msgLocs.get(b.msgKey).push(b.loc);
  }
  const hasGccDup =
    [...exactCounts.values()].some((c) => c >= 2) ||
    [...msgLocs.values()].some((ls) => ls.length >= 3);

  let afterGcc = out;
  if (hasGccDup) {
    const seenExact = new Set();
    const seenMsg = new Set();
    afterGcc = [];
    for (const b of gccBlocks) {
      if (!b.isBlock) {
        afterGcc.push(b.line);
        continue;
      }
      const exCnt = exactCounts.get(b.exactKey) || 1;
      const locs = msgLocs.get(b.msgKey) || [];
      if (locs.length >= 3) {
        if (!seenMsg.has(b.msgKey)) {
          seenMsg.add(b.msgKey);
          rules.add('compiler-diag');
          folded = true;
          afterGcc.push(...b.lines);
          const rest = locs.slice(1);
          const shown = rest.slice(0, 12).join(', ');
          const extra = rest.length > 12 ? `, ... (+${rest.length - 12} more)` : '';
          afterGcc.push(`  [+${rest.length} identical ${b.kind}s at: ${shown}${extra}]`);
        }
      } else if (exCnt >= 2) {
        if (!seenExact.has(b.exactKey)) {
          seenExact.add(b.exactKey);
          rules.add('compiler-diag');
          folded = true;
          afterGcc.push(...b.lines);
          afterGcc.push(`  [+${exCnt - 1} identical repeat(s) omitted]`);
        }
      } else {
        afterGcc.push(...b.lines);
      }
    }
  }

  // Pass 4: kotlinc repeated `w:` warnings (>=3 identical messages -> keep 1st + compact per-basename summary)
  const KOTLIN_WARN_RE = /^(?:\[(#R\d+)\]\s+)?w:\s+((?:file:\/\/)?\S+?):(\d+(?::\d+)?)\s+(.+)$/;
  const SAME_AS_REF_RE = /^\s*\[= same as (#R\d+)\s+\(\d+B\)\]\s*$/;
  const kwGroups = new Map();
  const kwMeta = afterGcc.map((l) => {
    const m = l.match(KOTLIN_WARN_RE);
    if (!m) return null;
    const refTag = m[1] || null;
    const filePath = m[2];
    const lineCol = m[3];
    const msg = m[4];
    const base = filePath.split('/').pop() || filePath;
    if (!kwGroups.has(msg)) kwGroups.set(msg, []);
    kwGroups.get(msg).push({ base, lineCol, refTag });
    return { msg, refTag };
  });

  const hasKwDup = [...kwGroups.values()].some((arr) => arr.length >= 3);
  let afterKotlin = afterGcc;
  if (hasKwDup) {
    const foldedRefs = new Set();
    for (const items of kwGroups.values()) {
      if (items.length >= 3) {
        for (const it of items) {
          if (it.refTag) foldedRefs.add(it.refTag);
        }
      }
    }
    const emittedKw = new Set();
    const ktOut = [];
    for (let i = 0; i < afterGcc.length; i++) {
      const meta = kwMeta[i];
      if (!meta) {
        const sm = afterGcc[i].match(SAME_AS_REF_RE);
        if (sm && foldedRefs.has(sm[1])) {
          rules.add('compiler-diag');
          folded = true;
          continue;
        }
        ktOut.push(afterGcc[i]);
        continue;
      }
      const items = kwGroups.get(meta.msg);
      if (items.length < 3) {
        ktOut.push(afterGcc[i]);
        continue;
      }
      if (!emittedKw.has(meta.msg)) {
        emittedKw.add(meta.msg);
        rules.add('compiler-diag');
        folded = true;
        ktOut.push(afterGcc[i].replace(/^\[#R\d+\]\s+/, ''));
        const rest = items.slice(1);
        const byBase = new Map();
        for (const r of rest) {
          if (!byBase.has(r.base)) byBase.set(r.base, []);
          byBase.get(r.base).push(r.lineCol);
        }
        const parts = [];
        for (const [base, lcList] of byBase.entries()) {
          const shown = lcList.slice(0, 8).join(',');
          const extra = lcList.length > 8 ? ` (+${lcList.length - 8} more)` : '';
          parts.push(`${base}:${shown}${extra}`);
        }
        ktOut.push(`  [+${rest.length} more identical warnings: ${parts.join('; ')}]`);
      }
    }
    afterKotlin = ktOut;
  }

  // Pass 5: 100% lossless grouping of repeated diagnostics across ESLint, Ruff/Flake8, Go build & tsc
  // Preserves EVERY file:line:col location while writing the repeated diagnostic message once.
  const ESLINT_FILE_RE = /^(?!\s)(?:[A-Za-z]:\\|\/|\$P\d?[\\/]|[\w.@/-]+\/)[^\r\n]+\.[A-Za-z0-9]{1,8}$/;
  const ESLINT_DIAG_RE = /^\s+(\d+:\d+)\s+(warning|error)\s+(.+?)(?:\s{2,}(\S+))?\s*$/;
  const ONE_LINE_DIAG_RE =
    /^((?:[A-Za-z]:\\)?[^\r\n:()]+?\.[A-Za-z0-9]{1,8})(?::(\d+:\d+):|\((\d+,\d+)\):)\s+((?:(?:error|warning)\s+[A-Z]+\d+:|[A-Z]{1,4}\d{2,4}\s+|undefined:\s+|cannot\s+|imported and not used:).+)$/;
  const GO_PKG_HDR_RE = /^#\s+\S+\/\S+\s*$/;

  const diagItems = [];
  const diagGroups = new Map();
  for (let i = 0; i < afterKotlin.length; ) {
    // 2-line ESLint block: file header + 1+ indented `line:col warning|error msg rule`
    if (ESLINT_FILE_RE.test(afterKotlin[i]) && i + 1 < afterKotlin.length && ESLINT_DIAG_RE.test(afterKotlin[i + 1])) {
      const file = afterKotlin[i];
      let j = i + 1;
      const entries = [];
      while (j < afterKotlin.length && ESLINT_DIAG_RE.test(afterKotlin[j])) {
        const m = afterKotlin[j].match(ESLINT_DIAG_RE);
        const msgKey = m[4] ? `${m[2]} ${m[3]} (${m[4]})` : `${m[2]} ${m[3]}`;
        entries.push({ loc: `${file}:${m[1]}`, msgKey, raw: afterKotlin[j] });
        j++;
      }
      if (entries.length === 1) {
        const e = entries[0];
        diagItems.push({ kind: 'diag', msgKey: e.msgKey, loc: e.loc, rawLines: [file, e.raw] });
        if (!diagGroups.has(e.msgKey)) diagGroups.set(e.msgKey, []);
        diagGroups.get(e.msgKey).push(e.loc);
        i = j;
        continue;
      }
    }
    // Optional Go `# pkg` header followed immediately by a single-line Go diagnostic
    if (GO_PKG_HDR_RE.test(afterKotlin[i]) && i + 1 < afterKotlin.length && ONE_LINE_DIAG_RE.test(afterKotlin[i + 1])) {
      const m = afterKotlin[i + 1].match(ONE_LINE_DIAG_RE);
      const loc = m[3] ? `${m[1]}(${m[3]})` : `${m[1]}:${m[2]}`;
      const msgKey = m[4].trim();
      diagItems.push({ kind: 'diag', msgKey, loc, rawLines: [afterKotlin[i], afterKotlin[i + 1]] });
      if (!diagGroups.has(msgKey)) diagGroups.set(msgKey, []);
      diagGroups.get(msgKey).push(loc);
      i += 2;
      continue;
    }
    const om = afterKotlin[i].match(ONE_LINE_DIAG_RE);
    if (om) {
      const loc = om[3] ? `${om[1]}(${om[3]})` : `${om[1]}:${om[2]}`;
      const msgKey = om[4].trim();
      diagItems.push({ kind: 'diag', msgKey, loc, rawLines: [afterKotlin[i]] });
      if (!diagGroups.has(msgKey)) diagGroups.set(msgKey, []);
      diagGroups.get(msgKey).push(loc);
      i++;
      continue;
    }
    diagItems.push({ kind: 'raw', rawLines: [afterKotlin[i++]] });
  }

  const hasDiagGroup = [...diagGroups.values()].some((locs) => locs.length >= 4);
  if (!hasDiagGroup) {
    return { lines: folded ? afterKotlin : lines, folded };
  }

  const emittedDiag = new Set();
  const finalOut = [];
  for (const item of diagItems) {
    if (item.kind !== 'diag') {
      finalOut.push(...item.rawLines);
      continue;
    }
    const locs = diagGroups.get(item.msgKey);
    if (locs.length < 4) {
      finalOut.push(...item.rawLines);
      continue;
    }
    if (emittedDiag.has(item.msgKey)) continue;
    emittedDiag.add(item.msgKey);
    rules.add('compiler-diag');
    folded = true;
    finalOut.push(`[diag ×${locs.length}] ${item.msgKey}`);
    // Pack locations cleanly (<=120 chars per line, 100% lossless)
    let curLine = '  ';
    for (let k = 0; k < locs.length; k++) {
      const sep = curLine.length > 2 ? ', ' : '';
      if (curLine.length > 2 && curLine.length + sep.length + locs[k].length > 120) {
        finalOut.push(curLine);
        curLine = `  ${locs[k]}`;
      } else {
        curLine += sep + locs[k];
      }
    }
    if (curLine.length > 2) finalOut.push(curLine);
  }
  return { lines: finalOut, folded: true };
}
