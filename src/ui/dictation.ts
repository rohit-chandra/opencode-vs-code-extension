import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { errorMessage } from '../core/engine';
import { newId } from '../core/ids';
import { secretKeyFor } from '../engines/direct/presets';
import type { ViewState } from '../shared/protocol';
import {
  BYOK_PROVIDERS,
  MODEL_INFO,
  NO_ADDON,
  NO_DICTATION,
  VOICE_MARKETPLACE_URL,
  byokTarget,
  dictationLanguage,
  dictationSettings,
  errorLine,
  fallbackLine,
  hotwordsFrom,
  isMissingCommand,
  isModelId,
  isVoiceEvent,
  micSettingsUrl,
  modelFor,
  sizeLabel,
  stoppedLine,
} from '../shared/voice';
import type { ByokProvider, DictationAction, DictationSettings, DictationView, StopRequestReason, VoiceCommand, VoiceEvent, VoiceModelId, VoiceResult, VoiceStartArgs, VoiceStatus, VoiceTestResult } from '../shared/voice';
import type { ControllerHost } from './controller';

/**
 * How the chat reaches the OpenHub Voice add-on. Everything goes through VS Code commands, which
 * cross from the workspace side (where OpenHub runs) to the user's own computer (where the add-on
 * and the microphone are). `src/extension.ts` implements it; the tests use a fake add-on.
 */
export interface VoiceBridge {
  /** Whether the add-on is there, installed and enabled for this window: see `addonAnswers`. */
  available(): Promise<boolean>;
  /** Run one of the add-on's commands. A command that is not there, or throws, comes back as `ok: false`. */
  call<T extends object>(command: VoiceCommand, arg?: unknown): Promise<VoiceResult<T>>;
  /** VS Code installs the add-on (only after the user clicked Install). */
  install(): Promise<void>;
  uninstall(): Promise<void>;
  /** `accessibility.voice.speechLanguage` and VS Code's display language. */
  languages(): { speech?: string; display?: string };
  openKeybindings(query: string): Promise<void>;
}

/** How long the add-on gets to start and answer before a look counts as "not there". */
export const ADDON_ANSWER_MS = 10_000;

/**
 * Whether the add-on is there, found by running its status command (`run`). Listing VS Code's
 * commands cannot tell: the add-on registers its commands when it starts, and OpenHub Voice 0.1.0
 * started only when one of them ran, so each side waited for the other and an installed add-on was
 * never found. Running a command makes VS Code start the extension that owns it, on whichever side
 * it lives. A command nobody registered means no add-on; any other outcome, a failure included,
 * means it is there.
 */
export async function addonAnswers(run: () => PromiseLike<unknown>, timeoutMs = ADDON_ANSWER_MS): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), timeoutMs)));
  const answer = (async () => {
    try {
      await run();
      return true;
    } catch (err) {
      return !isMissingCommand(errorMessage(err));
    }
  })();
  try {
    return await Promise.race([answer, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** What dictation needs from the chat controller. */
export interface DictationHost {
  host: ControllerHost;
  state(): Readonly<ViewState>;
  set(patch: Partial<DictationView>): void;
  notify(level: 'info' | 'warn' | 'error', text: string): void;
  /** Open the Dictation settings sheet. */
  openSheet(): void;
}

/** "Not now" and "Don't show again" of the welcome line, in the storage every window shares. */
const OFFER_KEY = 'dictation.offer';
const LATER_MS = 7 * 24 * 60 * 60_000;
/** Dictation's own keys, for a provider without one saved in OpenHub, or a custom endpoint. */
const ownKey = (provider: ByokProvider) => `opencodeHub.dictation.apiKey.${provider}`;

/**
 * Dictation for `ChatController` (owned as `controller.dictation`). It offers the add-on (never
 * installs it unasked), gets the speech model, starts and stops recordings and turns the add-on's
 * events into the view state. The text itself is merged into the message box by the webview, so a
 * dictated message takes the same path, and the same secret check, as a typed one. OpenHub sends no
 * audio anywhere: with the user's own key, the key is handed to the add-on for one recording only.
 */
export class Dictation {
  private disposed = false;
  /** The mic was clicked while something was missing: start once the add-on and the model are there. */
  private pendingStart = false;
  private stopTimer: ReturnType<typeof setTimeout> | undefined;
  private checking: Promise<void> | undefined;
  private watchTimer: ReturnType<typeof setTimeout> | undefined;
  private watchUntil = 0;
  /** The tests shorten these. */
  installPollMs = 500;
  installTries = 30;
  /** While the add-on card is open: how often to look for the add-on, and for how long. */
  watchMs = 2000;
  watchForMs = 15 * 60_000;
  /** After the add-on answered a stop, its `stopped` event has this long to arrive. */
  stopGraceMs = 1000;
  /** A stop the add-on does not answer within this long counts as done. */
  stopTimeoutMs = 15_000;

  constructor(private readonly c: DictationHost) {}

  private get v(): DictationView {
    return this.c.state().dictation;
  }
  private get bridge() {
    return this.c.host.voice;
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.stopTimer);
    clearTimeout(this.watchTimer);
    const rec = this.v.recording;
    if (rec) void this.bridge.call('stop', { sessionId: rec.sessionId, cancel: false, reason: 'hidden' }).catch(() => undefined);
  }

  initial(): DictationView {
    return { ...NO_DICTATION, settings: this.settings(), vscodeLanguage: this.vscodeLanguage() };
  }

  private settings(): DictationSettings {
    return dictationSettings((key, fallback) => this.c.host.config(key, fallback));
  }

  private vscodeLanguage(): string {
    const l = this.bridge.languages();
    return dictationLanguage('', l.speech, l.display);
  }

  private language(): string {
    const l = this.bridge.languages();
    return dictationLanguage(this.v.settings.language, l.speech, l.display);
  }

  private store() {
    return this.c.host.globalState ?? this.c.host.state;
  }

  private welcomeWanted(addon: DictationView['addon']): boolean {
    if (addon !== 'absent') return false;
    const o = this.store().get<{ later?: number; never?: boolean }>(OFFER_KEY) ?? {};
    return !o.never && !(o.later && Date.now() - o.later < LATER_MS);
  }

  /** Settings changed in VS Code. */
  async configChanged(): Promise<void> {
    this.c.set({ ...this.v, settings: this.settings(), vscodeLanguage: this.vscodeLanguage() });
    await this.refreshKey();
  }

  /** Is the add-on there (again)? At start, when extensions change, and when the window gets the focus back. */
  check(): Promise<void> {
    this.checking ??= this.doCheck().finally(() => (this.checking = undefined));
    return this.checking;
  }

  /**
   * The add-on card is open and the add-on is not there: look for it every `watchMs` until it is
   * found or the card closes. An install from the Marketplace page or a terminal is seen this way;
   * VS Code's own change event does not reach this side in WSL, over SSH or in a container.
   */
  private watchAddon(): void {
    const wanted = () => !this.disposed && this.v.card === 'addon' && this.v.addon !== 'present';
    if (!wanted()) return;
    this.watchUntil = Date.now() + this.watchForMs;
    if (this.watchTimer) return;
    const tick = async () => {
      this.watchTimer = undefined;
      if (!wanted() || Date.now() > this.watchUntil) return;
      // The Install button has its own wait. Nothing is written while the add-on is still missing.
      if (this.v.addon !== 'installing' && (await this.bridge.available().catch(() => false))) await this.check();
      if (wanted() && !this.watchTimer) this.watchTimer = setTimeout(() => void tick(), this.watchMs);
    };
    this.watchTimer = setTimeout(() => void tick(), this.watchMs);
  }

  private async doCheck(): Promise<void> {
    if (this.v.addon === 'installing') return;
    let here = false;
    try {
      here = await this.bridge.available();
    } catch (err) {
      this.c.host.log.warn(`Dictation: could not look for OpenHub Voice: ${errorMessage(err)}`);
    }
    if (this.disposed) return;
    if (!here) {
      // Uninstalled while recording or with a card open: nothing of it is left on screen.
      this.c.set({ ...this.v, addon: 'absent', status: undefined, recording: undefined, download: undefined, card: this.v.card === 'model' ? undefined : this.v.card, welcome: this.welcomeWanted('absent') });
      return;
    }
    const was = this.v.addon;
    this.c.set({ ...this.v, addon: 'present', addonError: undefined, welcome: false, card: this.v.card === 'addon' ? undefined : this.v.card });
    await this.refreshStatus();
    await this.refreshKey();
    // Installed from the Marketplace page while the card asked: carry on where it stopped.
    if (was !== 'present' && this.pendingStart) await this.mic(true);
  }

  private async refreshStatus(): Promise<VoiceStatus | undefined> {
    const res = await this.bridge.call<VoiceStatus>('status');
    if (this.disposed) return undefined;
    if (!res.ok) {
      if (res.error.code === NO_ADDON) this.c.set({ ...this.v, addon: 'absent', status: undefined, welcome: this.welcomeWanted('absent') });
      else this.c.host.log.warn(`Dictation: OpenHub Voice did not answer: ${res.error.message}`);
      return undefined;
    }
    const { ok: _ok, ...status } = res;
    this.c.set({ ...this.v, status: status as VoiceStatus });
    return status as VoiceStatus;
  }

  private async refreshKey(): Promise<void> {
    const p = this.v.settings.byok.provider;
    const own = await this.c.host.secrets.get(ownKey(p));
    const shared = p !== 'custom' ? await this.c.host.secrets.get(secretKeyFor(p)) : undefined;
    this.c.set({ ...this.v, key: { saved: !!(own || shared), shared: !own && !!shared } });
  }

  private async keyFor(p: ByokProvider): Promise<string | undefined> {
    return (await this.c.host.secrets.get(ownKey(p))) || (p !== 'custom' ? await this.c.host.secrets.get(secretKeyFor(p)) : undefined) || undefined;
  }

  /** The model a recording on this computer uses, and whether it is on this computer. */
  private localModel(): { id: VoiceModelId; installed: boolean } {
    const id = modelFor(this.v.settings.model, this.language());
    return { id, installed: !!this.v.status?.models.find((m) => m.id === id)?.installed };
  }

  async handle(a: DictationAction): Promise<void> {
    try {
      await this.run(a);
    } finally {
      this.watchAddon();
    }
  }

  private async run(a: DictationAction): Promise<void> {
    switch (a.kind) {
      case 'mic':
        return this.mic();
      case 'stop':
        return this.stop(a.cancel === true, 'user');
      case 'offer':
        return this.offer(a.answer);
      case 'model':
        return this.modelAnswer(a.answer);
      case 'download':
        if (isModelId(a.id)) return this.download(a.id);
        return;
      case 'cancelDownload': {
        const d = this.v.download;
        this.pendingStart = false;
        if (!d) return;
        this.c.set({ ...this.v, download: undefined });
        await this.bridge.call('cancelDownload', { id: d.id });
        return;
      }
      case 'removeModel': {
        if (!isModelId(a.id)) return;
        const res = await this.bridge.call('removeModel', { id: a.id });
        if (!res.ok) this.c.notify('error', `Could not remove the model: ${res.error.message}`);
        await this.refreshStatus();
        return;
      }
      case 'set':
        return this.setSettings(a.settings);
      case 'key':
        return this.askKey();
      case 'test':
        return this.test();
      case 'uninstall':
        return this.uninstall();
      case 'keybindings':
        return this.bridge.openKeybindings('opencodeHub.dictate');
      case 'fix':
        return this.fix();
      case 'dismissLine':
        return this.c.set({ ...this.v, line: undefined });
      case 'refresh':
        await this.check();
        return;
    }
  }

  /** The mic button or the shortcut. `again`: carrying on after the add-on or the model arrived. */
  async mic(again = false): Promise<void> {
    try {
      await this.micPressed(again);
    } finally {
      this.watchAddon();
    }
  }

  private async micPressed(again: boolean): Promise<void> {
    if (this.v.recording) return this.stop(false, 'user');
    if (!again && this.v.download) return;
    this.c.set({ ...this.v, line: undefined });
    if (this.v.addon !== 'present') {
      // Before `pendingStart`: a check that finds the add-on would otherwise start a second time.
      if (!again) this.pendingStart = false;
      await this.check();
      if ((this.v.addon as string) !== 'present') {
        this.pendingStart = true;
        return this.c.set({ ...this.v, card: 'addon', welcome: false });
      }
    }
    this.pendingStart = true;
    if (!this.v.status) await this.refreshStatus();
    // `refreshStatus` may have found it gone.
    if ((this.v.addon as string) !== 'present') return this.c.set({ ...this.v, card: 'addon' });
    const s = this.v.settings;
    if (s.source === 'local' && !this.localModel().installed) {
      if (this.v.status && !this.v.status.supported) {
        this.pendingStart = false;
        return this.c.set({ ...this.v, line: errorLine({ code: 'unsupported', message: '' }, this.v.status.platform) });
      }
      return this.c.set({ ...this.v, card: 'model' });
    }
    await this.start();
  }

  private async start(): Promise<void> {
    this.pendingStart = false;
    const s = this.v.settings;
    const sessionId = newId('dict');
    const args: VoiceStartArgs = { sessionId, source: s.source, language: this.language(), useHotwords: s.useHotwords, autoFallback: s.autoFallback };
    if (s.useHotwords) args.hotwords = hotwordsFrom(this.c.host.cwd(), await this.branch());
    let label: string;
    if (s.source === 'byok') {
      const apiKey = await this.keyFor(s.byok.provider);
      const target = byokTarget(s.byok);
      if (!apiKey || !target.baseUrl || !target.model) {
        return this.c.set({ ...this.v, line: { level: 'error', text: !apiKey ? `Dictation with your own key needs a key for ${BYOK_PROVIDERS[s.byok.provider].name}.` : 'Dictation with your own key needs an endpoint and a model.', fix: { kind: 'settings', label: 'Add it in Dictation settings' } } });
      }
      args.byok = { baseUrl: target.baseUrl, model: target.model, apiKey };
      label = `your key, ${BYOK_PROVIDERS[s.byok.provider].name}, ${target.model}`;
    } else {
      args.model = this.localModel().id;
      label = `on this computer, ${args.model}`;
    }
    // Shown before the add-on answers, so the text it sends lands in a recording the webview knows.
    this.c.set({ ...this.v, card: undefined, line: undefined, recording: { sessionId, startedAt: Date.now(), source: s.source, model: args.model } });
    // Never the key: only what was asked for.
    this.c.host.log.info(`Dictation started (${label}; language ${args.language}${args.hotwords ? `; ${args.hotwords.length} hints` : ''}).`);
    const res = await this.bridge.call('start', args);
    if (this.disposed) return;
    if (!res.ok) {
      if (this.v.recording?.sessionId !== sessionId) return;
      this.c.host.log.warn(`Dictation: could not start: ${res.error.code}: ${res.error.message}`);
      if (res.error.code === NO_ADDON) return this.c.set({ ...this.v, recording: undefined, addon: 'absent', status: undefined, card: 'addon' });
      // The model is not on this computer (removed meanwhile): ask for it, and start once it is there.
      if (res.error.code === 'not_installed') {
        this.pendingStart = true;
        this.c.set({ ...this.v, recording: undefined, card: 'model' });
        void this.refreshStatus();
        return;
      }
      // The microphone would not open: the add-on's status says whether it is missing or not allowed.
      if (res.error.code === 'mic') await this.refreshStatus();
      this.c.set({ ...this.v, recording: undefined, line: errorLine(res.error, this.v.status?.platform, this.v.status?.mic) });
    }
  }

  /** Stop the recording; `cancel` throws its text away (the webview has put the box back already). */
  async stop(cancel: boolean, reason: StopRequestReason): Promise<void> {
    const rec = this.v.recording;
    if (!rec) {
      this.pendingStart = false;
      return;
    }
    const finish = () => this.event({ sessionId: rec.sessionId, type: 'stopped', reason: cancel ? 'cancel' : reason === 'hidden' ? 'hidden' : 'user' });
    // The add-on answers once the last `final` and `stopped` are sent; a stop that never answers still ends.
    clearTimeout(this.stopTimer);
    this.stopTimer = setTimeout(finish, this.stopTimeoutMs);
    const res = await this.bridge.call('stop', { sessionId: rec.sessionId, cancel, reason });
    clearTimeout(this.stopTimer);
    if (this.v.recording?.sessionId !== rec.sessionId) return;
    if (!res.ok) {
      // `no_session`: the add-on had already ended it.
      if (res.error.code !== 'no_session') this.c.host.log.warn(`Dictation: stop: ${res.error.code}: ${res.error.message}`);
      return finish();
    }
    // Its events may still be on their way: a moment for them, then it counts as stopped.
    this.stopTimer = setTimeout(finish, this.stopGraceMs);
  }

  /** The chat was hidden (or shown): a recording nobody can see stops. */
  presenceChanged(visible: boolean): void {
    if (!visible && this.v.recording) void this.stop(false, 'hidden');
  }

  /** `openhub.voiceEvent`, from the add-on. */
  event(raw: unknown): void {
    if (this.disposed || !isVoiceEvent(raw)) return;
    const e: VoiceEvent = raw;
    // It has just started, perhaps installed a moment ago: no need to wait for the next look.
    if (e.type === 'ready') return void this.check();
    if (e.type === 'download') return this.downloadEvent(e);
    const rec = this.v.recording;
    if (!rec || e.sessionId !== rec.sessionId) return;
    if (e.type === 'fallback') {
      this.c.host.log.info(`Dictation: switched to ${e.to} (${e.why}).`);
      this.c.set({ ...this.v, recording: { ...rec, model: isModelId(e.to) ? e.to : rec.model }, line: isModelId(e.to) ? fallbackLine(e.to) : undefined });
      return;
    }
    // The text goes to the webview, which puts it in the message box; the host keeps none of it.
    this.c.host.post({ type: 'voice', event: e });
    if (e.type === 'stopped') {
      clearTimeout(this.stopTimer);
      this.c.host.log.info(`Dictation stopped (${e.reason})${e.message ? `: ${e.message}` : ''}.`);
      this.c.set({ ...this.v, recording: undefined, line: undefined });
      if (e.reason !== 'mic' && e.reason !== 'error') return this.c.set({ ...this.v, line: stoppedLine(e.reason, e.message, this.v.status?.mic, this.v.status?.platform) });
      // Whether the microphone is not allowed or missing is in the add-on's status as it is now, not
      // as it was before the recording.
      void this.refreshStatus().then(() => {
        if (!this.disposed && !this.v.recording) this.c.set({ ...this.v, line: stoppedLine(e.reason, e.message, this.v.status?.mic, this.v.status?.platform) });
      });
    }
  }

  private downloadEvent(e: Extract<VoiceEvent, { type: 'download' }>): void {
    if (e.error) {
      this.pendingStart = false;
      this.c.set({ ...this.v, download: undefined, line: { level: 'error', text: `Could not get the speech model: ${e.error.replace(/\.$/, '')}.`, fix: { kind: 'settings', label: 'Try again in Dictation settings' } } });
      return;
    }
    if (e.done) {
      this.c.set({ ...this.v, download: undefined });
      void this.refreshStatus().then(() => {
        // Dictation starts by itself once the model it was waiting for is there.
        if (this.pendingStart && this.localModel().installed) return this.start();
      });
      return;
    }
    this.c.set({ ...this.v, download: { id: e.id, received: Math.max(0, e.received), total: Math.max(e.total, e.received, 1) } });
  }

  private async download(id: VoiceModelId): Promise<void> {
    if (this.v.download) return;
    const size = this.v.status?.models.find((m) => m.id === id)?.sizeBytes ?? MODEL_INFO[id].sizeBytes;
    this.c.set({ ...this.v, card: undefined, line: undefined, download: { id, received: 0, total: size } });
    const res = await this.bridge.call('downloadModel', { id });
    if (!res.ok) this.downloadEvent({ type: 'download', id, received: 0, total: size, error: res.error.message || 'the add-on did not say why' });
  }

  private async modelAnswer(answer: 'download' | 'byok' | 'later'): Promise<void> {
    if (answer === 'download') return this.download(this.localModel().id);
    this.c.set({ ...this.v, card: undefined });
    if (answer === 'later') {
      this.pendingStart = false;
      return;
    }
    this.pendingStart = false;
    await this.setSettings({ source: 'byok' });
    this.c.openSheet();
  }

  private async offer(answer: 'show' | 'install' | 'marketplace' | 'later' | 'never' | 'close'): Promise<void> {
    switch (answer) {
      case 'show':
        return this.c.set({ ...this.v, card: 'addon' });
      case 'marketplace':
        return this.c.host.openExternal(VOICE_MARKETPLACE_URL);
      case 'later':
      case 'never': {
        const o = this.store().get<{ later?: number; never?: boolean }>(OFFER_KEY) ?? {};
        await this.store().update(OFFER_KEY, answer === 'never' ? { ...o, never: true } : { ...o, later: Date.now() });
        return this.c.set({ ...this.v, welcome: false });
      }
      case 'close':
        this.pendingStart = false;
        return this.c.set({ ...this.v, card: undefined, addon: this.v.addon === 'failed' ? 'absent' : this.v.addon });
      case 'install':
        return this.install();
    }
  }

  /** Only ever after the user clicked Install OpenHub Voice. */
  private async install(): Promise<void> {
    if (this.v.addon === 'installing' || this.v.addon === 'present') return;
    this.c.set({ ...this.v, addon: 'installing', addonError: undefined, card: 'addon', welcome: false });
    try {
      await this.bridge.install();
    } catch (err) {
      return this.c.set({ ...this.v, addon: 'failed', addonError: errorMessage(err) });
    }
    // No reload: the add-on's commands show up once VS Code has started it on the user's computer.
    for (let i = 0; i < this.installTries && !this.disposed; i++) {
      if (await this.bridge.available().catch(() => false)) {
        this.c.set({ ...this.v, addon: 'present', addonError: undefined });
        await this.refreshStatus();
        await this.refreshKey();
        const needsModel = this.v.settings.source === 'local' && !this.localModel().installed;
        this.c.set({ ...this.v, card: needsModel ? 'model' : undefined });
        if (!needsModel && this.pendingStart) await this.start();
        return;
      }
      await new Promise((r) => setTimeout(r, this.installPollMs));
    }
    this.c.set({ ...this.v, addon: 'failed', addonError: 'VS Code installed it, but it has not started. Check that it is enabled in the Extensions view, or reload the window.' });
  }

  private async uninstall(): Promise<void> {
    if (!(await this.c.host.confirm('Uninstall OpenHub Voice? Dictation stops working until you add it again. Speech models it downloaded stay on this computer until you remove them first. OpenHub never installs it again by itself.', 'Uninstall'))) return;
    if (this.v.recording) await this.stop(true, 'user');
    try {
      await this.bridge.uninstall();
    } catch (err) {
      return this.c.notify('error', `Could not uninstall OpenHub Voice: ${errorMessage(err)}`);
    }
    this.pendingStart = false;
    this.c.set({ ...this.v, addon: 'absent', status: undefined, card: undefined, download: undefined, welcome: false });
  }

  private async setSettings(patch: Extract<DictationAction, { kind: 'set' }>['settings']): Promise<void> {
    const h = this.c.host;
    const writes: Promise<void>[] = [];
    const put = (key: string, value: unknown) => writes.push(h.updateConfig(`dictation.${key}`, value));
    for (const k of ['showButton', 'source', 'model', 'language', 'whenStopped', 'autoFallback', 'useHotwords'] as const) if (patch[k] !== undefined) put(k, patch[k]);
    for (const k of ['provider', 'baseUrl', 'model'] as const) if (patch.byok?.[k] !== undefined) put(`byok.${k}`, patch.byok[k]);
    try {
      await Promise.all(writes);
    } catch (err) {
      this.c.notify('error', `Could not save the dictation setting: ${errorMessage(err)}`);
    }
    // The view follows at once; VS Code's change event says the same again a moment later.
    const s = this.settings();
    this.c.set({ ...this.v, settings: { ...s, ...stripByok(patch), byok: { ...s.byok, ...(patch.byok ?? {}) } } });
    await this.refreshKey();
  }

  private async askKey(): Promise<void> {
    const p = this.v.settings.byok.provider;
    const name = BYOK_PROVIDERS[p].name;
    const key = await this.c.host.input({ title: `API key for dictation (${name})`, prompt: 'Kept encrypted by VS Code on this computer. Handed to OpenHub Voice only while you dictate.', password: true });
    if (!key?.trim()) return;
    await this.c.host.secrets.set(ownKey(p), key.trim());
    await this.refreshKey();
  }

  private async test(): Promise<void> {
    if (this.v.test?.running) return;
    this.c.set({ ...this.v, test: { running: true } });
    const res = await this.bridge.call<VoiceTestResult>('test');
    this.c.set({ ...this.v, test: res.ok ? { running: false, ok: res.mic === 'ok' && res.peakLevel > 0.02, mic: res.mic, peak: Math.max(0, Math.min(1, Number(res.peakLevel) || 0)), ...(res.message ? { message: String(res.message).slice(0, 300) } : {}) } : { running: false, ok: false, mic: 'unknown', peak: 0, error: res.error.message } });
  }

  private async fix(): Promise<void> {
    const f = this.v.line?.fix;
    if (!f) return;
    if (f.kind === 'settings') return this.c.openSheet();
    if (f.kind === 'marketplace') return this.c.host.openExternal(VOICE_MARKETPLACE_URL);
    const url = micSettingsUrl(this.v.status?.platform);
    if (url) await this.c.host.openExternal(url);
  }

  /** The checked-out branch of the project folder, for the hints; undefined when it is not a git folder. */
  private async branch(): Promise<string | undefined> {
    const cwd = this.c.host.cwd();
    if (!cwd) return undefined;
    try {
      let git = path.join(cwd, '.git');
      const stat = await fs.stat(git);
      // A worktree's .git is a file that names its folder.
      if (stat.isFile()) git = path.resolve(cwd, (await fs.readFile(git, 'utf8')).replace(/^gitdir:\s*/, '').trim());
      const head = (await fs.readFile(path.join(git, 'HEAD'), 'utf8')).trim();
      return /^ref: refs\/heads\/(.+)$/.exec(head)?.[1];
    } catch {
      return undefined;
    }
  }

  /** For `/doctor`-like lines and the tests: the model size as the card says it. */
  modelSizeLabel(): string {
    const id = this.localModel().id;
    return sizeLabel(this.v.status?.models.find((m) => m.id === id)?.sizeBytes ?? MODEL_INFO[id].sizeBytes);
  }
}

function stripByok<T extends { byok?: unknown }>(p: T): Omit<T, 'byok'> {
  const { byok: _b, ...rest } = p;
  return rest;
}
