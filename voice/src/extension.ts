// OpenHub Voice: the only file that touches the VS Code API. It registers the commands of the
// contract (src/contract.ts), sends events to OpenHub's `openhub.voiceEvent` command, and wires
// the model store, the engine process and the recording logic together.
//
// extensionKind "ui": this always runs on the user's own machine, next to the microphone, even
// when OpenHub runs in WSL, over SSH or in a container. Commands cross between the two extension
// hosts; extension exports do not, so nothing is exported.

import { existsSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { OPENHUB_EVENT_COMMAND, parseModelArgs, toFailure, type VoiceEvent } from './contract';
import { EngineProcess } from './engineProcess';
import { MODELS } from './models';
import { announceReady } from './ready';
import { ModelStore } from './store';
import { Voice } from './voice';

/** Whether this VSIX carries the speech and capture libraries for the platform it runs on. */
function nativeSupport(extRoot: string): boolean {
  const plat = process.platform === 'win32' ? 'win' : process.platform;
  const sherpa = path.join(extRoot, 'native', `sherpa-onnx-${plat}-${process.arch}`);
  if (existsSync(sherpa)) {
    // Capture: node-cpal where it has a binary; Linux recorders and Windows' waveIn otherwise.
    return existsSync(path.join(extRoot, 'native', 'node-cpal', 'bin', `${process.platform}-${process.arch}`)) || process.platform === 'linux' || process.platform === 'win32';
  }
  // Development (voice/node_modules), not a packaged VSIX.
  return existsSync(path.join(extRoot, 'node_modules', `sherpa-onnx-${plat}-${process.arch}`));
}

/** Delivers events in order; level events are dropped when OpenHub is slow to take them. */
class EventSink {
  private queue: VoiceEvent[] = [];
  private running = false;
  push(e: VoiceEvent): void {
    if (e.type === 'level' && this.queue.length > 4) return;
    this.queue.push(e);
    if (!this.running) void this.pump();
  }
  private async pump(): Promise<void> {
    this.running = true;
    while (this.queue.length) {
      const e = this.queue.shift() as VoiceEvent;
      try {
        await vscode.commands.executeCommand(OPENHUB_EVENT_COMMAND, e);
      } catch {
        // OpenHub went away or rejected the event: nothing to show, nothing to retry.
      }
    }
    this.running = false;
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const root = context.globalStorageUri.fsPath;
  const dist = path.join(context.extensionPath, 'dist');
  const sink = new EventSink();
  let openhubSeen = 0;
  const hasOpenHub = async () => {
    if (Date.now() - openhubSeen < 10_000) return true;
    const all = await vscode.commands.getCommands(true);
    if (all.includes(OPENHUB_EVENT_COMMAND)) {
      openhubSeen = Date.now();
      return true;
    }
    return false;
  };
  const store = new ModelStore({
    root,
    extractScript: path.join(dist, 'extract.js'),
    onEvent: (e) => {
      void hasOpenHub().then((yes) => yes && sink.push(e));
    },
  });
  const engine = new EngineProcess(path.join(dist, 'engine.js'));
  const voice = new Voice({
    version: String((context.extension.packageJSON as { version?: string }).version ?? '0.0.0'),
    root,
    store,
    engine,
    supported: nativeSupport(context.extensionPath),
    hasOpenHub,
    emit: (e) => sink.push(e),
    ensureVad: () => store.downloadVad(),
  });

  const command = (id: string, fn: (arg: unknown) => unknown) =>
    context.subscriptions.push(
      vscode.commands.registerCommand(id, async (arg: unknown) => {
        try {
          return await fn(arg);
        } catch (e) {
          return toFailure(e);
        }
      }),
    );

  command('openhubVoice.status', () => voice.status());
  command('openhubVoice.downloadModel', (arg) => {
    const p = parseModelArgs(arg);
    if (!p.ok) return p;
    store.start(p.value.id);
    return { ok: true };
  });
  command('openhubVoice.cancelDownload', (arg) => {
    const p = parseModelArgs(arg);
    if (!p.ok) return p;
    store.cancel(p.value.id);
    return { ok: true };
  });
  command('openhubVoice.removeModel', async (arg) => {
    const p = parseModelArgs(arg);
    if (!p.ok) return p;
    if (voice.active) return { ok: false, error: { code: 'busy', message: 'A recording is running. Stop it first.' } };
    engine.dispose(); // the engine may hold the model's files open
    await store.remove(p.value.id);
    return { ok: true };
  });
  command('openhubVoice.start', (arg) => voice.start(arg));
  command('openhubVoice.stop', (arg) => voice.stop(arg));
  command('openhubVoice.test', () => voice.test());
  command('openhubVoice.removeAllModels', async () => {
    const installed = [...store.installed()];
    if (!installed.length) {
      void vscode.window.showInformationMessage('OpenHub Voice: no speech models are downloaded.');
      return { ok: true };
    }
    const mb = installed.reduce((n, id) => n + MODELS[id].archive.sizeBytes, 0) / 1e6;
    const yes = 'Remove';
    const pick = await vscode.window.showWarningMessage(`Remove ${installed.length} speech model${installed.length > 1 ? 's' : ''} (${installed.map((id) => MODELS[id].name).join(', ')})? They were about ${Math.round(mb)} MB to download; dictation with them needs a new download.`, { modal: true }, yes);
    if (pick !== yes) return { ok: false, error: { code: 'bad_args', message: 'Cancelled.' } };
    voice.dispose();
    engine.dispose();
    await store.removeAll();
    void vscode.window.showInformationMessage('OpenHub Voice: all speech models were removed.');
    return { ok: true };
  });

  // Tell OpenHub the add-on is here. It starts with VS Code (`onStartupFinished`), which is also right
  // after an install without a reload. Nothing else happens at start: no engine process, no model.
  const version = String((context.extension.packageJSON as { version?: string }).version ?? '0.0.0');
  const stopAnnouncing = announceReady({ hasOpenHub, send: () => sink.push({ type: 'ready', version }) });

  context.subscriptions.push({
    dispose: () => {
      stopAnnouncing();
      voice.dispose();
      engine.dispose();
    },
  });
}

export function deactivate(): void {
  /* subscriptions clean up */
}
