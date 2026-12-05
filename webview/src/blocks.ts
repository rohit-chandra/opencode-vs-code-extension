/**
 * Which top-level blocks of a growing Markdown text are final.
 *
 * While a reply streams, text is only ever added at its end, and that can only change the
 * block it is added to. Everything before that block has been lexed for good, so the next
 * frame needs to lex the unsettled tail alone and a long reply costs no more per frame than
 * a short one. Pure, so it can be tested against lexing the whole text.
 */
export interface LexedBlock {
  type: string;
  raw: string;
}

/**
 * Given the tokens of a text of `length` characters, the offset where its unsettled tail
 * starts: more text can change the tokens from there on, and none before. 0 when nothing can
 * be told (the tokens do not add up to the text, as after a line-ending conversion).
 */
export function settledLength(tokens: readonly LexedBlock[], length: number): number {
  let total = 0;
  for (const t of tokens) total += t.raw.length;
  if (total !== length) return 0;
  let last = tokens.length - 1;
  while (last >= 0 && tokens[last].type === 'space') last--;
  // A paragraph takes in what follows it without a blank line, so it is not final until
  // something that cannot join it has been lexed after it. Step back over such neighbours.
  while (last > 0 && JOINS.has(tokens[last - 1].type)) last--;
  let offset = 0;
  for (let i = 0; i < last; i++) offset += tokens[i].raw.length;
  return offset;
}
const JOINS = new Set(['paragraph', 'text', 'list', 'blockquote', 'table', 'html', 'def']);
