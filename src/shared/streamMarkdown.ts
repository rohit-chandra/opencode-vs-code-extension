/**
 * Markdown that is still being written.
 *
 * A reply cut off at an arbitrary character is often not the Markdown it is going to be:
 * `**bol` shows two asterisks until the closing pair arrives, a table's first row is a
 * paragraph full of pipes until its second row exists, "```ts" is a line of text until the
 * line ends. Drawn as they are, these flip from one form to another a moment later and the
 * text around them jumps. Two pure helpers avoid that:
 *
 *  - `holdBack` says how much of the text can be shown yet: a line whose kind cannot be told
 *    (a table row, a fence, a bare list marker) waits until it can.
 *  - `closeInline` finishes the emphasis, code span or link the text stops in the middle of,
 *    so it is drawn in its final form from its first character.
 *
 * Both only look at the last line or two, so their cost does not grow with the reply. They
 * are for text that will continue: a finished reply is rendered exactly as it was written.
 */

/** Whether the text ends inside a fenced code block (the same test `renderBlocks` uses to close it). */
export function inOpenFence(text: string): boolean {
  let open = false;
  FENCE.lastIndex = 0;
  while (FENCE.test(text)) open = !open;
  return open;
}
const FENCE = /^(```|~~~)/gm;

/** A line that is, or may become, a row of a table. */
const ROW = /^ {0,3}\|/;
/** The start of a table's delimiter row (`|---|:--:|`), possibly unfinished. */
const DELIMITER_START = /^ {0,3}\|?[\s:|-]*$/;
/** A block marker with nothing after it yet: `#`, `-`, `1.`, `>`. */
const BARE_MARKER = /^ {0,3}(?:#{1,6}|[-*+]|\d{1,9}[.)]?|>)[ \t]*$/;
/** A rule or the underline of a heading in the making: `--`, `===`, `* *`. */
const RULE_START = /^ {0,3}(?:[-=*_][ \t]*){2,}$/;
/** A fence being opened, with or without its language. */
const FENCE_START = /^ {0,3}(?:`{1,2}|~{1,2}|`{3,}[^`\n]*|~{3,}[^\n]*)$/;

/**
 * How many characters of `text` can be shown while more is expected. Everything before the
 * returned position is drawn; the rest waits for the characters that settle what it is.
 */
export function holdBack(text: string): number {
  const lineStart = text.lastIndexOf('\n') + 1;
  const line = text.slice(lineStart);
  if (inOpenFence(text.slice(0, lineStart))) {
    // Inside a code block every character counts, except one that may be closing the fence.
    return /^ {0,3}(?:`{1,2}|~{1,2})$/.test(line) ? lineStart : text.length;
  }
  if (ROW.test(line)) return tableStart(text, lineStart);
  if (line !== '' && (BARE_MARKER.test(line) || RULE_START.test(line) || FENCE_START.test(line))) return lineStart;
  // A table's first row, complete, but its second row has not started or is still a run of dashes.
  if (lineStart > 0 && DELIMITER_START.test(line)) {
    const prevStart = text.lastIndexOf('\n', lineStart - 2) + 1;
    if (ROW.test(text.slice(prevStart, lineStart)) && isFirstRow(text, prevStart)) return prevStart;
  }
  return text.length;
}

/** The unfinished line is a table row: it waits for its end, and a first row waits for the second. */
function tableStart(text: string, lineStart: number): number {
  if (lineStart === 0) return 0;
  const prevStart = text.lastIndexOf('\n', lineStart - 2) + 1;
  const prev = text.slice(prevStart, lineStart);
  // The second row is being written: the first one is still held, so keep both back.
  if (ROW.test(prev) && isFirstRow(text, prevStart)) return prevStart;
  return lineStart;
}

/** Whether the row starting at `start` is the first of its table (the line before it is not a row). */
function isFirstRow(text: string, start: number): boolean {
  if (start === 0) return true;
  const before = text.lastIndexOf('\n', start - 2) + 1;
  return !ROW.test(text.slice(before, start));
}

/**
 * Finish what the last line of `text` leaves open: `**bold` gets its closing `**`, a code
 * span its backtick, `[label](https://exa` becomes a link that shows its label. A marker
 * that has only just started (a trailing `*` or backtick) is left out until what it marks arrives.
 *
 * `ahead` is text that has been received but is not shown yet, if any. It settles what the
 * shown text alone cannot: whether an opening bracket starts a link.
 */
export function closeInline(text: string, ahead = ''): string {
  const lineStart = text.lastIndexOf('\n') + 1;
  if (lineStart === text.length) return text;
  if (inOpenFence(text)) return text;
  const line = text.slice(lineStart);
  // An indented code block, or the line of a fence: nothing inline there.
  if (/^(?: {4}|\t| {0,3}(?:```|~~~))/.test(line)) return text;
  /** Markers that are open, outermost first. */
  const open: string[] = [];
  /** Where the line is cut: a marker that has only begun is left out. */
  let end = line.length;
  /** The last `[` without its `]`, and how many markers were open before it. */
  let bracket = -1;
  let openAtBracket = 0;
  /** A link is being written: its label is complete (`[label](…`), or not yet. */
  let link: 'address' | 'label' | undefined;
  let i = 0;
  scan: while (i < line.length) {
    const c = line[i];
    switch (c) {
      case '\\':
        i += 2;
        continue;
      case '`': {
        let n = 1;
        while (line[i + n] === '`') n++;
        const ticks = '`'.repeat(n);
        const close = line.indexOf(ticks, i + n);
        if (close === -1) {
          // An unfinished code span: nothing after it is markup. Close it, or drop a bare opener.
          if (i + n >= line.length) end = i;
          else open.push(ticks);
          break scan;
        }
        i = close + n;
        while (line[i] === '`') i++;
        continue;
      }
      case '*':
      case '~': {
        let n = 1;
        while (line[i + n] === c) n++;
        const atEnd = i + n >= line.length;
        // A single `~` is a character (unless it may be the first of two), and `* ` at the start of a line is a list bullet.
        const plain = c === '~' ? n < 2 && !atEnd : n === 1 && line.slice(0, i).trim() === '' && (atEnd || line[i + 1] === ' ');
        if (!plain) {
          let left = n;
          // Close what is open, innermost first.
          while (left > 0 && open.length && open[open.length - 1][0] === c && open[open.length - 1].length <= left) left -= open.pop()!.length;
          if (left > 0 && atEnd) {
            // Half a marker: the first `*` of a closing `**`, or an opener with nothing to mark yet.
            end = i + (n - left);
          } else if (left > 0 && !/\s/.test(line[i + n])) {
            for (const marker of c === '~' ? ['~~'] : left >= 3 ? ['**', '*'] : left === 2 ? ['**'] : ['*']) open.push(marker);
          }
        }
        i += n;
        continue;
      }
      case '[':
        bracket = i;
        openAtBracket = open.length;
        break;
      case ']':
        if (line[i + 1] === '(') {
          const close = line.indexOf(')', i + 2);
          if (close === -1) {
            // The address is still being written: show the label as a link that leads nowhere yet.
            link = 'address';
            end = i;
            break scan;
          }
          i = close;
        } else if (bracket !== -1 && i === line.length - 1 && ahead[0] === '(') {
          link = 'address';
          end = i;
          break scan;
        }
        bracket = -1;
        break;
    }
    i++;
  }
  // A bracket that is still open starts a link if what comes next closes it with `](`.
  if (!link && bracket !== -1 && bracket < end && /^[^[\]\n]*\]\(/.test(line.slice(bracket + 1) + ahead.slice(0, 400))) {
    if (line.slice(bracket + 1, end).trim() === '') {
      // No label yet: nothing to show of the link.
      end = bracket;
      open.length = openAtBracket;
    } else {
      link = 'label';
    }
  }
  if (!link && open.length === 0 && end === line.length) return text;
  // A closing marker does not count after a space, so it goes before any trailing ones.
  const body = line.slice(0, end);
  const trimmed = body.replace(/\s+$/, '');
  const space = body.slice(trimmed.length);
  if (!link) return text.slice(0, lineStart) + trimmed + open.reverse().join('') + space;
  // Emphasis that began inside the label ends inside it; what began before it ends after the link.
  const inner = open.slice(openAtBracket).reverse().join('');
  const outer = open.slice(0, openAtBracket).reverse().join('');
  return `${text.slice(0, lineStart)}${trimmed}${inner}]()${outer}${space}`;
}
