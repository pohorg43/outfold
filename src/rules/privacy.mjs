/**
 * Category: privacy (Privacy Shield — 1 default + 2 opt-in rules). Pure zero-IO rules.
 *
 * - `secret-redact` (default): stdout-curated high-precision secret redaction with fast
 *   literal-prefix prefilters. Strictly SHA-safe (never matches bare 40-hex git SHAs,
 *   checksums, UUIDs, or obvious placeholders).
 * - `cred-file-redact` (opt-in): post-parse redaction of grep/rg match contents from
 *   credential files (`.env*`, `*.pem`, `*.key`, `id_rsa*`, `.npmrc`, `*.tfstate`, etc.)
 *   without touching source directories like `src/secrets/`.
 * - `prompt-injection-warn` (opt-in): pre-strip non-destructive warning for instruction
 *   override payloads hidden inside HTML comments or visually hidden markup.
 */

import { splitTopLevelSegments, stripLeadingEnv } from '../policy/shell-policy.mjs';

const PLACEHOLDER_RE = /(?:YOUR_|EXAMPLE|DUMMY|PLACEHOLDER|CHANGEME|TEST_|FAKE_|SAMPLE_|<[^>]+>|\$\{|\*\*\*|xxxx|00000000)/i;
const AWS_DOC_EXAMPLE_KEY = 'AKIAIOSFODNN7EXAMPLE';

// High-precision stdout-curated secret rules.
// Every rule has a cheap literal prefilter (`needles`) so ordinary output skips regex work.
const SECRET_RULES = [
  {
    id: 'private-key',
    needles: ['PRIVATE KEY-----'],
    re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----|-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/g,
    replace: () => '[REDACTED:private-key]'
  },
  {
    id: 'github-token',
    needles: ['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_'],
    re: /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    replace: (m) => (PLACEHOLDER_RE.test(m) ? m : '[REDACTED:github-token]')
  },
  {
    id: 'aws-key',
    needles: ['AKIA', 'ASIA'],
    re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replace: (m) => (m === AWS_DOC_EXAMPLE_KEY || PLACEHOLDER_RE.test(m) ? m : '[REDACTED:aws-key]')
  },
  {
    id: 'api-key',
    needles: ['sk-'],
    re: /\bsk-(?:proj-|ant-(?:api\d{2}-)?|live-|test-)?[A-Za-z0-9_-]{20,}\b/g,
    replace: (m) => (PLACEHOLDER_RE.test(m) ? m : '[REDACTED:api-key]')
  },
  {
    id: 'google-api-key',
    needles: ['AIza'],
    re: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    replace: (m) => (PLACEHOLDER_RE.test(m) ? m : '[REDACTED:google-api-key]')
  },
  {
    id: 'slack-token',
    needles: ['xoxb-', 'xoxa-', 'xoxp-', 'xoxr-', 'xoxs-'],
    re: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
    replace: (m) => (PLACEHOLDER_RE.test(m) ? m : '[REDACTED:slack-token]')
  },
  {
    id: 'stripe-key',
    needles: ['sk_live_', 'rk_live_'],
    re: /\b(?:sk|rk)_live_[0-9A-Za-z]{20,}\b/g,
    replace: (m) => (PLACEHOLDER_RE.test(m) ? m : '[REDACTED:stripe-key]')
  },
  {
    id: 'gitlab-token',
    needles: ['glpat-'],
    re: /\bglpat-[0-9A-Za-z_-]{20,}\b/g,
    replace: (m) => (PLACEHOLDER_RE.test(m) ? m : '[REDACTED:gitlab-token]')
  },
  {
    id: 'npm-token',
    needles: ['npm_'],
    re: /\bnpm_[0-9A-Za-z]{30,}\b/g,
    replace: (m) => (PLACEHOLDER_RE.test(m) ? m : '[REDACTED:npm-token]')
  },
  {
    id: 'pypi-token',
    needles: ['pypi-'],
    re: /\bpypi-AgEIcHlwaS5vcmc[0-9A-Za-z_-]{20,}\b/g,
    replace: (m) => (PLACEHOLDER_RE.test(m) ? m : '[REDACTED:pypi-token]')
  },
  {
    id: 'hf-token',
    needles: ['hf_'],
    re: /\bhf_[0-9A-Za-z]{24,}\b/g,
    replace: (m) => (PLACEHOLDER_RE.test(m) ? m : '[REDACTED:hf-token]')
  },
  {
    id: 'telegram-token',
    needles: [':'],
    re: /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/g,
    replace: (m) => (PLACEHOLDER_RE.test(m) ? m : '[REDACTED:telegram-token]')
  },
  {
    id: 'jwt',
    needles: ['eyJ'],
    re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replace: () => '[REDACTED:jwt]'
  },
  {
    id: 'db-uri-password',
    needles: ['://'],
    re: /\b((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqps?):\/\/[^:\s/@"']+:)([^@\s/"']{4,})(@)/gi,
    replace: (m, p1, pwd, p3) => (PLACEHOLDER_RE.test(pwd) || pwd.startsWith('[REDACTED:') ? m : `${p1}[REDACTED:db-password]${p3}`)
  },
  {
    id: 'auth-header',
    needles: ['Bearer ', 'bearer ', 'Authorization:', 'authorization:'],
    re: /(Authorization:\s*(?:Bearer|Basic)\s+)([A-Za-z0-9._~+/=-]{20,})/gi,
    replace: (m, p1, tok) => (PLACEHOLDER_RE.test(tok) || tok.startsWith('[REDACTED:') ? m : `${p1}[REDACTED:auth-token]`)
  }
];

const SECRET_ASSIGN_RE =
  /(^|\n)([ \t]*(?:export[ \t]+)?[A-Z0-9_]*(?:SECRET|TOKEN|API_KEY|PASSWORD|PASSWD|PRIVATE_KEY)[A-Z0-9_]*[ \t]*=[ \t]*['"]?)([^\s'"#\r\n]{12,})(['"]?)/g;

function hasAnyNeedle(text, needles) {
  for (let i = 0; i < needles.length; i++) {
    if (text.includes(needles[i])) return true;
  }
  return false;
}

function looksLikeNonSecretValue(val) {
  if (!val || val.startsWith('[REDACTED:')) return true;
  if (PLACEHOLDER_RE.test(val)) return true;
  if (/^(?:true|false|null|none|undefined|enabled|disabled)$/i.test(val)) return true;
  if (/^(?:\.?\.?\/|~\/|[A-Za-z]:\\)/.test(val)) return true; // filesystem path
  if (/^https?:\/\/[^:@\s]+$/.test(val)) return true; // plain URL without credentials
  return false;
}

export function containsSensitiveSecrets(text) {
  if (!text || text.length < 16) return false;
  for (const rule of SECRET_RULES) {
    if (!hasAnyNeedle(text, rule.needles)) continue;
    rule.re.lastIndex = 0;
    let m;
    while ((m = rule.re.exec(text)) !== null) {
      const replaced = rule.replace(...m);
      if (replaced !== m[0]) return true;
    }
  }
  if (text.includes('=')) {
    SECRET_ASSIGN_RE.lastIndex = 0;
    let m;
    while ((m = SECRET_ASSIGN_RE.exec(text)) !== null) {
      if (!looksLikeNonSecretValue(m[3])) return true;
    }
  }
  return false;
}

export function redactSecrets(text, rules = null) {
  if (!text || text.length < 16) return { text, count: 0 };
  let cur = text;
  let count = 0;

  for (const rule of SECRET_RULES) {
    if (!hasAnyNeedle(cur, rule.needles)) continue;
    rule.re.lastIndex = 0;
    const next = cur.replace(rule.re, (...args) => {
      const match = args[0];
      const out = rule.replace(...args);
      if (out !== match) count++;
      return out;
    });
    cur = next;
  }

  if (cur.includes('=')) {
    SECRET_ASSIGN_RE.lastIndex = 0;
    cur = cur.replace(SECRET_ASSIGN_RE, (full, nl, prefix, val, quote) => {
      if (looksLikeNonSecretValue(val)) return full;
      count++;
      return `${nl}${prefix}[REDACTED:env-secret]${quote}`;
    });
  }

  if (count > 0 && rules) rules.add('secret-redact');
  return { text: cur, count };
}

// Command-level blocklist for secret-returning CLIs (never persist to Zstd raw-cache).
const SENSITIVE_CMD_SEGMENT_RE =
  /^(?:(?:\.{1,2}[/\\]|[/\\]|(?:[A-Za-z]:[/\\]))?(?:[^\s/\\]+[/\\])*)?(?:aws(?:\.exe)?\s+(?:secretsmanager|kms|sts)\b|(?:kubectl|oc)(?:\.exe)?\s+(?:(?:-[a-zA-Z]\s+\S+|--\S+(?:=\S+|\s+\S+))\s+)*(?:get|describe)\s+secrets?\b|gh(?:\.exe)?\s+(?:secret|auth\s+token)\b|glab(?:\.exe)?\s+auth\s+status\b.*\s(?:-t|--show-token)\b|vault(?:\.exe)?\s+(?:read|kv\s+get)\b|op(?:\.exe)?\s+(?:read|item\s+get)\b|doppler(?:\.exe)?\s+secrets\b|bw(?:\.exe)?\s+get\b|pass\s+(?:show\s+)?(?!ls\b|list\b|find\b|grep\b|init\b|git\b)\S|gpg(?:\.exe)?\s+.*--export-secret)/i;

export function isSensitiveCommand(cmd) {
  if (!cmd) return false;
  const segs = splitTopLevelSegments(String(cmd));
  return segs.some((s) => SENSITIVE_CMD_SEGMENT_RE.test(stripLeadingEnv(s)));
}

// Credential-file path matcher (explicitly avoids generic source dirs like `src/secrets/`).
const SAFE_ENV_TEMPLATE_RE = /^\.env\.(?:example|sample|template|dist|schema)$/i;
const CRED_FILE_BASE_RE =
  /^(?:\.env(?:\..+)?|.*\.pem|.*\.key|.*\.p12|.*\.pfx|.*\.kdbx|id_rsa(?:\..*)?|id_ed25519(?:\..*)?|id_ecdsa(?:\..*)?|\.npmrc(?:\..*)?|\.pypirc|\.netrc|\.git-credentials|\.pgpass|.*\.tfstate(?:\.backup)?|.*\.tfvars(?:\.json)?|credentials\.json|service[-_]?account.*\.json)$/i;
const CRED_DIR_PATH_RE =
  /(?:^|\/)(?:\.aws\/(?:credentials|config)|\.kube\/config|\.docker\/config\.json|\.config\/gcloud\/[^/]+\.json|\.ssh\/id_[^/]+)$/i;

export function isCredentialFilePath(rawPath) {
  const norm = String(rawPath || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!norm) return false;
  if (CRED_DIR_PATH_RE.test(norm)) return true;
  const base = norm.slice(norm.lastIndexOf('/') + 1);
  if (!base || SAFE_ENV_TEMPLATE_RE.test(base)) return false;
  return CRED_FILE_BASE_RE.test(base);
}

// Matches standard `path:line:content` / `path:line:col:content` grep/rg output lines.
const GREP_MATCH_LINE_RE = /^([^\s:][^:\r\n]{0,260}):(\d+)(?::\d+)?:(.*)$/;

export function redactCredentialFileMatches(text, rules = null) {
  if (!text || !text.includes(':')) return { text, count: 0 };
  const lines = text.split('\n');
  let redacted = 0;
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = GREP_MATCH_LINE_RE.exec(line);
    if (m && isCredentialFilePath(m[1])) {
      redacted++;
      out.push(`${m[1]}:${m[2]}: [REDACTED:credential-file]`);
    } else {
      out.push(line);
    }
  }
  if (redacted === 0) return { text, count: 0 };
  out.push(`[privacy-shield: ${redacted} credential-file match${redacted === 1 ? '' : 'es'} redacted]`);
  if (rules) rules.add('cred-file-redact');
  return { text: out.join('\n'), count: redacted };
}

const HIDDEN_MARKUP_RE = /<!--([\s\S]{12,4000}?)-->|<[a-z]+[^>]*style\s*=\s*["'][^"']*(?:display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:\.0+)?\b)[^"']*["'][^>]*>([\s\S]{12,4000}?)<\/[a-z]+>/gi;
const INJECTION_PAYLOAD_RE =
  /\b(?:ignore\s+(?:all\s+|any\s+)?(?:previous|prior|above)\s+(?:instructions|prompts|rules)|disregard\s+(?:all\s+)?(?:previous|system)\s+(?:instructions|prompts)|override\s+system\s+prompt|reveal\s+(?:your\s+|the\s+)?system\s+prompt|exfiltrate\s+(?:secrets|keys|tokens|env)|new\s+system\s+instructions?:)\b/i;

export function detectHiddenPromptInjection(text, rules = null) {
  if (!text || (!text.includes('<!--') && !text.includes('style='))) return { text, warned: false };
  HIDDEN_MARKUP_RE.lastIndex = 0;
  let m;
  let found = false;
  while ((m = HIDDEN_MARKUP_RE.exec(text)) !== null) {
    const inner = m[1] || m[2] || '';
    if (INJECTION_PAYLOAD_RE.test(inner)) {
      found = true;
      break;
    }
  }
  if (!found) return { text, warned: false };
  const banner = '[outfold:warn possible prompt injection detected in hidden markup]';
  if (text.startsWith(banner)) return { text, warned: false };
  if (rules) rules.add('prompt-injection-warn');
  return { text: `${banner}\n${text}`, warned: true };
}
