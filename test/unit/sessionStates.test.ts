import { describe, expect, it } from 'vitest';
import type { AttentionItem } from '../../src/shared/attention';
import { CONTINUE_TEXT, applyMark, endsWithQuestion, fileTarget, finalAnswer, inTab, linkPaste, markKey, markSent, needsUser, notHeld, pruneMarks, rowFlag, setAsked, setStopped, stoppedLine, tabCounts, tabRows, withMarks } from '../../src/shared/sessionStates';
import type { SessionMark } from '../../src/shared/sessionStates';
import type { ChatMessage } from '../../src/shared/types';

describe('endsWithQuestion', () => {
  const yes = [
    'The bucket policy only allows the prod role. I can add the staging role, or switch staging to its own bucket.\n\n**Which do you prefer?**',
    'Done. Want me to open a pull request?',
    'I fixed the test. Should I also update the snapshot',
    'Both work. Let me know if you want the faster one.',
    'Do you want me to run the migration now.',
    'There are two ways to do it:\n\nWhich would you like?\n\n1. Keep the cache\n2. Drop it',
    'All set (want me to push it?)',
    'Shall I go on with step 3?',
    'Here is the change:\n\n```ts\nconst x = 1;\n```\n\nIs that what you had in mind?',
  ];
  const no = [
    'Why does this fail? Because the token expired. I refreshed it and the tests pass.',
    'The answer is:\n\n```js\nconst ok = a ? b : c; // really?\n```',
    'Use `isReady?` to check it.',
    'I added the test.',
    '',
    'What changed?\n\nThe parser now keeps the line numbers.',
    'Done. I renamed the file.\n\n- a.ts\n- b.ts',
    '```\nWhich do you prefer?\n```',
  ];
  for (const t of yes) it(`asks: ${JSON.stringify(t.slice(-40))}`, () => expect(endsWithQuestion(t)).toBe(true));
  for (const t of no) it(`does not ask: ${JSON.stringify(t.slice(-40))}`, () => expect(endsWithQuestion(t)).toBe(false));
});

describe('finalAnswer', () => {
  const msg = (id: string, role: 'user' | 'assistant', parts: ChatMessage['parts'], extra: Partial<ChatMessage> = {}): ChatMessage => ({ id, sessionId: 's', role, createdAt: 1, parts, ...extra });
  it('takes the text after the last step of the last reply', () => {
    const m = [
      msg('u1', 'user', [{ id: 'p0', type: 'text', text: 'hi' }]),
      msg('a1', 'assistant', [
        { id: 'p1', type: 'text', text: 'Let me check?' },
        { id: 'p2', type: 'tool', tool: 'bash', status: 'completed', input: {} } as never,
        { id: 'p3', type: 'text', text: 'Which do you prefer?' },
      ]),
    ];
    expect(finalAnswer(m)).toEqual({ text: 'Which do you prefer?', messageId: 'a1' });
  });
  it('none for a failed reply or a user message last', () => {
    expect(finalAnswer([msg('a', 'assistant', [{ id: 'p', type: 'text', text: 'ok?' }], { error: 'boom' })])).toBeUndefined();
    expect(finalAnswer([msg('u', 'user', [{ id: 'p', type: 'text', text: 'ok?' }])])).toBeUndefined();
  });
});

describe('session marks', () => {
  const k = markKey('opencode', 's1');
  it('star, hold, done and back', () => {
    let m: Record<string, SessionMark> = {};
    m = applyMark(m, k, 'star');
    expect(m[k]).toEqual({ star: true });
    expect(applyMark(m, k, 'star')).toBe(m);
    m = applyMark(m, k, 'hold');
    m = applyMark(m, k, 'done');
    expect(m[k]).toEqual({ star: true, done: true });
    m = applyMark(m, k, 'unstar');
    m = applyMark(m, k, 'undone');
    expect(m).toEqual({});
  });
  it('done clears the question and the cut-off turn; a sent message clears done', () => {
    let m = setAsked({}, k, { at: 1, messageId: 'a1' });
    m = setStopped(m, k, { at: 2, startedAt: 1 });
    m = applyMark(m, k, 'done');
    expect(m[k]).toEqual({ done: true });
    m = markSent(m, k);
    expect(m).toEqual({});
    m = setAsked(applyMark({}, k, 'done'), k, { at: 3 });
    expect(m[k]).toEqual({ asked: { at: 3 } });
  });
  it('keeps at most 500 sessions, starred first', () => {
    const many: Record<string, SessionMark> = {};
    for (let i = 0; i < 520; i++) many[`opencode|s${i}`] = { asked: { at: i } };
    many['opencode|star'] = { star: true };
    const kept = pruneMarks(many);
    expect(Object.keys(kept)).toHaveLength(500);
    expect(kept['opencode|star']).toBeDefined();
    expect(kept['opencode|s0']).toBeUndefined();
  });
});

describe('History tabs', () => {
  const item = (sessionId: string, kind: AttentionItem['kind'], event: AttentionItem['event'] = undefined): AttentionItem => ({ engine: 'opencode', sessionId, title: sessionId, kind, event, text: '', since: 1 });
  const rows = ['a', 'b', 'c', 'd', 'e', 'f'].map((id, i) => ({ engine: 'opencode' as const, id, updatedAt: 100 - i }));
  const marks: Record<string, SessionMark> = {
    'opencode|b': { asked: { at: 1 } },
    'opencode|c': { hold: true, asked: { at: 1 } },
    'opencode|d': { done: true },
    'opencode|f': { star: true },
  };
  const items = new Map([
    ['opencode|a', item('a', 'needs', 'approval')],
    ['opencode|e', item('e', 'working')],
  ]);
  it('counts and filters', () => {
    expect(tabCounts(rows, marks, items)).toEqual({ all: 6, needs: 2, working: 1, hold: 1, done: 1 });
    expect(tabRows(rows, 'needs', marks, items).map((r) => r.id)).toEqual(['a', 'b']);
    expect(inTab('needs', { hold: true }, item('x', 'needs', 'approval'))).toBe(false);
  });
  it('stars on top of every tab, then needs and working on All', () => {
    expect(tabRows(rows, 'all', marks, items).map((r) => r.id)).toEqual(['f', 'a', 'b', 'e', 'c', 'd']);
  });
  it('a session that waits for background work is listed under Working, after the busy ones, and never under Needs you', () => {
    const waiting = new Map([...items, ['opencode|c', item('c', 'waiting')], ['opencode|d', item('d', 'waiting')]]);
    const plain: Record<string, SessionMark> = { 'opencode|f': { star: true } };
    // d and c are older than e, but e is busy: it comes first. All: needs, working, waiting, the rest.
    expect(tabRows(rows, 'working', plain, waiting).map((r) => r.id)).toEqual(['e', 'c', 'd']);
    expect(tabRows(rows, 'all', plain, waiting).map((r) => r.id)).toEqual(['f', 'a', 'e', 'c', 'd', 'b']);
    expect(tabRows(rows, 'needs', plain, waiting).map((r) => r.id)).toEqual(['a']);
    expect(tabCounts(rows, plain, waiting)).toMatchObject({ needs: 1, working: 3 });
    expect(inTab('needs', undefined, item('x', 'waiting'))).toBe(false);
    // Not even with a question left from an earlier reply: the turn is running.
    expect(needsUser({ asked: { at: 1 } }, item('x', 'waiting'))).toBe(false);
    expect(rowFlag(undefined, { ...item('x', 'waiting'), text: 'Waiting for 1 background task · gh run watch' })).toEqual({ kind: 'waiting', text: 'Waiting for 1 background task · gh run watch' });
  });
  it('a mark does not override a turn that waits', () => {
    const waitingItem = { ...item('s1', 'waiting'), engine: 'codex' as const };
    expect(withMarks([waitingItem], { 'codex|s1': { asked: { at: 9 } } }, () => 't')).toEqual([waitingItem]);
  });
});

describe('attention with marks', () => {
  it('a question at the end of a reply and a cut-off turn need the user; holds do not count', () => {
    const done: AttentionItem = { engine: 'codex', sessionId: 's2', title: 't', kind: 'done', event: 'finished', text: 'Finished, not opened yet', since: 5 };
    const marks: Record<string, SessionMark> = { 'codex|s2': { asked: { at: 6 } }, 'claude-code|s3': { stopped: { at: 7, startedAt: 1 }, hold: true } };
    const out = withMarks([done], marks, () => 'Title');
    expect(out.map((i) => [i.sessionId, i.kind, i.event, i.text])).toEqual([
      ['s2', 'needs', 'question', 'Asked you a question'],
      ['s3', 'needs', 'failed', 'Stopped when VS Code reloaded'],
    ]);
    expect(notHeld(out, marks).map((i) => i.sessionId)).toEqual(['s2']);
  });
});

describe('the card after a reload', () => {
  it('says what the engine kept', () => {
    expect(stoppedLine('claude-code', 2)).toBe('Claude Code kept what it did so far (2 files changed). Continue asks it to pick up from there.');
    expect(stoppedLine('codex', undefined)).toBe('Codex kept what it did so far. Continue asks it to pick up from there.');
    expect(stoppedLine('vscode-lm', 1)).toBe("The reply was cut off and can't be continued: Copilot / VS Code models don't keep a half-finished reply.");
    expect(stoppedLine('direct', 1)).toContain("Direct BYOK doesn't keep");
    expect(CONTINUE_TEXT).toMatch(/^Continue where you left off\./);
  });
});

describe('pasting a link over selected words', () => {
  const text = 'Follow the rounding rules from the tax office.';
  it('links the selection', () => {
    expect(linkPaste(text, 7, 25, 'https://tax.example.gov/vat')).toBe('[the rounding rules](https://tax.example.gov/vat)');
    expect(linkPaste(text, 6, 26, ' https://x.example/a ')).toBe(' [the rounding rules](https://x.example/a) ');
    expect(linkPaste('see [a] b', 4, 7, 'https://x.example')).toBe('[\\[a\\]](https://x.example)');
  });
  it('is an ordinary paste otherwise', () => {
    expect(linkPaste(text, 7, 7, 'https://x.example')).toBeUndefined();
    expect(linkPaste(text, 7, 25, 'not a link')).toBeUndefined();
    expect(linkPaste(text, 7, 25, 'https://x.example and more')).toBeUndefined();
    expect(linkPaste('https://a.example', 0, 17, 'https://b.example')).toBeUndefined();
    expect(linkPaste('one\ntwo', 0, 7, 'https://b.example')).toBeUndefined();
    expect(linkPaste('[words](', 1, 6, 'https://b.example')).toBeUndefined();
    expect(linkPaste(text, null, null, 'https://b.example')).toBeUndefined();
  });
});

describe('file link targets', () => {
  it('reads the line from :57, :57:3 and #L57', () => {
    expect(fileTarget('src/vat.ts:57')).toEqual({ path: 'src/vat.ts', line: 57 });
    expect(fileTarget('src/vat.ts:57:3')).toEqual({ path: 'src/vat.ts', line: 57, column: 3 });
    expect(fileTarget('src/vat.ts#L57')).toEqual({ path: 'src/vat.ts', line: 57 });
    expect(fileTarget('src/vat.ts#L57-L60')).toEqual({ path: 'src/vat.ts', line: 57 });
    expect(fileTarget('src/vat.ts')).toEqual({ path: 'src/vat.ts' });
    expect(fileTarget('C:\\work\\vat.ts:12')).toEqual({ path: 'C:\\work\\vat.ts', line: 12 });
    expect(fileTarget('src/vat.ts#section')).toEqual({ path: 'src/vat.ts' });
  });
});
