import { describe, expect, it } from 'vitest';
import {
  HOLD_MS,
  fallbackLine,
  NO_GESTURE,
  RIBBON_H,
  RIBBON_W,
  applyVoiceText,
  byokTarget,
  cancelDraft,
  clockLabel,
  dictationLanguage,
  dictationSettings,
  draftView,
  errorLine,
  finishDraft,
  gestureDown,
  gestureUp,
  hotwordsFrom,
  isDictationKey,
  downloadWave,
  isMissingCommand,
  isVoiceEvent,
  lens,
  micSettingsUrl,
  modelFor,
  ribbonPaths,
  shouldAutoSend,
  sizeLabel,
  smoothLevel,
  startDraft,
  stoppedLine,
  wordCount,
} from '../../src/shared/voice';
import type { DictationDraft, VoiceEvent } from '../../src/shared/voice';
import { addonAnswers } from '../../src/ui/dictation';

const feed = (d: DictationDraft, ...events: VoiceEvent[]) => events.reduce(applyVoiceText, d);

describe('dictation text in the message box', () => {
  it('puts what is heard at the cursor and keeps the draft around it', () => {
    let d = startDraft('s1', 'Fix  in auth.ts', 4);
    d = feed(d, { sessionId: 's1', type: 'partial', text: 'the token' });
    expect(draftView(d)).toEqual({ text: 'Fix the token in auth.ts', caret: 4, interimStart: 4, interimEnd: 13 });
    d = feed(d, { sessionId: 's1', type: 'final', text: 'the token check' });
    expect(draftView(d).text).toBe('Fix the token check in auth.ts');
    expect(draftView(d).caret).toBe('Fix the token check'.length);
    d = feed(d, { sessionId: 's1', type: 'partial', text: 'please' });
    const v = draftView(d);
    expect(v.text).toBe('Fix the token check please in auth.ts');
    expect(v.text.slice(v.interimStart, v.interimEnd)).toBe(' please');
    expect(v.caret).toBe(v.interimStart);
  });

  it('adds a space after a word and none before punctuation', () => {
    let d = startDraft('s', 'Hello', 5);
    d = feed(d, { sessionId: 's', type: 'final', text: 'world' });
    expect(finishDraft(d).text).toBe('Hello world');
    d = startDraft('s', 'Run it.', 6);
    d = feed(d, { sessionId: 's', type: 'final', text: 'now' });
    expect(finishDraft(d).text).toBe('Run it now.');
    d = startDraft('s', 'ab', 1);
    d = feed(d, { sessionId: 's', type: 'final', text: 'X' });
    expect(finishDraft(d).text).toBe('a X b');
  });

  it('an empty box gets the words alone, and nothing heard changes nothing', () => {
    const empty = startDraft('s', '');
    expect(draftView(empty)).toEqual({ text: '', caret: 0, interimStart: 0, interimEnd: 0 });
    expect(finishDraft(empty).text).toBe('');
    const d = feed(empty, { sessionId: 's', type: 'final', text: '  Refactor   the auth ' });
    expect(finishDraft(d).text).toBe('Refactor the auth');
  });

  it('ignores events of another recording and other kinds', () => {
    const d = startDraft('s1', 'keep');
    expect(feed(d, { sessionId: 's2', type: 'final', text: 'nope' }, { sessionId: 's1', type: 'level', value: 0.5 })).toBe(d);
  });

  it('final is cumulative and partial is only the unfinished phrase, emptied once final', () => {
    let d = startDraft('s', 'Note: ', 6);
    d = feed(d, { sessionId: 's', type: 'partial', text: 'fix the' }, { sessionId: 's', type: 'final', text: 'fix the bug' }, { sessionId: 's', type: 'partial', text: '' });
    expect(draftView(d).text).toBe('Note: fix the bug');
    d = feed(d, { sessionId: 's', type: 'partial', text: 'then run' }, { sessionId: 's', type: 'final', text: 'fix the bug then run tests' }, { sessionId: 's', type: 'partial', text: '' });
    expect(finishDraft(d).text).toBe('Note: fix the bug then run tests');
  });

  it('keeps final text when a later final drops words (append-only)', () => {
    let d = startDraft('s', '');
    d = feed(d, { sessionId: 's', type: 'final', text: 'one two three' }, { sessionId: 's', type: 'final', text: 'one two' });
    expect(d.final).toBe('one two three');
    d = feed(d, { sessionId: 's', type: 'final', text: 'one two three four' });
    expect(d.final).toBe('one two three four');
  });

  it('stopping keeps words still in the air; Esc puts the box back exactly', () => {
    let d = startDraft('s', 'Draft: ', 7);
    d = feed(d, { sessionId: 's', type: 'final', text: 'first' }, { sessionId: 's', type: 'partial', text: 'second' });
    expect(finishDraft(d)).toEqual({ text: 'Draft: first second', caret: 19, heard: 'first second' });
    expect(cancelDraft(d)).toBe('Draft: ');
  });

  it('a cursor out of range goes to the end', () => {
    expect(startDraft('s', 'abc', 99).before).toBe('abc');
    expect(startDraft('s', 'abc', Number.NaN).before).toBe('abc');
    expect(startDraft('s', 'abc', -3).after).toBe('abc');
  });
});

describe('auto-send', () => {
  it('sends only on the user’s stop, with the setting on and three words or more', () => {
    expect(wordCount('fix the tests')).toBe(3);
    expect(wordCount('  yes  ')).toBe(1);
    expect(wordCount('- . ,')).toBe(0);
    expect(shouldAutoSend('send', 'user', 'fix the tests')).toBe(true);
    expect(shouldAutoSend('send', 'user', 'yes please')).toBe(false);
    expect(shouldAutoSend('keep', 'user', 'fix the tests now')).toBe(false);
    expect(shouldAutoSend('send', 'silence', 'fix the tests now')).toBe(false);
    expect(shouldAutoSend('send', 'cancel', 'fix the tests now')).toBe(false);
  });
});

describe('how a recording ended', () => {
  it('stopped by itself: an amber line that keeps the text', () => {
    expect(stoppedLine('silence', undefined, 'ok', 'win32')).toEqual({ level: 'warn', text: 'Dictation stopped after 1 minute with no words. Your text is kept.', hint: 'Click the mic to go on.' });
    expect(stoppedLine('limit', undefined, 'ok', 'linux')?.level).toBe('warn');
    expect(stoppedLine('hidden', undefined, 'ok', 'linux')?.text).toMatch(/chat was hidden/);
    expect(stoppedLine('user', undefined, 'ok', 'linux')).toBeUndefined();
    expect(stoppedLine('cancel', undefined, 'ok', 'linux')).toBeUndefined();
  });

  it('microphone problems say how to fix them, per system', () => {
    expect(micSettingsUrl('win32')).toBe('ms-settings:privacy-microphone');
    expect(micSettingsUrl('darwin')).toBe('x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone');
    expect(micSettingsUrl('linux')).toBeUndefined();
    expect(stoppedLine('mic', undefined, 'denied', 'win32')).toEqual({ level: 'error', text: 'VS Code is not allowed to use the microphone.', fix: { kind: 'micSettings', label: 'Open the system’s microphone settings' } });
    const linux = stoppedLine('mic', undefined, 'denied', 'linux')!;
    expect(linux.fix).toBeUndefined();
    expect(linux.text).toMatch(/PulseAudio or PipeWire/);
    expect(stoppedLine('mic', undefined, 'none', 'darwin')?.text).toMatch(/^No microphone found/);
  });

  it('a microphone that worked and then stopped is not called "not allowed" (v0.31.1)', () => {
    const line = stoppedLine('mic', 'The microphone stopped (BACKEND_ERROR): The device was reset.', 'ok', 'win32')!;
    expect(line).toEqual({ level: 'error', text: 'The microphone stopped (BACKEND_ERROR): The device was reset. Your text is kept.', hint: 'Click the mic to go on.' });
    expect(line.text).not.toMatch(/not allowed/);
    expect(stoppedLine('mic', undefined, 'unknown', 'darwin')?.text).toBe('The microphone stopped. Your text is kept.');
    expect(errorLine({ code: 'mic', message: 'Could not open the microphone: busy.' }, 'win32', 'ok').text).toBe('Could not open the microphone: busy. Check that it is not muted or held by another app.');
    expect(errorLine({ code: 'mic', message: '' }, 'win32', undefined).fix).toBeUndefined();
  });

  it('maps the add-on’s errors to one plain line', () => {
    expect(errorLine({ code: 'mic', message: '' }, 'darwin', 'denied').fix?.kind).toBe('micSettings');
    expect(errorLine({ code: 'mic', message: '' }, 'darwin', 'none').text).toMatch(/No microphone/);
    expect(errorLine({ code: 'not_installed', message: '' }, 'win32')).toMatchObject({ level: 'error', text: 'The speech model is not on this computer yet.', fix: { kind: 'settings' } });
    expect(errorLine({ code: 'language', message: '' }, 'win32').text).toBe('This model only knows English: pick Nemotron · 40 languages for another language.');
    expect(errorLine({ code: 'unsupported', message: 'linux-arm' }, 'linux').text).toMatch(/can’t run on this computer \(linux-arm\)/);
    expect(errorLine({ code: 'no_openhub', message: '' }, 'win32').text).toMatch(/Reload the window/);
    expect(errorLine({ code: 'download', message: 'Network down.' }, 'win32').text).toBe('Could not get the speech model: Network down.');
    expect(errorLine({ code: 'no_addon', message: '' }, 'win32').fix?.kind).toBe('marketplace');
    expect(errorLine({ code: 'busy', message: '' }, 'win32').level).toBe('warn');
    for (const code of ['bad_args', 'unknown_model', 'internal', 'no_session'] as const) expect(errorLine({ code, message: 'Boom.' }, 'win32').text).toBe('Dictation stopped: Boom. Your text is kept.');
    expect(stoppedLine('error', 'Engine crashed', 'ok', 'linux')?.text).toBe('Dictation stopped: Engine crashed. Your text is kept.');
  });
});

describe('the shortcut', () => {
  it('a tap starts, the next tap stops', () => {
    let r = gestureDown(NO_GESTURE, false, 1000);
    expect(r.action).toBe('start');
    let u = gestureUp(r.gesture, 1100);
    expect(u.action).toBe('none');
    r = gestureDown(u.gesture, true, 3000);
    expect(r.action).toBe('stop');
    u = gestureUp(r.gesture, 3080);
    expect(u.action).toBe('none');
  });

  it('a hold is push-to-talk: letting go stops', () => {
    const r = gestureDown(NO_GESTURE, false, 0);
    expect(gestureUp(r.gesture, HOLD_MS - 1).action).toBe('none');
    expect(gestureUp(r.gesture, HOLD_MS).action).toBe('stop');
  });

  it('a hold that stopped a recording does not start one on release; repeats are ignored', () => {
    const r = gestureDown(NO_GESTURE, true, 0);
    expect(r.action).toBe('stop');
    expect(gestureDown(r.gesture, false, 100).action).toBe('none');
    expect(gestureUp(r.gesture, 2000).action).toBe('none');
    expect(gestureUp(NO_GESTURE, 5).action).toBe('none');
  });

  it('is Ctrl+Shift+Space on every system', () => {
    const key = { key: ' ', code: 'Space', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false };
    expect(isDictationKey(key)).toBe(true);
    expect(isDictationKey({ ...key, metaKey: true })).toBe(false);
    expect(isDictationKey({ ...key, shiftKey: false })).toBe(false);
    expect(isDictationKey({ ...key, code: 'KeyA', key: 'a' })).toBe(false);
  });
});

describe('the aurora ribbon', () => {
  const amps = [-5, -1, 0, 0.0001, 0.1, 0.45, 1, 3, 1e6, Number.NaN, Number.POSITIVE_INFINITY];
  const times = [-100, 0, 0.016, 1, 12.345, 3600, 1e7, Number.NaN];

  it('never draws NaN, whatever the level and time', () => {
    for (const a of amps)
      for (const t of times) {
        const p = ribbonPaths(t, a);
        for (const d of Object.values(p)) {
          expect(d).not.toMatch(/NaN|Infinity/);
          expect(d.startsWith('M0 ')).toBe(true);
          expect(d.endsWith('Z')).toBe(true);
        }
        expect(lens(t, a, 0.12, 2.6, 0, 1)).not.toMatch(/NaN|Infinity/);
      }
  });

  it('is symmetric around its centre line and stays in its box at a normal level', () => {
    for (const a of [0, 0.3, 1]) {
      const d = lens(2.5, a, 0.17, -2, 2.1, 0.8);
      const pts = [...d.matchAll(/[ML](-?[\d.]+) (-?[\d.]+)/g)].map((m) => [Number(m[1]), Number(m[2])]);
      const half = pts.length / 2;
      expect(pts.length).toBe(2 * (RIBBON_W / 2 + 1));
      for (let i = 0; i < half; i++) {
        const [x, top] = pts[i];
        const [x2, bottom] = pts[pts.length - 1 - i];
        expect(x2).toBe(x);
        expect(bottom).toBeGreaterThanOrEqual(top);
        // Mirrored: the same distance above and below the centre line at that x.
        const centre = RIBBON_H / 2 + Math.sin(x * 0.05 + 2.5 * 0.8 + 2.1) * RIBBON_H * 0.04;
        expect(Math.abs(centre - top - (bottom - centre))).toBeLessThan(0.02);
        expect(top).toBeGreaterThanOrEqual(-0.5);
        expect(bottom).toBeLessThanOrEqual(RIBBON_H + 0.5);
      }
    }
  });

  it('is a thin thread at both ends and swells with the voice', () => {
    const width = (d: string) => {
      const ys = [...d.matchAll(/[ML](-?[\d.]+) (-?[\d.]+)/g)].map((m) => Number(m[2]));
      return Math.max(...ys) - Math.min(...ys);
    };
    const quiet = ribbonPaths(1, 0).front;
    const loud = ribbonPaths(1, 1).front;
    expect(width(loud)).toBeGreaterThan(width(quiet) * 2);
    // A pause is never nothing: the level has a floor.
    expect(ribbonPaths(1, 0).front).toBe(ribbonPaths(1, 0.1).front);
    const pts = [...lens(1, 1, 0.12, 2.6, 0, 1).matchAll(/[ML](-?[\d.]+) (-?[\d.]+)/g)].map((m) => Number(m[2]));
    expect(Math.abs(pts[0] - pts[pts.length - 1])).toBeLessThan(0.5);
  });

  it('smooths the level by 12% a frame and keeps it in 0..1', () => {
    expect(smoothLevel(0, 1)).toBeCloseTo(0.12);
    expect(smoothLevel(0.5, 0.5)).toBe(0.5);
    expect(smoothLevel(0, 9)).toBeCloseTo(0.12);
    expect(smoothLevel(Number.NaN, Number.NaN)).toBe(0);
    let a = 0;
    for (let i = 0; i < 60; i++) a = smoothLevel(a, 0.8);
    expect(a).toBeGreaterThan(0.79);
  });
});

describe('settings, languages and the rest', () => {
  it('reads settings with defaults for anything unknown', () => {
    const values: Record<string, unknown> = { 'dictation.source': 'byok', 'dictation.model': 'nope', 'dictation.byok.provider': 'groq', 'dictation.whenStopped': 'send' };
    const s = dictationSettings((k, f) => (k in values ? (values[k] as never) : f));
    expect(s).toMatchObject({ source: 'byok', model: 'nemotron-en', whenStopped: 'send', showButton: true, autoFallback: true, useHotwords: false, byok: { provider: 'groq' } });
    expect(byokTarget(s.byok)).toEqual({ baseUrl: 'https://api.groq.com/openai/v1', model: 'whisper-large-v3-turbo' });
    expect(byokTarget({ provider: 'openai', baseUrl: '', model: '' })).toEqual({ baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini-transcribe' });
    expect(byokTarget({ provider: 'custom', baseUrl: 'http://localhost:8000/v1/', model: 'w' })).toEqual({ baseUrl: 'http://localhost:8000/v1', model: 'w' });
  });

  it('“Same as VS Code” is the speech language, then the display language', () => {
    expect(dictationLanguage('', 'de-DE', 'en')).toBe('de-DE');
    expect(dictationLanguage('', 'auto', 'fr')).toBe('fr');
    expect(dictationLanguage('', undefined, undefined)).toBe('en');
    expect(dictationLanguage('hi', 'de-DE', 'en')).toBe('hi');
  });

  it('another language picks the multilingual model', () => {
    expect(modelFor('nemotron-en', 'en-US')).toBe('nemotron-en');
    expect(modelFor('moonshine-en', 'en')).toBe('moonshine-en');
    expect(modelFor('nemotron-en', 'hi')).toBe('nemotron-multi');
    expect(modelFor('moonshine-en', 'auto')).toBe('nemotron-multi');
    expect(modelFor('nemotron-multi', 'en')).toBe('nemotron-multi');
  });

  it('says the switch to the light model quietly', () => {
    expect(fallbackLine('moonshine-en')).toEqual({ level: 'info', text: 'Switched to Moonshine · light: this computer couldn’t keep up.' });
  });

  it('checks the add-on’s events', () => {
    expect(isVoiceEvent({ sessionId: 'a', type: 'level', value: 0.3 })).toBe(true);
    expect(isVoiceEvent({ sessionId: 'a', type: 'final', text: 'x' })).toBe(true);
    expect(isVoiceEvent({ type: 'download', id: 'nemotron-en', received: 1, total: 2 })).toBe(true);
    expect(isVoiceEvent({ type: 'final', text: 'x' })).toBe(false);
    expect(isVoiceEvent({ sessionId: 'a', type: 'shout' })).toBe(false);
    expect(isVoiceEvent(null)).toBe(false);
  });

  it('labels, sizes and hints', () => {
    expect(sizeLabel(464_000_000)).toBe('464 MB');
    expect(sizeLabel(30_000_000)).toBe('30 MB');
    expect(sizeLabel(1_500_000_000)).toBe('1.5 GB');
    expect(clockLabel(4_200)).toBe('0:04');
    expect(clockLabel(90_000)).toBe('1:30');
    expect(clockLabel(-5)).toBe('0:00');
    expect(hotwordsFrom('/work/openhub-voice', 'claude/dictation-ui')).toEqual(['openhub-voice', 'openhub', 'voice', 'dictation']);
    expect(hotwordsFrom(undefined, 'main')).toEqual([]);
  });
});

describe('finding the add-on', () => {
  it('an answer to its status command means it is there', async () => {
    expect(await addonAnswers(async () => ({ version: '0.1.0' }))).toBe(true);
  });

  it('a command nobody registered means it is not installed, or turned off', async () => {
    expect(await addonAnswers(() => Promise.reject(new Error("command 'openhubVoice.status' not found")))).toBe(false);
    expect(isMissingCommand("command 'openhubVoice.status' not found")).toBe(true);
  });

  it('an add-on that fails is still there', async () => {
    expect(await addonAnswers(() => Promise.reject(new Error('The speech engine stopped unexpectedly.')))).toBe(true);
    expect(await addonAnswers(() => Promise.reject('boom'))).toBe(true);
  });

  it('one that never answers counts as not there, instead of holding every later look up', async () => {
    const started = Date.now();
    expect(await addonAnswers(() => new Promise(() => undefined), 30)).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('takes the ready event of OpenHub Voice 0.1.1', () => {
    expect(isVoiceEvent({ type: 'ready', version: '0.1.1' })).toBe(true);
    expect(isVoiceEvent({ type: 'ready' })).toBe(false);
  });
});

describe('the download ribbon', () => {
  it('is one wave of whole half periods, long enough to slide one period without a seam', () => {
    const d = downloadWave(400, 80, 7, 13);
    expect(d.startsWith('M0 13 q20 -7 40 0')).toBe(true);
    expect(d.match(/ t40 0/g)).toHaveLength(9);
    expect(downloadWave(10, 80, 7, 13).match(/ t/g)).toHaveLength(1);
  });
});
