import { Marked } from 'marked';
import { describe, expect, it } from 'vitest';
import { closeInline, holdBack, inOpenFence } from '../../src/shared/streamMarkdown';
import { settledLength } from '../../webview/src/blocks';

/** What may be shown of a text that is still being written. */
const shown = (text: string): string => text.slice(0, holdBack(text));

describe('holdBack: lines that cannot be told yet wait', () => {
  it('shows ordinary text to its last character', () => {
    expect(shown('The middleware re-validates the tok')).toBe('The middleware re-validates the tok');
    expect(shown('One.\n\nTwo is being writ')).toBe('One.\n\nTwo is being writ');
    expect(shown('')).toBe('');
  });

  it('keeps a table back until its second row says it is one', () => {
    expect(shown('Results:\n\n| Route | Bef')).toBe('Results:\n\n');
    expect(shown('Results:\n\n| Route | Before |\n')).toBe('Results:\n\n');
    expect(shown('Results:\n\n| Route | Before |\n|---|--')).toBe('Results:\n\n');
    // Header and delimiter are there: the table is drawn, then grows a whole row at a time.
    const table = 'Results:\n\n| Route | Before |\n|---|---|\n';
    expect(shown(table)).toBe(table);
    expect(shown(`${table}| /api/users | 41`)).toBe(table);
    expect(shown(`${table}| /api/users | 41 ms |\n`)).toBe(`${table}| /api/users | 41 ms |\n`);
    expect(shown('| a | b |')).toBe('');
  });

  it('lets go of a line of pipes that turns out not to be a table', () => {
    expect(shown('| not a table |\nJust text')).toBe('| not a table |\nJust text');
    expect(shown('| one |\n| two |\n')).toBe('| one |\n| two |\n');
    expect(shown('| one |\n\n')).toBe('| one |\n\n');
  });

  it('keeps a fence back until its line is complete, and a closing fence until it is whole', () => {
    expect(shown('Code:\n\n``')).toBe('Code:\n\n');
    expect(shown('Code:\n\n```t')).toBe('Code:\n\n');
    expect(shown('Code:\n\n```ts\n')).toBe('Code:\n\n```ts\n');
    expect(shown('Code:\n\n```ts\nconst a = 1;\nconst b')).toBe('Code:\n\n```ts\nconst a = 1;\nconst b');
    expect(shown('```ts\nconst a = 1;\n``')).toBe('```ts\nconst a = 1;\n');
    expect(shown('```ts\nconst a = 1;\n```')).toBe('```ts\nconst a = 1;\n```');
    // Inside a code block a pipe or a dash is just a character.
    expect(shown('```\n| a')).toBe('```\n| a');
    expect(shown('```\n-')).toBe('```\n-');
  });

  it('keeps a bare block marker back until there is something to mark', () => {
    for (const marker of ['#', '##', '-', '- ', '*', '1.', '12. ', '>', '--', '===', '**', '* * ']) expect(shown(`Text.\n\n${marker}`), marker).toBe('Text.\n\n');
    expect(shown('Text.\n\n## S')).toBe('Text.\n\n## S');
    expect(shown('Text.\n\n- a')).toBe('Text.\n\n- a');
    expect(shown('Text.\n\n**B')).toBe('Text.\n\n**B');
    expect(shown('Text.\n\n---\n')).toBe('Text.\n\n---\n');
  });

  it('knows whether a text ends inside a fenced block', () => {
    expect(inOpenFence('a\n```ts\ncode')).toBe(true);
    expect(inOpenFence('a\n```ts\ncode\n```\n')).toBe(false);
    expect(inOpenFence('a\n~~~\ncode')).toBe(true);
    expect(inOpenFence('inline ``` is not a fence')).toBe(false);
  });
});

describe('closeInline: what the text stops in the middle of is finished', () => {
  it('leaves complete text alone', () => {
    for (const text of ['Plain words.', 'A **bold** and *soft* word with `code`.', 'See [the docs](https://example.com).', '2 * 3 = 6 and a_b_c', '- [ ] a task', '* a bullet', '']) expect(closeInline(text), text).toBe(text);
  });

  it('closes emphasis so it is drawn as emphasis from its first letter', () => {
    expect(closeInline('The **quick bro')).toBe('The **quick bro**');
    expect(closeInline('The *quick bro')).toBe('The *quick bro*');
    expect(closeInline('The ~~quick bro')).toBe('The ~~quick bro~~');
    expect(closeInline('The ***quick')).toBe('The ***quick***');
    expect(closeInline('A **bold *and soft')).toBe('A **bold *and soft***');
    // A closing marker does not count after a space.
    expect(closeInline('The **quick ')).toBe('The **quick** ');
    expect(closeInline('First line.\nThe **quick')).toBe('First line.\nThe **quick**');
  });

  it('leaves out a marker that has only just begun', () => {
    expect(closeInline('The *')).toBe('The ');
    expect(closeInline('The **')).toBe('The ');
    expect(closeInline('The `')).toBe('The ');
    // Half of the closing pair.
    expect(closeInline('The **quick*')).toBe('The **quick**');
  });

  it('closes a code span, and reads nothing inside it as markup', () => {
    expect(closeInline('Call `req.au')).toBe('Call `req.au`');
    expect(closeInline('Call `a * b')).toBe('Call `a * b`');
    expect(closeInline('Call ``a ` b')).toBe('Call ``a ` b``');
    expect(closeInline('A **bold `code')).toBe('A **bold `code`**');
    expect(closeInline('Done `a*b` and **more')).toBe('Done `a*b` and **more**');
  });

  it('shows the label of a link whose address is still being written', () => {
    expect(closeInline('See [the docs](https://exa')).toBe('See [the docs]()');
    expect(closeInline('See [the docs](')).toBe('See [the docs]()');
    expect(closeInline('See **[the docs](https://exa')).toBe('See **[the docs]()**');
    expect(closeInline('See [the docs](https://example.com) and [more](htt')).toBe('See [the docs](https://example.com) and [more]()');
  });

  it('does not touch code blocks', () => {
    expect(closeInline('```ts\nconst a = b ** c')).toBe('```ts\nconst a = b ** c');
    expect(closeInline('    indented * code')).toBe('    indented * code');
    expect(closeInline('```ts')).toBe('```ts');
  });

  it('renders every cut of a formatted sentence without stray markers', () => {
    const marked = new Marked({ gfm: true });
    const source = 'The **quick** brown *fox* jumps over `the lazy` dog, see [the docs](https://example.com/a_b) for ~~more~~ detail.';
    for (let n = 1; n <= source.length; n++) {
      const cut = source.slice(0, n);
      // With the rest of the sentence already received (a provider that sends whole paragraphs)…
      const html = marked.parse(closeInline(cut.slice(0, holdBack(cut)), source.slice(n))) as string;
      expect(html.replace(/<[^>]+>/g, ''), cut).not.toMatch(/[*`~[\]]|\(http/);
      // …and without (one that sends a few characters at a time): a bracket is then shown as
      // written until `](` says it starts a link, because most brackets do not.
      const alone = marked.parse(closeInline(cut.slice(0, holdBack(cut)))) as string;
      expect(alone.replace(/<[^>]+>/g, ''), cut).not.toMatch(/[*`~]|\(http/);
    }
  });

  it('uses what has been received but is not shown yet to tell a link from a bracket', () => {
    expect(closeInline('See [the do', 'cs](https://example.com) for more')).toBe('See [the do]()');
    expect(closeInline('See [the docs]', '(https://example.com) for more')).toBe('See [the docs]()');
    expect(closeInline('See [', 'the docs](https://example.com)')).toBe('See ');
    expect(closeInline('See [**the do', 'cs**](https://example.com)')).toBe('See [**the do**]()');
    expect(closeInline('See **[the do', 'cs](https://example.com)**')).toBe('See **[the do]()**');
    // Not links: an index, a task, a citation.
    expect(closeInline('Take items[i', '] and add one')).toBe('Take items[i');
    expect(closeInline('- [', ' ] a task')).toBe('- [');
    expect(closeInline('As shown [1', '], this holds')).toBe('As shown [1');
    expect(closeInline('See [the do')).toBe('See [the do');
  });
});

describe('settledLength: which blocks of a growing text are final', () => {
  const marked = new Marked({ gfm: true, breaks: false });
  const blocks = (text: string): string[] => marked.lexer(text).filter((t) => t.type !== 'space').map((t) => `${t.type}:${t.raw.trim()}`);
  const document = [
    'para one\nstill para\n    indented\n\n    code block\n    more\n\ntext',
    '- a\n- b\n\n  cont\n\n- c\n\n1. x\n2. y',
    '> quote\nlazy\n\n> q2\n\nHeading\n===\n\nsub\n---',
    '| a | b |\n|---|---|\n| 1 | 2 |\nafter table\n\n<div>\nhtml\n</div>',
    '```js\ncode\n\nmore\n```\ntext right after\n***\n- [ ] task\n- [x] done',
    '~~~\ntilde\n~~~\n\n## Heading\nA paragraph with **bold** text\nover two lines.\n\nend',
  ].join('\n\n');

  it('lexing only the unsettled tail gives the same blocks as lexing everything, at every length', () => {
    let settled = '';
    let advanced = 0;
    for (let n = 1; n <= document.length; n++) {
      const text = document.slice(0, n);
      const tail = text.slice(settled.length);
      const tokens = marked.lexer(tail);
      expect([...blocks(settled), ...blocks(tail)], JSON.stringify(text.slice(-40))).toEqual(blocks(text));
      const offset = settledLength(tokens, tail.length);
      if (offset > 0) advanced++;
      settled += tail.slice(0, offset);
    }
    // Most of the document was settled long before its end: the tail stays short.
    expect(advanced).toBeGreaterThan(10);
    expect(document.length - settled.length).toBeLessThan(120);
  });

  it('settles nothing when the tokens do not add up to the text', () => {
    expect(settledLength([{ type: 'paragraph', raw: 'abc' }, { type: 'space', raw: '\n\n' }, { type: 'paragraph', raw: 'def' }], 9)).toBe(0);
    expect(settledLength([{ type: 'paragraph', raw: 'abc' }, { type: 'space', raw: '\n\n' }, { type: 'paragraph', raw: 'def' }], 8)).toBe(5);
    expect(settledLength([], 0)).toBe(0);
  });
});
