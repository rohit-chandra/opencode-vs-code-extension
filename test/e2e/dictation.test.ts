import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Engine } from '../../src/core/engine';
import { UsageLedger } from '../../src/core/usageLedger';
import { DirectEngine } from '../../src/engines/direct/engine';
import { McpManager } from '../../src/mcp/manager';
import type { HostToWebview } from '../../src/shared/protocol';
import type { EngineId } from '../../src/shared/types';
import type { VoiceStartArgs } from '../../src/shared/voice';
import { VOICE_MARKETPLACE_URL } from '../../src/shared/voice';
import { ChatController } from '../../src/ui/controller';
import { MemoryStore, makeContext } from '../helpers/context';
import { FakeHost } from '../helpers/fakeHost';

/** Dictation through a pretend OpenHub Voice add-on: what the chat asks of it, and what it shows. */
describe('dictation (ChatController with a fake OpenHub Voice)', () => {
  async function setup(opts: { installed?: boolean; models?: string[]; settings?: Record<string, unknown> } = {}) {
    const cwd = mkdtempSync(path.join(os.tmpdir(), 'oh-dict-'));
    mkdirSync(path.join(cwd, '.git'));
    writeFileSync(path.join(cwd, '.git', 'HEAD'), 'ref: refs/heads/feature/token-refresh\n');
    const ctx = makeContext({ cwd, settings: { defaultEngine: 'direct', ...(opts.settings ?? {}) } });
    const mcp = new McpManager({ log: ctx.log, cwd: ctx.cwd, readConfig: () => ({}), writeEnabled: async () => undefined });
    const host = new FakeHost(ctx);
    host.voice.installed = opts.installed ?? false;
    for (const m of opts.models ?? []) host.voice.have(m);
    const controller = new ChatController(new Map<EngineId, Engine>([['direct', new DirectEngine(ctx, mcp)]]), new UsageLedger(new MemoryStore()), host);
    controller.dictation.installPollMs = 5;
    controller.dictation.installTries = 5;
    controller.dictation.stopGraceMs = 50;
    controller.dictation.watchMs = 5;
    await controller.handleMessage({ type: 'ready' });
    await controller.dictation.check();
    const d = () => host.view!.dictation;
    const act = (action: Parameters<typeof controller.dictation.handle>[0]) => controller.handleMessage({ type: 'dictation', action });
    const voicePosts = () => host.posted.filter((m): m is Extract<HostToWebview, { type: 'voice' }> => m.type === 'voice').map((m) => m.event);
    return { ctx, host, controller, d, act, voicePosts, cwd };
  }
  const until = async (what: string, fn: () => boolean, ms = 3000) => {
    const start = Date.now();
    while (!fn()) {
      if (Date.now() - start > ms) throw new Error(`Timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('without the add-on: the welcome line, then the offer card; nothing is installed until Install', async () => {
    const t = await setup();
    expect(t.d().addon).toBe('absent');
    expect(t.d().welcome).toBe(true);
    await t.act({ kind: 'mic' });
    expect(t.d().card).toBe('addon');
    expect(t.d().welcome).toBe(false);
    expect(t.host.voice.of('install')).toHaveLength(0);
    expect(t.host.voice.of('start')).toHaveLength(0);
    await t.act({ kind: 'offer', answer: 'marketplace' });
    expect(t.host.opened).toContain(VOICE_MARKETPLACE_URL);
    expect(t.host.voice.of('install')).toHaveLength(0);
    await t.act({ kind: 'offer', answer: 'close' });
    expect(t.d().card).toBeUndefined();
  });

  it('“Not now” hides the welcome line for a week, “Don’t show again” for good', async () => {
    const t = await setup();
    await t.act({ kind: 'offer', answer: 'later' });
    expect(t.d().welcome).toBe(false);
    const later = t.host.state.get<{ later: number }>('dictation.offer')!;
    expect(Date.now() - later.later).toBeLessThan(5000);
    await t.act({ kind: 'offer', answer: 'never' });
    expect(t.host.state.get<{ never: boolean }>('dictation.offer')?.never).toBe(true);
  });

  it('Install → installed → the model card, without a reload; Download → progress → dictation starts by itself', async () => {
    const t = await setup();
    await t.act({ kind: 'mic' });
    await t.act({ kind: 'offer', answer: 'install' });
    expect(t.host.voice.of('install')).toHaveLength(1);
    expect(t.d().addon).toBe('present');
    expect(t.d().card).toBe('model');
    expect(t.d().status?.models.map((m) => m.id)).toEqual(['nemotron-en', 'nemotron-multi', 'moonshine-en']);
    await t.act({ kind: 'model', answer: 'download' });
    expect(t.host.voice.of('downloadModel')).toEqual([{ id: 'nemotron-en' }]);
    expect(t.d().card).toBeUndefined();
    t.controller.dictation.event({ type: 'download', id: 'nemotron-en', received: 287_680_000, total: 464_000_000 });
    expect(t.d().download).toEqual({ id: 'nemotron-en', received: 287_680_000, total: 464_000_000 });
    t.host.voice.have('nemotron-en');
    t.controller.dictation.event({ type: 'download', id: 'nemotron-en', received: 464_000_000, total: 464_000_000, done: true });
    await t.host.until((v) => !!v.dictation.recording, 2000, 'the recording to start');
    expect(t.d().download).toBeUndefined();
    const args = t.host.voice.of('start')[0] as VoiceStartArgs;
    expect(args).toMatchObject({ source: 'local', model: 'nemotron-en', language: 'en', autoFallback: true, useHotwords: false });
    expect(args.sessionId).toBe(t.d().recording!.sessionId);
    expect(args.byok).toBeUndefined();
  });

  it('installed from the Marketplace page or a terminal while the card asks: the card moves on to the model by itself', async () => {
    const t = await setup();
    await t.act({ kind: 'mic' });
    expect(t.d().card).toBe('addon');
    // No button of the card is pressed: the user installed it somewhere else.
    t.host.voice.installed = true;
    await until('the add-on to be found', () => t.d().addon === 'present');
    await until('the model card', () => t.d().card === 'model');
    expect(t.host.voice.of('install')).toHaveLength(0);
    expect(t.d().status?.version).toBe('0.1.0');
    // With the model there too, the recording the mic click asked for starts.
    const u = await setup({ models: ['nemotron-en'] });
    u.host.voice.installed = false;
    await u.controller.dictation.check();
    await u.act({ kind: 'mic' });
    expect(u.d().card).toBe('addon');
    u.host.voice.installed = true;
    await until('the recording', () => !!u.d().recording);
    expect(u.d().card).toBeUndefined();
    expect(u.host.voice.of('start')).toHaveLength(1);
  });

  it('looks for the add-on only while its card is open, and leaves a failed install on screen', async () => {
    const t = await setup();
    await t.act({ kind: 'mic' });
    await t.act({ kind: 'offer', answer: 'close' });
    t.host.voice.installed = true;
    await pause(60);
    expect(t.d().addon).toBe('absent');
    expect(t.host.voice.of('status')).toHaveLength(0);

    const f = await setup();
    f.host.voice.installWorks = false;
    await f.act({ kind: 'mic' });
    await f.act({ kind: 'offer', answer: 'install' });
    expect(f.d().addon).toBe('failed');
    await pause(60);
    expect(f.d().addon).toBe('failed');
    expect(f.d().addonError).toMatch(/has not started/);
    // It starts after all (enabled in the Extensions view): found without another click.
    f.host.voice.installed = true;
    await until('the add-on to be found', () => f.d().addon === 'present');
    expect(f.d().addonError).toBeUndefined();
  });

  it('the add-on saying it has started is enough: no card, no click, no change event from VS Code', async () => {
    const t = await setup();
    expect(t.d().welcome).toBe(true);
    t.host.voice.installed = true;
    t.controller.dictation.event({ type: 'ready', version: '0.1.1' });
    await until('the add-on to be found', () => t.d().addon === 'present');
    expect(t.d().welcome).toBe(false);
    expect(t.d().card).toBeUndefined();
    expect(t.host.voice.of('start')).toHaveLength(0);
  });

  it('a failed install says why and offers the Marketplace', async () => {
    const t = await setup();
    t.host.voice.installWorks = false;
    await t.act({ kind: 'mic' });
    await t.act({ kind: 'offer', answer: 'install' });
    expect(t.d().addon).toBe('failed');
    expect(t.d().addonError).toMatch(/has not started/);
  });

  it('with the add-on and a model: mic starts, events reach the webview, Stop asks the add-on', async () => {
    const t = await setup({ installed: true, models: ['nemotron-en'] });
    expect(t.d().welcome).toBe(false);
    await t.act({ kind: 'mic' });
    const rec = t.d().recording!;
    expect(rec.source).toBe('local');
    const sessionId = rec.sessionId;
    t.controller.dictation.event({ sessionId, type: 'level', value: 0.6 });
    t.controller.dictation.event({ sessionId, type: 'partial', text: 'refactor the' });
    t.controller.dictation.event({ sessionId, type: 'final', text: 'Refactor the auth middleware' });
    t.controller.dictation.event({ sessionId: 'someone-else', type: 'final', text: 'not ours' });
    expect(t.voicePosts().map((e) => e.type)).toEqual(['level', 'partial', 'final']);
    // The host keeps none of the text in the view state.
    expect(JSON.stringify(t.host.view)).not.toContain('auth middleware');
    await t.act({ kind: 'stop', cancel: false });
    expect(t.host.voice.of('stop')).toEqual([{ sessionId, cancel: false, reason: 'user' }]);
    expect(t.d().recording).toBeDefined();
    t.controller.dictation.event({ sessionId, type: 'stopped', reason: 'user' });
    expect(t.d().recording).toBeUndefined();
    expect(t.d().line).toBeUndefined();
    expect(t.voicePosts().at(-1)).toEqual({ sessionId, type: 'stopped', reason: 'user' });
  });

  it('the mic again while recording stops it; Esc sends cancel; a stop the add-on never confirms ends anyway', async () => {
    const t = await setup({ installed: true, models: ['nemotron-en'] });
    await t.act({ kind: 'mic' });
    const id = t.d().recording!.sessionId;
    await t.act({ kind: 'mic' });
    expect(t.host.voice.of('stop')).toEqual([{ sessionId: id, cancel: false, reason: 'user' }]);
    await t.host.until((v) => !v.dictation.recording, 2000, 'the stop to count');
    await t.act({ kind: 'mic' });
    const id2 = t.d().recording!.sessionId;
    expect(id2).not.toBe(id);
    await t.act({ kind: 'stop', cancel: true });
    expect(t.host.voice.of('stop').at(-1)).toEqual({ sessionId: id2, cancel: true, reason: 'user' });
    await t.host.until((v) => !v.dictation.recording, 2000, 'the cancel to count');
    expect(t.voicePosts().at(-1)).toEqual({ sessionId: id2, type: 'stopped', reason: 'cancel' });
  });

  it('a hidden chat stops the recording with reason "hidden", and the amber line says so', async () => {
    const t = await setup({ installed: true, models: ['nemotron-en'] });
    await t.act({ kind: 'mic' });
    const id = t.d().recording!.sessionId;
    t.host.shown = { visible: false, focused: true };
    t.controller.presenceChanged();
    expect(t.host.voice.of('stop')).toEqual([{ sessionId: id, cancel: false, reason: 'hidden' }]);
    t.controller.dictation.event({ sessionId: id, type: 'stopped', reason: 'hidden' });
    expect(t.d().line).toMatchObject({ level: 'warn', text: 'Dictation stopped because the chat was hidden. Your text is kept.' });
  });

  it('stopped by itself and microphone errors become one line; the fix opens the system settings', async () => {
    const t = await setup({ installed: true, models: ['nemotron-en'] });
    await t.act({ kind: 'mic' });
    t.controller.dictation.event({ sessionId: t.d().recording!.sessionId, type: 'stopped', reason: 'silence' });
    expect(t.d().line?.text).toBe('Dictation stopped after 1 minute with no words. Your text is kept.');
    await t.act({ kind: 'mic' });
    expect(t.d().line).toBeUndefined();
    t.host.voice.status.mic = 'denied';
    await t.controller.dictation.check();
    t.controller.dictation.event({ sessionId: t.d().recording!.sessionId, type: 'stopped', reason: 'mic' });
    await until('the line', () => !!t.d().line);
    expect(t.d().line).toMatchObject({ level: 'error', text: 'VS Code is not allowed to use the microphone.', fix: { kind: 'micSettings' } });
    await t.act({ kind: 'fix' });
    expect(t.host.opened.at(-1)).toBe('ms-settings:privacy-microphone');
    // Worked, then a driver glitch ended it: the add-on's status still says the microphone is allowed.
    t.host.voice.status.mic = 'ok';
    await t.act({ kind: 'mic' });
    t.controller.dictation.event({ sessionId: t.d().recording!.sessionId, type: 'stopped', reason: 'mic', message: 'The microphone stopped (BACKEND_ERROR): reset' });
    await until('the line', () => !!t.d().line);
    expect(t.d().line?.text).toBe('The microphone stopped (BACKEND_ERROR): reset. Your text is kept.');
    expect(t.d().line?.fix).toBeUndefined();
    // An error from start: no recording, one red line.
    t.host.voice.status.mic = 'none';
    t.host.voice.answers.start = { ok: false, error: { code: 'mic', message: 'No input device' } };
    await t.act({ kind: 'mic' });
    expect(t.d().recording).toBeUndefined();
    expect(t.d().line?.text).toMatch(/^No microphone found/);
  });

  it('no model yet: the model card; “Use my own API key” switches the source and opens the sheet', async () => {
    const t = await setup({ installed: true });
    await t.act({ kind: 'mic' });
    expect(t.d().card).toBe('model');
    expect(t.host.voice.of('start')).toHaveLength(0);
    await t.act({ kind: 'model', answer: 'byok' });
    expect(t.ctx.settings['dictation.source']).toBe('byok');
    expect(t.d().settings.source).toBe('byok');
    expect(t.host.view!.panel.name).toBe('dictation');
  });

  it('your own key: read from Secret Storage, passed for one recording, never in the view state or the log', async () => {
    const key = 'sk-' + 'test' + 'A1b2C3d4E5f6G7h8';
    const t = await setup({ installed: true, settings: { 'dictation.source': 'byok', 'dictation.useHotwords': true } });
    // No key: a line that says where to add it, and nothing starts.
    await t.act({ kind: 'mic' });
    expect(t.d().line?.text).toBe('Dictation with your own key needs a key for OpenAI.');
    expect(t.host.voice.of('start')).toHaveLength(0);
    // The key Direct BYOK saved for OpenAI is used.
    await t.host.secrets.set('opencodeHub.apiKey.openai', key);
    await t.controller.dictation.configChanged();
    expect(t.d().key).toEqual({ saved: true, shared: true });
    await t.act({ kind: 'mic' });
    const args = t.host.voice.of('start')[0] as VoiceStartArgs;
    expect(args).toMatchObject({ source: 'byok', byok: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini-transcribe', apiKey: key }, useHotwords: true });
    expect(args.model).toBeUndefined();
    expect(args.hotwords).toEqual(expect.arrayContaining([path.basename(t.cwd), 'token', 'refresh']));
    expect(JSON.stringify(t.host.posted)).not.toContain(key);
    expect(t.ctx.logs.join('\n')).not.toContain(key);
    expect(t.ctx.logs.join('\n')).toMatch(/Dictation started \(your key, OpenAI, gpt-4o-mini-transcribe/);
    // A key of its own for Groq, from the password box.
    await t.act({ kind: 'stop', cancel: false });
    await t.act({ kind: 'set', settings: { byok: { provider: 'groq' } } });
    expect(t.d().key).toEqual({ saved: false, shared: false });
    t.host.inputs.push('gsk_' + 'testkey123');
    await t.act({ kind: 'key' });
    expect(await t.host.secrets.get('opencodeHub.dictation.apiKey.groq')).toBe('gsk_testkey123');
    expect(t.d().key).toEqual({ saved: true, shared: false });
    expect(JSON.stringify(t.host.view)).not.toContain('gsk_testkey123');
  });

  it('another language uses the multilingual model; the test recording reports the level', async () => {
    const t = await setup({ installed: true, models: ['nemotron-multi'], settings: { 'dictation.language': 'hi' } });
    await t.act({ kind: 'mic' });
    expect(t.host.voice.of('start')[0]).toMatchObject({ model: 'nemotron-multi', language: 'hi' });
    await t.act({ kind: 'test' });
    expect(t.d().test).toEqual({ running: false, ok: true, mic: 'ok', peak: 0.6 });
  });

  it('settings: remove a model, uninstall the add-on (OpenHub never reinstalls it)', async () => {
    const t = await setup({ installed: true, models: ['nemotron-en'] });
    await t.act({ kind: 'removeModel', id: 'nemotron-en' });
    expect(t.host.voice.of('removeModel')).toEqual([{ id: 'nemotron-en' }]);
    expect(t.d().status?.models.find((m) => m.id === 'nemotron-en')?.installed).toBe(false);
    await t.act({ kind: 'set', settings: { showButton: false, whenStopped: 'send' } });
    expect(t.ctx.settings['dictation.showButton']).toBe(false);
    expect(t.d().settings).toMatchObject({ showButton: false, whenStopped: 'send' });
    await t.act({ kind: 'uninstall' });
    expect(t.host.voice.of('uninstall')).toHaveLength(1);
    expect(t.d().addon).toBe('absent');
    await t.controller.dictation.check();
    expect(t.host.voice.of('install')).toHaveLength(0);
  });

  it('the add-on switching to the light model shows a grey line', async () => {
    const t = await setup({ installed: true, models: ['nemotron-en'] });
    await t.act({ kind: 'mic' });
    t.controller.dictation.event({ sessionId: t.d().recording!.sessionId, type: 'fallback', to: 'moonshine-en', why: 'slow' });
    expect(t.d().line).toEqual({ level: 'info', text: 'Switched to Moonshine · light: this computer couldn’t keep up.' });
    expect(t.d().recording?.model).toBe('moonshine-en');
  });

  it('follows the add-on: stop answers after its events; no_session ends it; busy and a missing model are plain', async () => {
    const t = await setup({ installed: true, models: ['nemotron-en'] });
    t.controller.dictation.stopGraceMs = 5000;
    await t.act({ kind: 'mic' });
    const id = t.d().recording!.sessionId;
    // Like the add-on: the last final and stopped are sent before stop answers.
    t.host.voice.onStop = () => {
      t.controller.dictation.event({ sessionId: id, type: 'final', text: 'last words' });
      t.controller.dictation.event({ sessionId: id, type: 'stopped', reason: 'user' });
    };
    await t.act({ kind: 'stop', cancel: false });
    expect(t.d().recording).toBeUndefined();
    expect(t.voicePosts().slice(-2)).toEqual([{ sessionId: id, type: 'final', text: 'last words' }, { sessionId: id, type: 'stopped', reason: 'user' }]);
    t.host.voice.onStop = undefined;
    await t.act({ kind: 'mic' });
    t.host.voice.answers.stop = { ok: false, error: { code: 'no_session', message: 'No such recording.' } };
    await t.act({ kind: 'stop', cancel: false });
    expect(t.d().recording).toBeUndefined();
    t.host.voice.answers.start = { ok: false, error: { code: 'busy', message: 'A microphone test is running.' } };
    await t.act({ kind: 'mic' });
    expect(t.d().line).toMatchObject({ level: 'warn', text: 'Another recording or a microphone test is running. Stop it first, then click the mic.' });
    t.host.voice.answers.start = { ok: false, error: { code: 'not_installed', message: 'Model nemotron-en is not installed.' } };
    await t.act({ kind: 'mic' });
    expect(t.d().card).toBe('model');
    expect(t.d().recording).toBeUndefined();
  });

  it('shows what the test recording says', async () => {
    const t = await setup({ installed: true });
    t.host.voice.answers.test = { ok: true, mic: 'ok', peakLevel: 0.01, message: 'Very quiet: move closer to the microphone.' } as never;
    await t.act({ kind: 'test' });
    expect(t.d().test).toEqual({ running: false, ok: false, mic: 'ok', peak: 0.01, message: 'Very quiet: move closer to the microphone.' });
  });
});
