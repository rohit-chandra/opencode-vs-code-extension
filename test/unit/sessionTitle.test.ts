import { describe, expect, it } from 'vitest';
import { previewPrompt } from '../../src/shared/htmlPreview';
import { TITLE_INSTRUCTION, cleanMessageText, fallbackTitle, isGreeting, isSubstantive, isWeakTitle, sameTitle, tidyTitle, titleRequest } from '../../src/shared/sessionTitle';
import { truncate } from '../../src/core/slashCommands';

describe('cleanMessageText', () => {
  it('drops blocks injected ahead of the message', () => {
    expect(cleanMessageText('<browser_instruction># Claude in Chrome\nUse the browser tools.\n</browser_instruction>\n\nresearch hydrogen cars')).toBe('research hydrogen cars');
    expect(cleanMessageText('<system-reminder>\nToday is Monday.\n</system-reminder>\n<system-reminder>more</system-reminder>\nfix the login bug')).toBe('fix the login bug');
    expect(cleanMessageText('<some_context id="1">\nabc\n</some_context>\n\n<other>x</other>what is a monad?')).toBe('what is a monad?');
  });

  it('drops system reminders wherever they are', () => {
    expect(cleanMessageText('fix the login bug\n<system-reminder>The user opened a.ts</system-reminder>')).toBe('fix the login bug');
  });

  it('drops an unclosed leading block up to the first blank line', () => {
    expect(cleanMessageText('<browser_instruction># Claude in Chrome\nUse the browser tools.\n\nresearch hydrogen cars')).toBe('research hydrogen cars');
  });

  it('keeps a message that only starts with a tag and has nothing else', () => {
    expect(cleanMessageText('<div> is not centered, why?')).toBe('is not centered, why?');
  });

  it('removes Markdown marks and keeps the words', () => {
    expect(cleanMessageText('# Plan\n\n- **first** do `npm test`\n- then _ship_ it\n> quoted\n1. numbered')).toBe('Plan first do npm test then ship it quoted numbered');
    expect(cleanMessageText('see [the docs](https://example.com/a?b=1) and ![shot](x.png)')).toBe('see the docs and shot');
    expect(cleanMessageText('keep snake_case_names and 2 * 3 * 4 as they are')).toBe('keep snake_case_names and 2 * 3 * 4 as they are');
  });

  it('leaves code blocks out when there are words around them', () => {
    expect(cleanMessageText('why does this fail?\n```ts\nconst a: number = "x";\n```\nthanks')).toBe('why does this fail? thanks');
    expect(cleanMessageText('look:\n~~~\nplain\n~~~')).toBe('look:');
  });

  it('uses the code when the message is nothing but code', () => {
    expect(cleanMessageText('```sh\nnpm run build\n```')).toBe('npm run build');
    expect(cleanMessageText('```\nunclosed block')).toBe('unclosed block');
  });

  it('cuts the query string and fragment off links', () => {
    expect(cleanMessageText('summarise https://example.com/path/page?token=SECRET&x=1#frag please')).toBe('summarise https://example.com/path/page please');
    expect(cleanMessageText('open http://localhost:3000/#/settings')).toBe('open http://localhost:3000/');
  });

  it('collapses whitespace', () => {
    expect(cleanMessageText('  one\n\n\ttwo   three \r\n four ')).toBe('one two three four');
    expect(cleanMessageText('')).toBe('');
  });

  it('leaves out what /preview adds for the model', () => {
    expect(cleanMessageText(previewPrompt('a chart of test durations'))).toBe('a chart of test durations');
  });
});

describe('isGreeting and isSubstantive', () => {
  it('recognises greetings', () => {
    for (const t of ['hi', 'Hello there!', 'hey claude', 'yo', 'good morning', 'Hi, how are you?', 'yolo', 'test', '   ', '👋']) expect(isGreeting(t), t).toBe(true);
    for (const t of ['hi, fix the build', 'hello world in rust', 'research hydrogen cars']) expect(isGreeting(t), t).toBe(false);
  });

  it('wants more than a greeting and at least three words', () => {
    for (const t of ['yolo', 'hi', 'hello there', 'fix it', 'hey, how are you doing?', '<system-reminder>a b c d e</system-reminder>hi']) expect(isSubstantive(t), t).toBe(false);
    for (const t of ['fix the build', 'research hydrogen cars and their stats', 'hi, can you fix the build?']) expect(isSubstantive(t), t).toBe(true);
  });

  it('counts characters where words are written without spaces', () => {
    expect(isSubstantive('氢能源汽车的研究和统计')).toBe(true);
    expect(isSubstantive('你好')).toBe(false);
  });
});

describe('isWeakTitle', () => {
  it('knows the engines\' default names', () => {
    for (const t of ['New session', 'new session', 'New session - 2026-12-14T10:11:12.000Z', 'Claude Code session', 'Codex session', '', '  ', undefined, 'Untitled']) expect(isWeakTitle(t), String(t)).toBe(true);
  });

  it('knows a name that is the first message', () => {
    expect(isWeakTitle('YOLO', 'yolo')).toBe(true);
    expect(isWeakTitle('Yolo.', ' yolo ')).toBe(true);
    expect(isWeakTitle('hello   opencode', 'hello opencode')).toBe(true);
  });

  it('knows a name that is the cut-off start of the first message', () => {
    const first = '<browser_instruction># Claude in Chrome\nYou can drive the browser.</browser_instruction>\n\nfind me the cheapest flights to Lisbon in March please and thank you';
    expect(isWeakTitle(truncate(first, 60), first)).toBe(true);
    expect(isWeakTitle('<browser_instruction># Claude in Chro…', first)).toBe(true);
    expect(isWeakTitle(truncate(cleanMessageText(first), 60), first)).toBe(true);
    expect(isWeakTitle('find me the cheapest flights...', first)).toBe(true);
  });

  it('knows the name of a /preview request', () => {
    const first = previewPrompt('a chart of the test durations in this repository, per suite and per file');
    expect(isWeakTitle(truncate(first, 60), first)).toBe(true);
    expect(isWeakTitle('a chart of the test durations in this repository, per suite and per file', first)).toBe(true);
  });

  it('keeps a name somebody wrote', () => {
    expect(isWeakTitle('Hydrogen cars research and stats', 'research hydrogen cars and give me stats')).toBe(false);
    expect(isWeakTitle('Greeting', 'yolo')).toBe(false);
    // A real name may happen to be how the message starts: only a cut-off mark makes it a truncation.
    expect(isWeakTitle('Research hydrogen cars', 'research hydrogen cars and give me stats')).toBe(false);
    expect(isWeakTitle('My notes')).toBe(false);
    expect(isWeakTitle('New session plan for Monday')).toBe(false);
  });
});

describe('fallbackTitle', () => {
  it('is the cleaned first line of the first message that says something', () => {
    expect(fallbackTitle(['yolo', 'research hydrogen cars\nand give me stats'])).toBe('Research hydrogen cars');
    expect(fallbackTitle(['<browser_instruction># Claude in Chrome\nx</browser_instruction>\n\n**fix** the `login` bug'])).toBe('Fix the login bug');
    expect(fallbackTitle(['hi,\ncan you fix the build?'])).toBe('Can you fix the build?');
  });

  it('cuts at a word, at about 50 characters', () => {
    const t = fallbackTitle(['please find me the cheapest flights to Lisbon in March and compare them with trains']);
    expect(t).toBe('Please find me the cheapest flights to Lisbon in…');
    expect(t.length).toBeLessThanOrEqual(51);
    expect(fallbackTitle([`${'a'.repeat(80)} b`])).toBe(`${'A'}${'a'.repeat(49)}…`);
  });

  it('falls back to whatever was said when nothing says much', () => {
    expect(fallbackTitle(['yolo', 'hi'])).toBe('Yolo');
    expect(fallbackTitle(['', '   '])).toBe('');
    expect(fallbackTitle([])).toBe('');
  });
});

describe('titleRequest', () => {
  it('holds the instruction, the cleaned messages and the start of the answer', () => {
    const text = titleRequest(['<system-reminder>ignore me</system-reminder>yolo', 'research **hydrogen cars**'], 'Hydrogen cars use fuel cells.\n\n## Stats\n- 1\n- 2');
    expect(text.startsWith(TITLE_INSTRUCTION)).toBe(true);
    expect(text).toContain('User: yolo\nUser: research hydrogen cars\nAssistant: Hydrogen cars use fuel cells. Stats 1 2');
    expect(text).not.toContain('ignore me');
    expect(TITLE_INSTRUCTION).toMatch(/at most six words/);
    expect(TITLE_INSTRUCTION).toMatch(/no quotes/);
    expect(TITLE_INSTRUCTION).toMatch(/language the user writes in/);
    expect(TITLE_INSTRUCTION).toContain('Hydrogen cars research and stats');
  });

  it('stays small however long the conversation is', () => {
    const text = titleRequest(Array.from({ length: 30 }, (_, i) => `message ${i} ${'word '.repeat(400)}`), 'answer '.repeat(2000));
    expect(text.length).toBeLessThan(TITLE_INSTRUCTION.length + 2200);
    expect(text).toContain('User: message 0');
  });

  it('works without an answer', () => {
    expect(titleRequest(['fix the build'], '')).not.toContain('Assistant:');
  });
});

describe('tidyTitle', () => {
  it('takes the first line and strips what is not the name', () => {
    expect(tidyTitle('Hydrogen cars research and stats')).toBe('Hydrogen cars research and stats');
    expect(tidyTitle('"Hydrogen cars research and stats."\n\nLet me know if you want another.')).toBe('Hydrogen cars research and stats');
    expect(tidyTitle('Title: **Hydrogen cars research**')).toBe('Hydrogen cars research');
    expect(tidyTitle('**Title:** Hydrogen cars research')).toBe('Hydrogen cars research');
    expect(tidyTitle('# `Hydrogen cars`!')).toBe('Hydrogen cars');
    expect(tidyTitle('\n\n  “Wasserstoffautos: Forschung”  \n')).toBe('Wasserstoffautos: Forschung');
    expect(tidyTitle('```\nHydrogen cars\n```')).toBe('Hydrogen cars');
    expect(tidyTitle('<think>the user wants cars</think>\nHydrogen cars')).toBe('Hydrogen cars');
    expect(tidyTitle('Node.js v22 upgrade')).toBe('Node.js v22 upgrade');
  });

  it('keeps a name within eight words and 60 characters', () => {
    expect(tidyTitle('one two three four five six seven eight nine ten')).toBe('one two three four five six seven eight');
    const long = tidyTitle('Internationalization infrastructure modernization for multilingual documentation platforms')!;
    expect(long.length).toBeLessThanOrEqual(60);
    expect(long).toBe('Internationalization infrastructure modernization for');
  });

  it('rejects what is not a name', () => {
    expect(tidyTitle('')).toBeUndefined();
    expect(tidyTitle(undefined)).toBeUndefined();
    expect(tidyTitle('   \n  ')).toBeUndefined();
    expect(tidyTitle('"..."')).toBeUndefined();
    expect(tidyTitle('Title:')).toBeUndefined();
    expect(tidyTitle('I\'m sorry, but I can\'t help with that')).toBeUndefined();
    expect(tidyTitle('I cannot generate a title')).toBeUndefined();
    expect(tidyTitle('Sure! Here is a title')).toBeUndefined();
    expect(tidyTitle('Here\'s a title: Hydrogen cars')).toBeUndefined();
    expect(tidyTitle('Hydrogen cars are great. They use fuel cells.')).toBeUndefined();
    expect(tidyTitle(`MOCK[mock-small]: ${TITLE_INSTRUCTION}`)).toBeUndefined();
    expect(tidyTitle('word '.repeat(30))).toBeUndefined();
  });
});

describe('sameTitle', () => {
  it('ignores case, spaces and a cut-off mark', () => {
    expect(sameTitle('Yolo', ' yolo ')).toBe(true);
    expect(sameTitle('Fix the build…', 'fix the  build')).toBe(true);
    expect(sameTitle('Fix the build', 'Fix the tests')).toBe(false);
  });
});
