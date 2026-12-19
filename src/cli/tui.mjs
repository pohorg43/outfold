/**
 * Zero-dependency alternate-screen TUI inspired by `QNIX-Dev/eligibility-antigravity-patcher`.
 * Features rounded cyan panels, borderless status tables, arrow-key/spacebar navigation,
 * and guaranteed terminal restoration on exit or Ctrl+C.
 */

const ESC = '\x1b[';
const ANSI_STRIP_RE = /\x1b\[[0-9;]*[A-Za-z]/g;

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
    this._onSignal = () => {
      this.leave();
      process.exit(130);
    };
  }

  enter() {
    if (this.active || !process.stdout.isTTY || !process.stdin.isTTY) return;
    this.active = true;
    process.stdout.write('\x1b[?1049h\x1b[?25l\x1b[H\x1b[J');
    process.on('SIGINT', this._onSignal);
    process.on('SIGTERM', this._onSignal);
  }

  leave() {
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

  async select({ headerFn, prompt, choices, initialIndex = 0 }) {
    let idx = Math.max(0, Math.min(initialIndex, choices.length - 1));
    while (true) {
      const lines = [headerFn(), '', `${S.cyanBold}?${S.reset} ${S.white}${prompt}${S.reset}`, ''];
      for (let i = 0; i < choices.length; i++) {
        const c = choices[i];
        const focused = i === idx;
        const ptr = focused ? `${S.cyanBold}❯${S.reset}` : ' ';
        const lbl = focused ? `${S.cyanBold}${c.label}${S.reset}` : c.label;
        const hint = c.hint ? `  ${S.dim}${c.hint}${S.reset}` : '';
        lines.push(` ${ptr} ${lbl}${hint}`);
      }
      this.draw(lines.join('\n'));
      const key = await this.readKey();
      if (key === 'ctrl-c') return null;
      if (key === 'escape') return '__back__';
      if (key === 'up') idx = (idx - 1 + choices.length) % choices.length;
      else if (key === 'down') idx = (idx + 1) % choices.length;
      else if (key === 'enter') return choices[idx].value;
    }
  }

  async multiSelect({ headerFn, prompt, choices }) {
    const selected = new Set(choices.filter((c) => c.checked).map((c) => c.value));
    let idx = 0;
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
        const hint = c.hint ? `  ${S.dim}${c.hint}${S.reset}` : '';
        lines.push(` ${ptr} ${box} ${lbl}${hint}`);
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
}
