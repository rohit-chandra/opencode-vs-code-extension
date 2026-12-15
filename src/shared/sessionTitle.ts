/**
 * Names for sessions: cleaning what the user wrote into something that can stand in a list,
 * telling a placeholder name from a real one, the request a model is asked for a name with,
 * and tidying what it answers. Pure text handling; no `vscode`, no Node.
 */
import { PREVIEW_MARKER } from './htmlPreview';

/** About how long a name made from the user's own words may get. */
export const FALLBACK_TITLE_CHARS = 50;
/** The longest name a model's answer may become. */
export const MAX_TITLE_CHARS = 60;
export const MAX_TITLE_WORDS = 8;

/** Blocks that tools put around a message; never something the user typed. */
const INJECTED_BLOCKS = /<(system-reminder|browser_instruction|system-update|background-result|local-command-stdout|local-command-caveat|command-name|command-message|command-args|attachment|selection|ide_selection|ide_opened_file)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const LEADING_TAG = /^<([A-Za-z][\w.-]*)(?:\s[^<>]*)?>/;

/** Take blocks in tags off the start of a message: closed ones whole, an unclosed one up to the first blank line. */
function dropLeadingBlocks(text: string): string {
  let rest = text.trimStart();
  for (let i = 0; i < 20; i++) {
    const open = LEADING_TAG.exec(rest);
    if (!open) break;
    const close = new RegExp(`</${open[1].replace(/[.\\-]/g, '\\$&')}\\s*>`, 'i').exec(rest);
    if (close) {
      rest = rest.slice(close.index + close[0].length).trimStart();
      continue;
    }
    const blank = /\r?\n[ \t]*\r?\n/.exec(rest);
    if (!blank) break;
    rest = rest.slice(blank.index + blank[0].length).trimStart();
  }
  return rest;
}

function cleanLine(line: string): string {
  return (
    line
      // Headings, quotes, list markers and task boxes at the start of a line.
      .replace(/^\s*(?:#{1,6}\s+|>+\s?|[-*+]\s+(?:\[[ xX]\]\s+)?|\d{1,3}[.)]\s+)+/, '')
      // Images and links keep their text.
      .replace(/!?\[([^\]]*)\]\((?:[^()\s]|\([^()\s]*\))*(?:\s+"[^"]*")?\)/g, '$1')
      // A link's query string and fragment say nothing a name needs, and may hold tokens.
      .replace(/\b((?:https?|ftp):\/\/[^\s?#<>"')\]]+)[?#][^\s<>"')\]]*/gi, '$1')
      // Emphasis, strike-through and code marks.
      .replace(/(\*\*|__|~~)(?=\S)([^\n]*?\S)\1/g, '$2')
      .replace(/(^|[\s(])([*_])(?=\S)([^\n*_]*?\S)\2(?=$|[\s).,;:!?])/g, '$1$3')
      .replace(/`+/g, '')
      .replace(/<\/?[A-Za-z][\w.-]*(?:\s[^<>]*)?\/?>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

/** The lines of a message that are the user's own words, without markup. */
function cleanLines(raw: string): string[] {
  let text = String(raw ?? '');
  // What `/preview` appends for the model is not part of the request.
  const marker = text.indexOf(PREVIEW_MARKER);
  if (marker !== -1) text = text.slice(0, marker);
  text = text.replace(/\r\n?/g, '\n').replace(INJECTED_BLOCKS, '\n\n');
  text = dropLeadingBlocks(text);
  // Code is rarely what a conversation is about; it is used only when there is nothing else.
  const withoutCode = text.replace(/(^|\n)[ \t]*(```|~~~)[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)/g, '$1');
  const lines = (s: string) => s.split('\n').map(cleanLine).filter(Boolean);
  const kept = lines(withoutCode);
  if (kept.length > 0) return kept;
  return lines(text.replace(/(^|\n)[ \t]*(```|~~~)[^\n]*/g, '$1'));
}

/**
 * A message as plain words on one line: without the blocks tools inject ahead of it
 * (`<system-reminder>…`, `<browser_instruction>…`), Markdown marks, code blocks and the
 * query strings of links.
 */
export function cleanMessageText(raw: string): string {
  return cleanLines(raw).join(' ').replace(/\s+/g, ' ').trim();
}

const WORD = /[\p{L}\p{N}][\p{L}\p{N}'’_.+#/-]*/gu;
/** Scripts written without spaces between words: a "word" there is a whole phrase. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/gu;

function wordsOf(text: string): string[] {
  return text.match(WORD) ?? [];
}

const GREETING_WORDS = new Set([
  'hi', 'hii', 'hello', 'helo', 'hey', 'heya', 'hiya', 'yo', 'howdy', 'sup', 'hola', 'bonjour', 'hallo', 'ciao', 'namaste', 'salut', 'greetings',
  'there', 'everyone', 'all', 'again', 'good', 'morning', 'afternoon', 'evening', 'day', 'gm',
  'claude', 'codex', 'copilot', 'opencode', 'chatgpt', 'gpt', 'gemini', 'assistant', 'bot', 'buddy', 'friend', 'mate', 'man', 'dude',
  'how', 'are', 'you', 'doing', 'is', 'it', 'going', 'whats', "what's", 'what’s', 'up', 'wassup',
  'test', 'testing', 'ping', 'yolo', 'ok', 'okay', 'thanks', 'thank', 'thx', 'lol', 'hmm', 'please', 'a', 'the', 'this', 'just', '1', '2', '3', '123',
]);

/** True when a message only says hello (or is empty): nothing in it says what the chat will be about. */
export function isGreeting(raw: string): boolean {
  const words = wordsOf(cleanMessageText(raw).toLowerCase());
  return words.every((w) => GREETING_WORDS.has(w.replace(/[.+#/-]+$/, '')));
}

/** Whether a message says enough to name a conversation after it: more than a greeting, and at least three words. */
export function isSubstantive(raw: string): boolean {
  const text = cleanMessageText(raw);
  if (!text || isGreeting(text)) return false;
  if (wordsOf(text).length >= 3) return true;
  return (text.match(UNSPACED)?.length ?? 0) >= 6;
}

/** Case, spaces, a cut-off mark and closing punctuation do not make two names different. */
function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/(?:…|\.{3})+$/, '')
    .replace(/[.!?。！？]+$/, '');
}

const DEFAULT_TITLES = /^(?:new session(?:\s*[-–—:]\s*.*)?|new chat|new conversation|untitled(?: session)?|session|claude code session|codex session|child session(?:\s*[-–—:]\s*.*)?)$/i;

/**
 * Whether a session's name is only a placeholder: an engine's default ("New session",
 * opencode's "New session - 2026-…", "Claude Code session") or the first message itself,
 * whole or cut off. A name somebody (the engine's own naming, or the user) wrote is not.
 */
export function isWeakTitle(title: string | undefined, firstMessage?: string): boolean {
  const t = (title ?? '').replace(/\s+/g, ' ').trim();
  if (!t || DEFAULT_TITLES.test(t)) return true;
  if (!firstMessage) return false;
  const cut = /(?:…|\.{3})$/.test(t);
  const name = normalize(t);
  if (!name) return true;
  const preview = firstMessage.indexOf(PREVIEW_MARKER);
  const typed = preview === -1 ? firstMessage : firstMessage.slice(0, preview);
  for (const source of [firstMessage, typed, cleanMessageText(firstMessage)]) {
    const s = normalize(source);
    if (!s) continue;
    if (s === name || (cut && s.startsWith(name))) return true;
  }
  return false;
}

/** Cut at the last word that fits, with a mark that something follows. */
function cutAtWord(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = text.slice(0, max + 1);
  const space = head.lastIndexOf(' ');
  const kept = (space >= max * 0.5 ? head.slice(0, space) : text.slice(0, max)).replace(/[\s,;:.!?([{/\\-]+$/, '');
  return `${kept}…`;
}

/**
 * A name made from the user's own words, for when no model can be asked: the first line of
 * the first message that says something, cut at a word. Empty when the user wrote nothing usable.
 */
export function fallbackTitle(userMessages: string[]): string {
  const said = userMessages.map((m) => ({ lines: cleanLines(m), raw: m })).filter((m) => m.lines.length > 0);
  const pick = said.find((m) => isSubstantive(m.raw)) ?? said[0];
  if (!pick) return '';
  // A first line that is only "hi," or "Question:" is followed by the line that matters.
  const line = pick.lines.find((l) => isSubstantive(l)) ?? pick.lines[0];
  const text = cutAtWord(line.replace(/[\s,;:]+$/, ''), FALLBACK_TITLE_CHARS);
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** The instruction of a title request. Also sent as the system prompt where an engine has one. */
export const TITLE_INSTRUCTION =
  'You name conversations. Write a title for the conversation below so its user can find it later in a list: at most six words, plain text on one line, ' +
  'no quotes, no Markdown, no punctuation at the end, in the language the user writes in. Say what the conversation is about, for example: Hydrogen cars research and stats. ' +
  'Do not answer the conversation, do not use tools, and reply with the title only.';

const REQUEST_USER_CHARS = 1200;
const REQUEST_MESSAGE_CHARS = 500;
const REQUEST_ANSWER_CHARS = 400;

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max).trimEnd()}…` : text;
}

/**
 * What a model is asked to name a conversation: the instruction, what the user wrote so far
 * (cleaned) and how the latest answer starts. Short on purpose: it is one small request.
 */
export function titleRequest(userMessages: string[], answer: string): string {
  const said: string[] = [];
  let room = REQUEST_USER_CHARS;
  for (const m of userMessages) {
    const text = cleanMessageText(m);
    if (!text) continue;
    const part = clip(text, Math.min(REQUEST_MESSAGE_CHARS, room));
    said.push(`User: ${part}`);
    room -= part.length;
    if (room <= 40) break;
  }
  const reply = clip(cleanMessageText(answer), REQUEST_ANSWER_CHARS);
  return [TITLE_INSTRUCTION, '', '<conversation>', ...said, ...(reply ? [`Assistant: ${reply}`] : []), '</conversation>', '', 'Title:'].join('\n');
}

const REFUSAL = /^(?:i(?:'m| am)?\s+(?:sorry|afraid|unable|not able|cannot|can't|can’t|could not|couldn't|don't|do not|need|would)|sorry\b|apolog|as an ai\b|unable to\b|cannot\b|can't\b|here(?:'s| is| are)\b|sure\b|certainly\b|of course\b|okay\b|ok\b[,.!]|unfortunately\b|please provide\b|no (?:title|conversation)\b|(?:title )?(?:n\/a|none|null|undefined)$)/i;

/**
 * A model's answer as a session name: its first line, without quotes, Markdown, a "Title:"
 * label or closing punctuation. Undefined when the answer is not a name (empty, a refusal,
 * several sentences, far too long), so that the caller uses the user's own words instead.
 */
export function tidyTitle(answer: string | undefined): string | undefined {
  let text = String(answer ?? '').replace(/\r\n?/g, '\n');
  // Open models may think out loud first.
  text = text.replace(/<(think|thinking|reasoning)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '\n');
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^(```|~~~)/.test(l));
  let line = lines[0] ?? '';
  for (let i = 0; i < 4; i++) {
    const before = line;
    line = line
      .replace(/^\s*(?:#{1,6}\s+|>+\s?|[-*+]\s+|\d{1,3}[.)]\s+)/, '')
      .replace(/^(?:\*\*|__)?\s*(?:session\s+|chat\s+|conversation\s+|suggested\s+)?(?:title|name|titre|título|titel)\s*(?:\*\*|__)?\s*[:：-]\s*/i, '')
      .replace(/^[\s"'`“”‘’«»„*_~<[(]+/, '')
      .replace(/[\s"'`“”‘’«»*_~>\])]+$/, '')
      .replace(/[\s.,;:!?。！？、…]+$/, '')
      .trim();
    if (line === before) break;
  }
  line = line.replace(/\*\*|__|`/g, '').replace(/\s+/g, ' ').trim();
  // A label with nothing behind it ("Title:") leaves the name on the next line; that is not worth guessing at.
  if (!line || !/[\p{L}\p{N}]/u.test(line)) return undefined;
  if (REFUSAL.test(line)) return undefined;
  // More than one sentence is an answer, not a name.
  if (/[.!?。！？]["')\]]?\s+\S/.test(line)) return undefined;
  const words = line.split(' ');
  if (words.length > MAX_TITLE_WORDS * 2 || line.length > MAX_TITLE_CHARS * 2) return undefined;
  if (words.length > MAX_TITLE_WORDS) line = words.slice(0, MAX_TITLE_WORDS).join(' ');
  if (line.length > MAX_TITLE_CHARS) {
    const head = line.slice(0, MAX_TITLE_CHARS + 1);
    const space = head.lastIndexOf(' ');
    line = space >= MAX_TITLE_CHARS / 2 ? head.slice(0, space) : line.slice(0, MAX_TITLE_CHARS);
  }
  line = line.replace(/[\s.,;:!?([{/\\-]+$/, '');
  return line || undefined;
}

/** Whether two names read the same (case, spaces, a cut-off mark and closing punctuation aside). */
export function sameTitle(a: string | undefined, b: string | undefined): boolean {
  return normalize(a ?? '') === normalize(b ?? '');
}
