/**
 * Zero-dependency alternate-screen TUI inspired by `QNIX-Dev/eligibility-antigravity-patcher`.
 * Features rounded cyan panels, borderless status tables, arrow-key/spacebar navigation,
 * and guaranteed terminal restoration on exit or Ctrl+C.
 */

const ESC = '\x1b[';
const ANSI_STRIP_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

export const S = Object.freeze({
  reset: `${ESC}0m`,
  bold: `${ESC}1m`,
  dim: `${ESC}2m`,
  white: `${ESC}1;97m`,
  cyan: `${ESC}38;5;39m`,
  cyanBold: `${ESC}1;38;5;39m`,
  mint: `${ESC}38;5;48m`,
  mintBold: `${ESC}1;38;5;48m`,
  yellow: `${ESC}33m`,
  red: `${ESC}1;31m`
});

export const BADGE = Object.freeze({
  on: `${S.mintBold}on${S.reset}`,
  off: `${S.dim}off${S.reset}`,
  recommended: `${S.cyan}recommended${S.reset}`,
  experimental: `${S.yellow}experimental${S.reset}`,
  dev: `${S.yellow}dev${S.reset}`,
  optIn: `${S.dim}opt-in${S.reset}`,
  check: `${S.mintBold}✓${S.reset}`
});

function formatHint(hint) {
  if (!hint) return '';
  const text = String(hint);
  return text.includes('\x1b[') ? `  ${text}${S.reset}` : `  ${S.dim}${text}${S.reset}`;
}

/** Column width for labels so hints line up (capped; overlong labels just overflow). */
function labelColumn(choices) {
  const cap = Math.floor(termWidth() * 0.45);
  let w = 0;
  for (const c of choices) if (c.hint) w = Math.max(w, visibleLen(c.label));
  return Math.min(w, cap);
}

function alignLabel(styled, raw, width, hint) {
  if (!hint) return styled;
  const pad = width - visibleLen(raw);
  return pad > 0 ? styled + ' '.repeat(pad) : styled;
}

export function stripAnsi(str) {
  return String(str || '').replace(ANSI_STRIP_RE, '');
}

export function visibleLen(str) {
  return [...stripAnsi(str)].length;
}

export function truncateVisible(str, maxLen) {
  if (maxLen <= 1) return '';
  if (visibleLen(str) <= maxLen) return str;
  const plain = stripAnsi(str);
  return [...plain].slice(0, maxLen - 1).join('') + '…';
}

export function padVisible(str, width) {
  const len = visibleLen(str);
  if (len >= width) return truncateVisible(str, width);
  return str + ' '.repeat(width - len);
}

export function termWidth() {
  const cols = Number(process.stdout.columns || 84);
  return Math.max(56, Math.min(cols, 108));
}

export function renderPanel({ title = '', subtitle = '', lines = [], width = termWidth() }) {
  const inner = width - 4;
  const topTitle = title ? ` ${title} ` : '';
  const topFill = Math.max(1, width - 3 - visibleLen(topTitle));
  const top = `${S.cyan}╭─${S.reset}${topTitle}${S.cyan}${'─'.repeat(topFill)}╮${S.reset}`;

  const body = lines.map((line) => {
    const fitted = padVisible(line, inner);
    return `${S.cyan}│${S.reset} ${fitted} ${S.cyan}│${S.reset}`;
  });

  const botSub = subtitle ? ` ${subtitle} ` : '';
  const botFill = Math.max(1, width - 3 - visibleLen(botSub));
  const bottom = `${S.cyan}╰${'─'.repeat(botFill)}${S.reset}${botSub}${S.cyan}─╯${S.reset}`;
  return [top, ...body, bottom].join('\n');
}

export function renderTable(headers, rows, maxWidth) {
  const colCount = headers.length;
  const widths = headers.map((h, i) => {
    let w = visibleLen(h);
    for (const r of rows) w = Math.max(w, visibleLen(r[i] || ''));
    return w;
  });
  const gap = 2;
  const total = widths.reduce((a, b) => a + b, 0) + gap * (colCount - 1);
  if (total > maxWidth) {
    const excess = total - maxWidth;
    widths[colCount - 1] = Math.max(8, widths[colCount - 1] - excess);
  }
  const fmtRow = (cells, isHdr = false) =>
    cells
      .map((c, i) => {
        const fitted = i === colCount - 1 ? truncateVisible(c || '', widths[i]) : padVisible(c || '', widths[i]);
        return isHdr ? `${S.dim}${fitted}${S.reset}` : fitted;
      })
      .join(' '.repeat(gap));

  return [fmtRow(headers, true), ...rows.map((r) => fmtRow(r, false))];
}

export class TuiScreen {
  constructor() {
    this.active = false;
    this._spinnerTimer = null;
    this._onSignal = () => {
      this.leave();
      process.exit(130);
    };
  }

  _stopSpinner() {
    if (this._spinnerTimer) {
      clearInterval(this._spinnerTimer);
      this._spinnerTimer = null;
    }
  }

  enter() {
    if (this.active || !process.stdout.isTTY || !process.stdin.isTTY) return;
    this.active = true;
    process.stdout.write('\x1b[?1049h\x1b[?25l\x1b[H\x1b[J');
    process.on('SIGINT', this._onSignal);
    process.on('SIGTERM', this._onSignal);
  }

  leave() {
    this._stopSpinner();
    if (!this.active) return;
    this.active = false;
    try {
      if (process.stdin.isTTY && process.stdin.isRaw) process.stdin.setRawMode(false);
    } catch {}
    process.stdin.pause();
    process.stdout.write('\x1b[?25h\x1b[?1049l');
    process.off('SIGINT', this._onSignal);
    process.off('SIGTERM', this._onSignal);
  }

  draw(content) {
    process.stdout.write('\x1b[H\x1b[J' + content + '\n');
  }

  readKey() {
    return new Promise((resolve) => {
      const stdin = process.stdin;
      stdin.setRawMode(true);
      stdin.resume();
      const onData = (buf) => {
        stdin.off('data', onData);
        try { stdin.setRawMode(false); } catch {}
        stdin.pause();
        const s = buf.toString('utf8');
        if (s === '\x03') return resolve('ctrl-c');
        if (s === '\x1b[A' || s === 'k') return resolve('up');
        if (s === '\x1b[B' || s === 'j') return resolve('down');
        if (s === '\r' || s === '\n') return resolve('enter');
        if (s === ' ') return resolve('space');
        if (s === '\x1b' || s === 'q') return resolve('escape');
        return resolve(s);
      };
      stdin.on('data', onData);
    });
  }

  async select({ headerFn, prompt, choices, initialIndex }) {
    // Remember cursor per prompt so toggles inside sub-menu loops keep focus.
    if (!this._lastIdx) this._lastIdx = new Map();
    const start = initialIndex ?? this._lastIdx.get(prompt) ?? 0;
    let idx = Math.max(0, Math.min(start, choices.length - 1));
    const pick = (v) => { this._lastIdx.set(prompt, idx); return v; };
    const colW = labelColumn(choices);
    while (true) {
      const lines = [headerFn(), '', `${S.cyanBold}?${S.reset} ${S.white}${prompt}${S.reset}`, ''];
      for (let i = 0; i < choices.length; i++) {
        const c = choices[i];
        const focused = i === idx;
        const ptr = focused ? `${S.cyanBold}❯${S.reset}` : ' ';
        const lbl = focused ? `${S.cyanBold}${c.label}${S.reset}` : c.label;
        const hint = formatHint(c.hint);
        lines.push(` ${ptr} ${alignLabel(lbl, c.label, colW, c.hint)}${hint}`);
      }
      this.draw(lines.join('\n'));
      const key = await this.readKey();
      if (key === 'ctrl-c') return null;
      if (key === 'escape') return '__back__';
      if (key === 'up') idx = (idx - 1 + choices.length) % choices.length;
      else if (key === 'down') idx = (idx + 1) % choices.length;
      else if (key === 'enter') return pick(choices[idx].value);
      else if (key === 'space' && choices[idx].toggle) return pick(choices[idx].value);
    }
  }

  async multiSelect({ headerFn, prompt, choices }) {
    const selected = new Set(choices.filter((c) => c.checked).map((c) => c.value));
    let idx = 0;
    const colW = labelColumn(choices);
    while (true) {
      const lines = [
        headerFn(),
        '',
        `${S.cyanBold}?${S.reset} ${S.white}${prompt}${S.reset} ${S.dim}(space toggle · enter save · esc cancel)${S.reset}`,
        ''
      ];
      for (let i = 0; i < choices.length; i++) {
        const c = choices[i];
        const focused = i === idx;
        const checked = selected.has(c.value);
        const ptr = focused ? `${S.cyanBold}❯${S.reset}` : ' ';
        const box = checked ? `${S.mintBold}●${S.reset}` : `${S.dim}○${S.reset}`;
        const lbl = focused ? `${S.cyanBold}${c.label}${S.reset}` : checked ? `${S.mint}${c.label}${S.reset}` : c.label;
        const hint = formatHint(c.hint);
        lines.push(` ${ptr} ${box} ${alignLabel(lbl, c.label, colW, c.hint)}${hint}`);
      }
      this.draw(lines.join('\n'));
      const key = await this.readKey();
      if (key === 'ctrl-c' || key === 'escape') return null;
      if (key === 'up') idx = (idx - 1 + choices.length) % choices.length;
      else if (key === 'down') idx = (idx + 1) % choices.length;
      else if (key === 'space') {
        const v = choices[idx].value;
        if (selected.has(v)) selected.delete(v);
        else selected.add(v);
      } else if (key === 'enter') {
        return [...selected];
      }
    }
  }

  async showOutput({ headerFn, title, bodyLines }) {
    const panel = renderPanel({ title: `${S.white}${title}${S.reset}`, lines: bodyLines });
    this.draw([headerFn(), '', panel, '', `${S.dim}Press any key to return…${S.reset}`].join('\n'));
    await this.readKey();
  }

  async withSpinner({ headerFn, title = 'Working', message = 'Please wait…', task }) {
    let frame = 0;
    let currentMsg = String(message || 'Please wait…');
    let currentDetail = '';
    const startedAt = Date.now();

    const render = () => {
      if (!this.active) return;
      const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
      const glyph = `${S.cyanBold}${SPINNER_FRAMES[frame % SPINNER_FRAMES.length]}${S.reset}`;
      const lines = [`${glyph} ${S.white}${currentMsg}${S.reset} ${S.dim}(${elapsed}s)${S.reset}`];
      if (currentDetail) lines.push(`  ${S.dim}${currentDetail}${S.reset}`);
      const panel = renderPanel({
        title: `${S.white}${title}${S.reset}`,
        subtitle: `${S.dim}running…${S.reset}`,
        lines
      });
      this.draw([headerFn(), '', panel].join('\n'));
    };

    const update = (msg, detail = '') => {
      if (msg !== undefined && msg !== null) currentMsg = String(msg);
      if (detail !== undefined) currentDetail = String(detail || '');
      render();
    };

    render();
    this._stopSpinner();
    this._spinnerTimer = setInterval(() => {
      frame++;
      render();
    }, 90);
    try {
      // Yield one tick so even short/synchronous tasks paint the progress indicator first.
      await new Promise((resolve) => setTimeout(resolve, 16));
      return await task(update);
    } finally {
      this._stopSpinner();
    }
  }

  async promptNumber({ headerFn, prompt, current, min, max, unit = '', hint = '' }) {
    let value = String(current ?? '');
    let error = '';
    const rangeHint = `${min}..${max}${unit ? ` ${unit}` : ''}`;

    while (true) {
      const lines = [
        `${S.cyanBold}?${S.reset} ${S.white}${prompt}${S.reset} ${S.dim}(${rangeHint})${S.reset}`,
        ...(hint ? [`  ${S.dim}${hint}${S.reset}`] : []),
        '',
        `  ${S.cyanBold}>${S.reset} ${S.white}${value}${S.reset}${S.cyan}▏${S.reset}${unit ? ` ${S.dim}${unit}${S.reset}` : ''}`,
        ...(error ? ['', `  ${S.red}! ${error}${S.reset}`] : [])
      ];
      const panel = renderPanel({
        title: `${S.white}Enter Value${S.reset}`,
        subtitle: `${S.dim}digits · backspace · enter save · esc cancel${S.reset}`,
        lines
      });
      this.draw([headerFn(), '', panel].join('\n'));

      const key = await this.readKey();
      if (key === 'ctrl-c' || key === 'escape') return null;
      if (key === 'enter') {
        const trimmed = value.trim();
        const num = Number(trimmed);
        if (!trimmed || !Number.isInteger(num) || num < min || num > max) {
          error = `Enter a whole number between ${min} and ${max}.`;
          continue;
        }
        return num;
      }
      if (key === '\x7f' || key === '\b') {
        value = value.slice(0, -1);
        error = '';
      } else if (/^\d+$/.test(key)) {
        if (value.length < 6) value += key;
        error = '';
      }
    }
  }
}
