import type { VoiceBridge } from '../../src/ui/dictation';
import type { VoiceCommand, VoiceModel, VoiceResult, VoiceStatus } from '../../src/shared/voice';

/** The models as the add-on reports them in the tests. */
export const FAKE_MODELS: VoiceModel[] = [
  { id: 'nemotron-en', name: 'Nemotron · English', languages: ['en'], sizeBytes: 464_000_000, installed: false, licence: { name: 'Test Model Licence', url: 'https://example.com/licence', notice: 'Test notice line.' } },
  { id: 'nemotron-multi', name: 'Nemotron · 40 languages', languages: ['*'], sizeBytes: 475_000_000, installed: false, licence: { name: 'Test Model Licence', url: 'https://example.com/licence' } },
  { id: 'moonshine-en', name: 'Moonshine · light', languages: ['en'], sizeBytes: 30_000_000, installed: false, licence: { name: 'MIT', url: 'https://example.com/mit' } },
];

/**
 * A pretend OpenHub Voice add-on for the controller tests. It answers the add-on's commands as the
 * contract in `src/shared/voice.ts` says, and records every call (with its argument) in `calls`.
 */
export class FakeVoice implements VoiceBridge {
  installed = false;
  /** Installing makes the add-on available (a test can turn it off to see a failed install). */
  installWorks = true;
  calls: { command: VoiceCommand | 'install' | 'uninstall' | 'keybindings'; arg?: unknown }[] = [];
  status: VoiceStatus = { version: '0.1.0', platform: 'win32', arch: 'x64', supported: true, mic: 'ok', models: FAKE_MODELS.map((m) => ({ ...m })) };
  /** Answers a test wants for one command instead of the usual ones. */
  answers: Partial<Record<VoiceCommand, VoiceResult<object>>> = {};
  speech: string | undefined = undefined;
  /** Runs inside `stop` before it answers (the real add-on sends the last final and stopped first). */
  onStop: (() => void) | undefined;
  display = 'en';

  async available(): Promise<boolean> {
    return this.installed;
  }
  async call<T extends object>(command: VoiceCommand, arg?: unknown): Promise<VoiceResult<T>> {
    this.calls.push({ command, arg });
    if (!this.installed) return { ok: false, error: { code: 'no_addon', message: `command 'openhubVoice.${command}' not found` } };
    if (command === 'stop') this.onStop?.();
    const answer = this.answers[command];
    if (answer) return answer as VoiceResult<T>;
    if (command === 'status') return { ok: true, ...(JSON.parse(JSON.stringify(this.status)) as VoiceStatus) } as unknown as VoiceResult<T>;
    if (command === 'test') return { ok: true, mic: 'ok', peakLevel: 0.6 } as unknown as VoiceResult<T>;
    if (command === 'removeModel') {
      const m = this.status.models.find((x) => x.id === (arg as { id: string }).id);
      if (m) m.installed = false;
    }
    return { ok: true } as VoiceResult<T>;
  }
  async install(): Promise<void> {
    this.calls.push({ command: 'install' });
    if (this.installWorks) this.installed = true;
  }
  async uninstall(): Promise<void> {
    this.calls.push({ command: 'uninstall' });
    this.installed = false;
  }
  languages() {
    return { speech: this.speech, display: this.display };
  }
  async openKeybindings(): Promise<void> {
    this.calls.push({ command: 'keybindings' });
  }
  /** Mark a model as on this computer (what a finished download does). */
  have(id: string): void {
    const m = this.status.models.find((x) => x.id === id);
    if (m) m.installed = true;
  }
  /** The calls of one command, with their arguments. */
  of(command: VoiceCommand | 'install' | 'uninstall'): unknown[] {
    return this.calls.filter((c) => c.command === command).map((c) => c.arg);
  }
}
