import { existsSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Engine, EngineContext } from './core/engine';
import { newId } from './core/ids';
import { TerminalRuns } from './core/terminalRuns';
import { collectDebugSnapshot } from './core/debugContext';
import type { TestItemInfo } from './shared/testRuns';
import { LEGACY_EXTENSION_ID, migrateLegacyStorage } from './core/legacyStorage';
import { UsageLedger, folderScopedState } from './core/usageLedger';
import { ClaudeCodeEngine } from './engines/cli/claudeCode';
import { CodexEngine } from './engines/cli/codex';
import { DirectEngine } from './engines/direct/engine';
import { OpencodeEngine } from './engines/opencode/engine';
import { VscodeLmEngine } from './engines/vscodeLm/engine';
import { Safety } from './core/safety';
import { McpManager } from './mcp/manager';
import { SKILLS_SERVER, SkillLoader } from './core/skillLoader';
import { downloadArchive } from './core/skillDownload';
import { VaultBridge } from './core/vaultBridge';
import { VAULT_SERVER, VAULT_TOOLS } from './shared/vault';
import { NO_ADDON, VOICE_COMMANDS, VOICE_EVENT_COMMAND, VOICE_EXTENSION_ID, isMissingCommand } from './shared/voice';
import { addonAnswers } from './ui/dictation';
import type { VoiceResult } from './shared/voice';
import type { McpServerConfig } from './mcp/manager';
import { repoSlug } from './shared/feedback';
import { fileTarget } from './shared/sessionStates';
import { ENGINE_LABELS, usedTokens } from './shared/types';
import type { EngineId } from './shared/types';
import { ChatViewProvider } from './ui/chatView';
import { AttentionSurfaces } from './ui/attentionSurfaces';
import { CompareTab } from './ui/compareTab';
import { ReviewSurfaces } from './ui/reviewSurfaces';
import { ChatController } from './ui/controller';
import type { ControllerHost, PickItem } from './ui/controller';

const SECTION = 'opencodeHub';
/** Global state: the session a folder is being opened for (see `ControllerHost.openFolder`). */
const PENDING_SESSION = 'pendingSession';
const CONTAINER_LEFT = 'workbench.view.extension.opencodeHub';
const CONTAINER_RIGHT = 'workbench.view.extension.opencodeHubSecondary';

/** Returned from `activate` so integration tests (and other extensions) can drive the chat. */
export interface OpenHubApi {
  controller: ChatController;
  view: ChatViewProvider;
  engines: Map<EngineId, Engine>;
  ledger: UsageLedger;
}

export async function activate(context: vscode.ExtensionContext): Promise<OpenHubApi> {
  const log = vscode.window.createOutputChannel('OpenHub', { log: true });
  context.subscriptions.push(log);
  const cfg = () => vscode.workspace.getConfiguration(SECTION);
  const cwd = () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

  const updateConfig = async (key: string, value: unknown) => {
    const inspected = cfg().inspect(key);
    const target = inspected?.workspaceFolderValue !== undefined ? vscode.ConfigurationTarget.WorkspaceFolder : inspected?.workspaceValue !== undefined ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
    await cfg().update(key, value, target);
  };

  // The extension's ID changed in v0.20.0; bring the old local sessions along once.
  try {
    if (await migrateLegacyStorage(context.globalStorageUri.fsPath)) log.info(`Copied local sessions from ${LEGACY_EXTENSION_ID}.`);
  } catch (err) {
    log.warn(`Could not copy local sessions from ${LEGACY_EXTENSION_ID}: ${err instanceof Error ? err.message : String(err)}`);
  }
  // The old ID registers the same views and commands, so the two cannot run side by side.
  if (vscode.extensions.getExtension(LEGACY_EXTENSION_ID)) {
    const uninstall = 'Uninstall old version';
    void vscode.window
      .showWarningMessage(`An older OpenHub (${LEGACY_EXTENSION_ID}) is still installed and clashes with this one. Uninstall it, then reload the window. Your sessions have been copied over.`, uninstall)
      .then(async (choice) => {
        if (choice !== uninstall) return;
        await vscode.commands.executeCommand('workbench.extensions.uninstallExtension', LEGACY_EXTENSION_ID);
        await vscode.commands.executeCommand('workbench.action.reloadWindow');
      });
  }

  // The clean environment, protected files and the command guard: one instance for the engines and the chat.
  const projectState = folderScopedState(context.globalState, context.workspaceState, cwd);
  const safety = new Safety({ log, config: (key, fallback) => cfg().get(key, fallback), state: projectState, cwd, storageDir: context.globalStorageUri.fsPath });

  const engineContext: EngineContext = {
    safety,
    log,
    cwd,
    config: (key, fallback) => cfg().get(key, fallback),
    secrets: {
      get: async (k) => context.secrets.get(k),
      set: async (k, v) => context.secrets.store(k, v),
      delete: async (k) => context.secrets.delete(k),
    },
    storageDir: context.globalStorageUri.fsPath,
    vaultServer: (engine) => vaultBridge.launch(engine),
    skillsPrompt: (dir) => skillLoader.prompt(dir ?? cwd()),
  };

  // Installed skills for Direct BYOK and Copilot, which have no skills of their own (src/core/skillLoader.ts).
  const skillLoader = new SkillLoader(() => os.homedir(), cwd);

  // Saved secrets: the tool server each engine starts talks to this window over a local channel.
  const ref: { controller?: ChatController } = {};
  const vaultBridge = new VaultBridge({
    log,
    script: path.join(context.extensionUri.fsPath, 'dist', 'vaultServer.js'),
    active: () => (ref.controller?.vault.size ?? 0) > 0,
    handler: (caller, tool, args, signal) => (ref.controller ? ref.controller.vaultCall(caller, tool, args, signal) : Promise.resolve({ text: 'OpenHub is still starting. Try again in a moment.', isError: true })),
  });
  context.subscriptions.push({ dispose: () => vaultBridge.dispose() });

  const mcp = new McpManager({
    log,
    cwd,
    cleanEnv: (env, explicit) => safety.env('direct', env, { explicit, quiet: true }),
    readConfig: () => cfg().get<Record<string, McpServerConfig>>('mcp.servers', {}) ?? {},
    writeEnabled: async (name, enabled) => {
      const servers = { ...(cfg().get<Record<string, McpServerConfig>>('mcp.servers', {}) ?? {}) };
      if (!servers[name]) return;
      servers[name] = { ...servers[name], enabled };
      await updateConfig('mcp.servers', servers);
    },
  });

  const engines = new Map<EngineId, Engine>([
    ['opencode', new OpencodeEngine(engineContext)],
    ['direct', new DirectEngine(engineContext, mcp)],
    ['claude-code', new ClaudeCodeEngine(engineContext)],
    ['codex', new CodexEngine(engineContext)],
    ['vscode-lm', new VscodeLmEngine(engineContext, vscode, mcp)],
  ]);

  const ledger = new UsageLedger(context.globalState);
  const view = new ChatViewProvider(context.extensionUri, log);

  /**
   * The file the user is working in. Opening the chat in an editor tab, or clicking into it,
   * leaves no active text editor, so the last file editor that is still visible counts.
   */
  let lastEditor: vscode.TextEditor | undefined;
  const isFileEditor = (e: vscode.TextEditor | undefined): e is vscode.TextEditor => !!e && e.document.uri.scheme === 'file';
  const activeEditor = (): vscode.TextEditor | undefined => {
    const current = vscode.window.activeTextEditor;
    if (isFileEditor(current)) return current;
    return lastEditor && vscode.window.visibleTextEditors.includes(lastEditor) ? lastEditor : vscode.window.visibleTextEditors.find(isFileEditor);
  };
  const selectionAttachmentOf = (editor: vscode.TextEditor) => {
    const doc = editor.document;
    const sel = editor.selection;
    const endLine = sel.end.character === 0 && sel.end.line > sel.start.line ? sel.end.line : sel.end.line + 1;
    return { id: newId('att'), kind: 'selection' as const, name: `${vscode.workspace.asRelativePath(doc.uri, false)}:${sel.start.line + 1}-${endLine}`, mime: 'text/plain', path: doc.uri.fsPath, text: doc.getText(sel), range: { startLine: sel.start.line + 1, endLine } };
  };

  // "Awake · 3 agents" while the computer is kept from sleeping; clicking it opens the chat.
  const awakeItem = vscode.window.createStatusBarItem('openhub.keepAwake', vscode.StatusBarAlignment.Right, 89);
  awakeItem.name = 'OpenHub: keep awake';
  awakeItem.command = 'opencodeHub.focus';
  context.subscriptions.push(awakeItem);

  // `ref` (above) is set once the controller exists; terminal and debugger events before that have nowhere to go.
  // The last few commands of each terminal, from VS Code's shell integration, for "Terminal output" in the + menu.
  const terminalRuns = new TerminalRuns<vscode.Terminal>();
  const reading = new Map<vscode.TerminalShellExecution, Promise<void>>();
  context.subscriptions.push(
    vscode.window.onDidStartTerminalShellExecution((e) => {
      terminalRuns.start(e.terminal, e.execution, { terminal: e.terminal.name, command: e.execution.commandLine.value, cwd: e.execution.cwd?.fsPath });
      // The output is only there for a reader that starts with the command.
      const exec = e.execution;
      reading.set(
        exec,
        (async () => {
          try {
            for await (const chunk of exec.read()) terminalRuns.data(exec, chunk);
          } catch {
            /* the terminal went away */
          }
        })(),
      );
    }),
    vscode.window.onDidEndTerminalShellExecution(async (e) => {
      const r = reading.get(e.execution);
      reading.delete(e.execution);
      // The last output may arrive just after the end is reported.
      if (r) await Promise.race([r, new Promise((done) => setTimeout(done, 1000))]);
      terminalRuns.end(e.execution, { exitCode: e.exitCode, command: e.execution.commandLine.value });
      // A failing test run: the chat offers to fix it (see `Workflow.terminalRunEnded`).
      const run = terminalRuns.of(e.terminal).at(-1);
      if (run) ref.controller?.workflow.terminalRunEnded(run);
    }),
    vscode.window.onDidCloseTerminal((t) => terminalRuns.closed(t)),
  );

  // The debugger: why each thread stopped (the adapter's "stopped" event), and where it is paused, for "Debug session" in the + menu.
  const pausedReasons = new Map<string, string>();
  const showPaused = async () => {
    const item = vscode.debug.activeStackItem;
    if (!item) return ref.controller?.workflow.setDebug(undefined);
    try {
      const res = (await item.session.customRequest('stackTrace', { threadId: item.threadId, startFrame: 0, levels: 20 })) as { stackFrames?: { id: number; line: number; source?: { path?: string; name?: string } }[] };
      const frames = res.stackFrames ?? [];
      const frame = (item instanceof vscode.DebugStackFrame ? frames.find((f) => f.id === item.frameId) : undefined) ?? frames[0];
      const file = frame?.source?.path ?? frame?.source?.name;
      ref.controller?.workflow.setDebug(frame && file ? { file: path.basename(file), line: frame.line } : undefined);
    } catch {
      // A thread that runs again cannot be asked for its stack.
      ref.controller?.workflow.setDebug(undefined);
    }
  };
  context.subscriptions.push(
    vscode.debug.registerDebugAdapterTrackerFactory('*', {
      createDebugAdapterTracker: (session) => ({
        onDidSendMessage: (m: { type?: string; event?: string; body?: { threadId?: number; reason?: string; allThreadsContinued?: boolean } }) => {
          if (m.type !== 'event') return;
          if (m.event === 'stopped' && m.body?.reason) pausedReasons.set(`${session.id}|${m.body.threadId ?? 0}`, m.body.reason);
          if (m.event === 'continued' && vscode.debug.activeDebugSession?.id === session.id) void showPaused();
        },
      }),
    }),
    vscode.debug.onDidChangeActiveStackItem(() => void showPaused()),
    vscode.debug.onDidTerminateDebugSession((session) => {
      for (const k of [...pausedReasons.keys()]) if (k.startsWith(`${session.id}|`)) pausedReasons.delete(k);
      if (!vscode.debug.activeDebugSession) ref.controller?.workflow.setDebug(undefined);
    }),
  );

  // Review changes: diffs in the editor, Keep / Undo in its title bar, a status bar item.
  const review = new ReviewSurfaces();
  context.subscriptions.push(review);

  const host: ControllerHost = {
    log,
    post: (m) => view.post(m),
    state: projectState,
    safety,
    storageDir: engineContext.storageDir,
    secrets: engineContext.secrets,
    config: engineContext.config,
    updateConfig,
    workspaceTrusted: () => vscode.workspace.isTrusted,
    cwd,
    info: (m) => void vscode.window.showInformationMessage(m),
    error: (m) => void vscode.window.showErrorMessage(m),
    pick: async <T>(items: PickItem<T>[], options: { title: string; placeholder?: string }) => {
      const picked = await vscode.window.showQuickPick(
        items.map((i) => ({ label: i.label, description: i.description, detail: i.detail, item: i })),
        { title: options.title, placeHolder: options.placeholder, matchOnDescription: true, matchOnDetail: true },
      );
      return picked?.item.value;
    },
    input: (o) => Promise.resolve(vscode.window.showInputBox({ title: o.title, prompt: o.prompt, value: o.value, password: o.password, placeHolder: o.placeholder, ignoreFocusOut: true })),
    confirm: async (message, action) => (await vscode.window.showWarningMessage(message, { modal: true }, action)) === action,
    pickFiles: async (options) =>
      ((await vscode.window.showOpenDialog({ canSelectMany: options?.many ?? true, canSelectFolders: false, defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri, openLabel: 'Attach', title: options?.title, filters: options?.filters })) ?? []).map((u) => u.fsPath),
    findFiles: async (query, limit) => {
      const clean = query.replace(/[[\]{}*?]/g, '');
      const glob = clean ? `**/*${clean.split('').join('*')}*` : '**/*';
      const found = await vscode.workspace.findFiles(glob, '**/{node_modules,.git,dist,out,build,.venv,__pycache__}/**', 200);
      const q = clean.toLowerCase();
      return found
        .map((u) => ({ path: u.fsPath, relative: vscode.workspace.asRelativePath(u, false) }))
        .sort((a, b) => score(a.relative, q) - score(b.relative, q) || a.relative.length - b.relative.length)
        .slice(0, limit);
    },
    openFolder: async (directory, then) => {
      // Kept for the window that opens next: the extension starts again there and asks for it.
      await context.globalState.update(PENDING_SESSION, then ? { ...then, directory, at: Date.now() } : undefined);
      // In a remote window (WSL, SSH, a container) the folder is on that machine, not on this one.
      const here = vscode.workspace.workspaceFolders?.[0]?.uri;
      const uri = here && here.scheme !== 'file' ? here.with({ path: directory.replace(/\\/g, '/') }) : vscode.Uri.file(directory);
      await vscode.commands.executeCommand('vscode.openFolder', uri, { forceNewWindow: false });
    },
    takePendingSession: () => {
      const pending = context.globalState.get<{ engine: EngineId; sessionId: string; directory: string; at: number }>(PENDING_SESSION);
      const folder = cwd();
      if (!pending || !folder) return undefined;
      const same = (a: string, b: string) => a.replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase() === b.replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase();
      // Only in the folder it was meant for, and only right after it was asked for.
      if (!same(pending.directory, folder) || Date.now() - pending.at > 10 * 60_000) return undefined;
      void context.globalState.update(PENDING_SESSION, undefined);
      return { engine: pending.engine, sessionId: pending.sessionId };
    },
    openFile: async (file, how) => {
      const resolve = (f: string) => (path.isAbsolute(f) ? f : path.join(cwd() ?? '', f));
      // "src/a.ts:57" or "src/a.ts#L57": that line, unless a file is really called so.
      const target = fileTarget(file);
      const whole = resolve(file);
      const line = target.line && !existsSync(whole) ? target : undefined;
      const uri = vscode.Uri.file(line ? resolve(target.path) : whole);
      const at = line?.line ? new vscode.Range(line.line - 1, (line.column ?? 1) - 1, line.line - 1, (line.column ?? 1) - 1) : undefined;
      // Here: a tab of its own in the editor in front. To the side: next to it, in the tab the next link reuses. Preview: in front, in that reused tab.
      const options: vscode.TextDocumentShowOptions = how === 'side' ? { viewColumn: vscode.ViewColumn.Beside, preview: true } : how === 'here' ? { viewColumn: vscode.ViewColumn.Active, preview: false } : { preview: true };
      await vscode.window.showTextDocument(uri, { ...options, ...(at ? { selection: at } : {}) });
    },
    openExternal: async (url) => void (await vscode.env.openExternal(vscode.Uri.parse(url))),
    copy: async (text) => vscode.env.clipboard.writeText(text),
    readClipboard: async () => vscode.env.clipboard.readText(),
    globalState: context.globalState,
    insertIntoEditor: async (text) => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        void vscode.window.showWarningMessage('Open a file to insert the code into.');
        return;
      }
      await editor.edit((b) => b.replace(editor.selection, text));
    },
    saveText: async (name, content) => {
      const lower = name.toLowerCase();
      const filters: Record<string, string[]> = lower.endsWith('.html') ? { HTML: ['html'] } : lower.endsWith('.csv') ? { CSV: ['csv'] } : { Markdown: ['md'] };
      const uri = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(path.join(cwd() ?? '', name)), filters });
      if (!uri) return;
      await vscode.workspace.fs.writeFile(uri, Buffer.from(content, 'utf8'));
      await vscode.window.showTextDocument(uri);
    },
    openText: async (content) => {
      const doc = await vscode.workspace.openTextDocument({ content });
      await vscode.window.showTextDocument(doc, { preview: true });
    },
    openSettings: async (query, scope) => void (await vscode.commands.executeCommand(scope === 'workspace' ? 'workbench.action.openWorkspaceSettings' : 'workbench.action.openSettings', scope === 'workspace' ? { query } : query)),
    editorSetting: (key) => {
      const at = key.lastIndexOf('.');
      return vscode.workspace.getConfiguration(key.slice(0, at)).get(key.slice(at + 1));
    },
    settingScope: (key) => {
      const i = cfg().inspect(key);
      return i?.workspaceFolderValue !== undefined || i?.workspaceValue !== undefined ? 'workspace' : 'global';
    },
    runInTerminal: (name, command) => {
      const terminal = vscode.window.createTerminal({ name, cwd: cwd() });
      terminal.show();
      terminal.sendText(command);
    },
    shellPath: () => vscode.env.shell || undefined,
    awakeStatus: (text, tooltip) => {
      if (!text) return awakeItem.hide();
      awakeItem.text = `$(eye) ${text}`;
      awakeItem.tooltip = tooltip;
      awakeItem.show();
    },
    focusView: async () => {
      if (view.panelOnly) view.revealPanel();
      else await vscode.commands.executeCommand(`${ChatViewProvider.viewId}.focus`);
    },
    moveView: async (to) => {
      if (to === 'editor') return view.openPanel();
      // View containers contributed by an extension get a command named after their id.
      const destination = to === 'right' ? CONTAINER_RIGHT : CONTAINER_LEFT;
      if (!(await vscode.commands.getCommands(true)).includes(destination)) {
        // Older VS Code cannot contribute a secondary side bar container: let the user pick the place.
        await vscode.commands.executeCommand(`${ChatViewProvider.viewId}.focus`);
        await vscode.commands.executeCommand('workbench.action.moveFocusedView');
        void vscode.window.showInformationMessage('Choose "New Secondary Side Bar Entry" to dock the chat on the right. You can also drag the chat icon there.');
        return;
      }
      await vscode.commands.executeCommand('vscode.moveViews', { viewIds: [ChatViewProvider.viewId], destinationId: destination });
      await vscode.commands.executeCommand(`${ChatViewProvider.viewId}.focus`);
    },
    environment: () => ({
      extensionVersion: String((context.extension.packageJSON as { version?: string }).version ?? 'unknown'),
      editor: `${vscode.env.appName} ${vscode.version}`,
      ui: vscode.env.uiKind === vscode.UIKind.Web ? 'web' : 'desktop',
      remote: vscode.env.remoteName,
      platform: process.platform,
      arch: process.arch,
      osRelease: os.release(),
    }),
    activeFileAttachment: () => {
      const editor = activeEditor();
      if (!editor) return undefined;
      if (!editor.selection.isEmpty) return selectionAttachmentOf(editor);
      return { id: '', kind: 'file' as const, name: vscode.workspace.asRelativePath(editor.document.uri, false), mime: 'text/plain', path: editor.document.uri.fsPath };
    },
    repository: () => {
      const pkg = context.extension.packageJSON as { repository?: string | { url?: string } };
      return repoSlug(typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url);
    },
    presence: () => ({ visible: view.visible, focused: vscode.window.state.focused }),
    showAttention: (items, waiting) => surfaces.show(items, waiting),
    alert: (a) => surfaces.alert(a),
    openDiff: (left, right, title) => review.openDiff(left, right, title),
    deleteFile: (file) => review.deleteFile(file),
    reviewStatus: (text) => review.reviewStatus(text),
    terminalOutput: () => {
      const terminal = vscode.window.activeTerminal;
      if (!terminal) return { problem: 'No terminal is open. Run the command in VS Code\'s terminal, then add its output.' };
      const done = terminalRuns.of(terminal);
      if (done.length) return { run: done[done.length - 1] };
      const running = terminalRuns.running(terminal);
      if (running) return { problem: `"${running.command}" is still running in the terminal "${terminal.name}". Add its output once it has finished.` };
      if (!terminal.shellIntegration) return { problem: `VS Code's shell integration is not active in the terminal "${terminal.name}", so OpenHub cannot see its commands. Turn on terminal.integrated.shellIntegration.enabled, open a new terminal and run the command again.` };
      return { problem: `No command has finished in the terminal "${terminal.name}" since OpenHub started. Run it again, then add its output.` };
    },
    terminalSelection: async () => {
      const terminal = vscode.window.activeTerminal;
      if (!terminal) return { problem: 'No terminal is open.' };
      // Newer VS Code has the selection on the terminal; older ones copy it through the clipboard, which is put back.
      const own = (terminal as { selection?: string }).selection;
      if (typeof own === 'string') return { text: own, terminal: terminal.name };
      const saved = await vscode.env.clipboard.readText();
      await vscode.env.clipboard.writeText('');
      await vscode.commands.executeCommand('workbench.action.terminal.copySelection');
      const text = await vscode.env.clipboard.readText();
      await vscode.env.clipboard.writeText(saved);
      return text ? { text, terminal: terminal.name } : { problem: `Nothing is selected in the terminal "${terminal.name}". Select some text there first.` };
    },
    githubToken: async (create) => {
      const session = await vscode.authentication.getSession('github', ['repo'], create ? { createIfNone: true } : { silent: true });
      return session?.accessToken;
    },
    openWindow: async (directory) => {
      const here = vscode.workspace.workspaceFolders?.[0]?.uri;
      const uri = here && here.scheme !== 'file' ? here.with({ path: directory.replace(/\\/g, '/') }) : vscode.Uri.file(directory);
      await vscode.commands.executeCommand('vscode.openFolder', uri, { forceNewWindow: true });
    },
    openChanges: (title, files) => review.openChanges(title, files),
    showCompare: (run, reveal) => compareTab.show(run, reveal),
    openPlan: async (title) => view.openPlan(title),
    debugSnapshot: async () => {
      const session = vscode.debug.activeDebugSession;
      const item = vscode.debug.activeStackItem;
      if (!session) return { problem: 'No debug session is running. Start debugging (F5) and pause at a breakpoint first.' };
      if (!item || item.session.id !== session.id) return { problem: `"${session.name}" is running, not paused. Pause it or stop at a breakpoint, then add it.` };
      const frameId = item instanceof vscode.DebugStackFrame ? item.frameId : undefined;
      const threads = ((await Promise.resolve(session.customRequest('threads')).catch(() => undefined)) as { threads?: { id: number; name: string }[] } | undefined)?.threads ?? [];
      const reason = pausedReasons.get(`${session.id}|${item.threadId}`);
      const snapshot = await collectDebugSnapshot(
        (command, args) => Promise.resolve(session.customRequest(command, args)),
        { session: session.name, type: session.type, threadId: item.threadId, frameId, reason, thread: threads.find((t) => t.id === item.threadId)?.name },
        async (file) => {
          try {
            return Buffer.from(await vscode.workspace.fs.readFile(vscode.Uri.file(file))).toString('utf8');
          } catch {
            return undefined;
          }
        },
      );
      return { snapshot };
    },
    agentSystem: {
      home: os.homedir(),
      platform: process.platform,
      env: process.env,
      // The one request agent setup makes, on the user's click: GitHub's archive of a pinned commit.
      fetchArchive: (repo, commit, signal) => downloadArchive(repo, commit, signal),
      reveal: async (folder) => {
        await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(folder));
      },
      copilot: async () => (vscode.lm?.selectChatModels ? (await vscode.lm.selectChatModels({ vendor: 'copilot' })).length > 0 : false),
    },
    voice: {
      // By running its status command, not by listing commands: see `addonAnswers`. In a remote window the
      // add-on runs on the user's own computer, where `extensions.getExtension` from this side does not see it.
      available: () => addonAnswers(() => vscode.commands.executeCommand(VOICE_COMMANDS.status)),
      call: async <T extends object>(command: keyof typeof VOICE_COMMANDS, arg?: unknown): Promise<VoiceResult<T>> => {
        try {
          const answer = await vscode.commands.executeCommand<unknown>(VOICE_COMMANDS[command], ...(arg === undefined ? [] : [arg]));
          if (!answer || typeof answer !== 'object') return { ok: false, error: { code: 'internal', message: 'OpenHub Voice gave no answer.' } };
          return ('ok' in answer ? answer : { ok: true, ...answer }) as VoiceResult<T>;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return { ok: false, error: { code: isMissingCommand(message) ? NO_ADDON : 'internal', message } };
        }
      },
      // Only ever after the user clicked Install in the chat: OpenHub never depends on it or installs it otherwise.
      install: async () => void (await vscode.commands.executeCommand('workbench.extensions.installExtension', VOICE_EXTENSION_ID)),
      uninstall: async () => void (await vscode.commands.executeCommand('workbench.extensions.uninstallExtension', VOICE_EXTENSION_ID)),
      languages: () => ({ speech: vscode.workspace.getConfiguration('accessibility.voice').get<string>('speechLanguage'), display: vscode.env.language }),
      openKeybindings: async (query) => void (await vscode.commands.executeCommand('workbench.action.openGlobalKeybindings', query)),
    },
    budgetAlert: (text) => {
      void vscode.window.showWarningMessage(`OpenHub: ${text}`, 'Open usage').then(async (picked) => {
        if (picked !== 'Open usage') return;
        await host.focusView();
        ref.controller?.showPanel('usage');
      });
    },
  };
  // The side-by-side tab of a comparison; its buttons go to the controller like the chat's.
  const compareTab = new CompareTab(context.extensionUri, (msg) => void controller.handleMessage(msg).catch((err) => log.error(`Failed to handle ${msg?.type}: ${String(err)}`)));
  context.subscriptions.push(compareTab);
  const surfaces = new AttentionSurfaces(view, log, async (engine, sessionId) => {
    await host.focusView();
    await controller.openAnySession(sessionId, engine);
  });
  context.subscriptions.push(surfaces);

  const controller = new ChatController(engines, ledger, host);
  ref.controller = controller;
  // Direct BYOK and Copilot call the saved-secrets tool in this process, with the same rules.
  mcp.setBuiltin({ server: VAULT_SERVER, active: () => controller.vault.size > 0, inactive: 'No secrets are saved in OpenHub any more.', tools: VAULT_TOOLS, call: (caller, tool, args, signal) => controller.vaultCall(caller, tool === 'openhub_saved_secrets' ? 'openhub_saved_secrets' : 'openhub_request', args, signal) });
  mcp.setBuiltin({ server: SKILLS_SERVER, active: () => skillLoader.any, inactive: 'No skills are installed any more.', tools: skillLoader.tools, call: (_caller, _tool, args) => skillLoader.call(args) });
  if (controller.vault.size > 0) void vaultBridge.start().catch(() => undefined);
  context.subscriptions.push(controller.vault.onDidChange(() => controller.vault.size > 0 && void vaultBridge.start().catch(() => undefined)));
  view.controller = controller;

  // The open file, offered in the chat as a one-click chip (like Copilot's "current file").
  let fileTimer: ReturnType<typeof setTimeout> | undefined;
  const pushActiveFile = () => {
    if (fileTimer) clearTimeout(fileTimer);
    fileTimer = setTimeout(() => {
      const editor = activeEditor();
      if (isFileEditor(vscode.window.activeTextEditor)) lastEditor = vscode.window.activeTextEditor;
      if (!editor) return controller.setActiveFile(undefined);
      const sel = editor.selection;
      const endLine = sel.end.character === 0 && sel.end.line > sel.start.line ? sel.end.line : sel.end.line + 1;
      controller.setActiveFile({ path: editor.document.uri.fsPath, name: vscode.workspace.asRelativePath(editor.document.uri, false), selection: sel.isEmpty ? undefined : { startLine: sel.start.line + 1, endLine } });
    }, 120);
  };
  pushActiveFile();
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(pushActiveFile),
    vscode.window.onDidChangeVisibleTextEditors(pushActiveFile),
    vscode.window.onDidChangeTextEditorSelection(pushActiveFile),
    { dispose: () => fileTimer && clearTimeout(fileTimer) },
  );

  // Status bar: tokens of the current session.
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90);
  statusBar.command = 'opencodeHub.showUsage';
  const renderStatus = () => {
    if (!cfg().get('usage.statusBar', true)) return statusBar.hide();
    const s = controller.viewState;
    const u = s.sessionId ? ledger.sessionUsage(s.engine, s.sessionId)?.usage : undefined;
    const total = ledger.summary(0).total;
    statusBar.text = `$(pulse) ${compact(u ? usedTokens(u) : 0)} tok${u?.cost ? ` · $${u.cost.toFixed(2)}` : ''}`;
    statusBar.tooltip = new vscode.MarkdownString(
      `**OpenHub** — ${ENGINE_LABELS[s.engine]}\n\nThis session: ${u ? `${(u.input + u.cacheWrite).toLocaleString()} in · ${(u.output + u.reasoning).toLocaleString()} out · ${u.cacheRead.toLocaleString()} read from cache` : 'no usage yet'}\n\nAll sessions: ${usedTokens(total).toLocaleString()} tokens${total.cost ? ` · $${total.cost.toFixed(2)}` : ''} (cache reads not counted)\n\nClick for details.`,
    );
    statusBar.show();
  };
  renderStatus();
  let statusTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleStatus = () => {
    if (statusTimer) clearTimeout(statusTimer);
    statusTimer = setTimeout(renderStatus, 500);
  };
  context.subscriptions.push(statusBar, ledger.onDidChange(scheduleStatus), { dispose: () => statusTimer && clearTimeout(statusTimer) });
  for (const e of engines.values()) context.subscriptions.push(e.onEvent((ev) => (ev.type === 'session.status' || ev.type === 'engine.status') && scheduleStatus()));

  const selectionAttachment = () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.selection.isEmpty) return undefined;
    const doc = editor.document;
    const sel = editor.selection;
    const endLine = sel.end.character === 0 && sel.end.line > sel.start.line ? sel.end.line : sel.end.line + 1;
    const rel = vscode.workspace.asRelativePath(doc.uri, false);
    return {
      id: newId('att'),
      kind: 'selection' as const,
      name: `${rel}:${sel.start.line + 1}-${endLine}`,
      mime: 'text/plain',
      path: doc.uri.scheme === 'file' ? doc.uri.fsPath : undefined,
      text: doc.getText(sel),
      range: { startLine: sel.start.line + 1, endLine },
    };
  };

  /** A few lines around a problem, as an attachment the model can read. */
  const rangeAttachment = (doc: vscode.TextDocument, range: vscode.Range, padding = 3) => {
    const start = Math.max(0, range.start.line - padding);
    const end = Math.min(doc.lineCount - 1, range.end.line + padding);
    const rel = vscode.workspace.asRelativePath(doc.uri, false);
    return {
      id: newId('att'),
      kind: 'selection' as const,
      name: `${rel}:${start + 1}-${end + 1}`,
      mime: 'text/plain',
      path: doc.uri.scheme === 'file' ? doc.uri.fsPath : undefined,
      text: doc.getText(new vscode.Range(start, 0, end, doc.lineAt(end).text.length)),
      range: { startLine: start + 1, endLine: end + 1 },
    };
  };

  /** Attach code and ask about it in one step (editor context menu and the lightbulb). */
  const askAboutCode = async (attachment: ReturnType<typeof rangeAttachment> | undefined, prompt: string) => {
    if (!attachment) return void vscode.window.showInformationMessage('Select some code first.');
    await host.focusView();
    if (controller.viewState.activity !== 'idle') return void vscode.window.showInformationMessage('OpenHub is still working on the previous message. Stop it or wait, then try again.');
    controller.addAttachment(attachment);
    await controller.send(prompt);
  };

  const reg = (id: string, fn: (...args: never[]) => unknown) => context.subscriptions.push(vscode.commands.registerCommand(id, fn as (...args: unknown[]) => unknown));
  reg('opencodeHub.focus', async () => {
    await host.focusView();
    view.post({ type: 'focusInput' });
  });
  reg('opencodeHub.newSession', async () => {
    await host.focusView();
    await controller.newSession();
  });
  reg('opencodeHub.switchSession', () => controller.pickSession());
  reg('opencodeHub.selectEngine', () => controller.pickEngine());
  reg('opencodeHub.selectModel', () => controller.pickModel());
  reg('opencodeHub.signIn', () => controller.accountMenu());
  reg('opencodeHub.toggleAutoMode', () => controller.setApprovals(controller.viewState.approvals === 'auto' ? 'ask' : 'auto'));
  reg('opencodeHub.manageProviders', () => controller.manageProviders());
  reg('opencodeHub.showMcp', async () => {
    await host.focusView();
    controller.showPanel('mcp');
  });
  reg('opencodeHub.showUsage', async () => {
    await host.focusView();
    controller.showPanel('usage');
  });
  reg('opencodeHub.resetUsage', () => controller.resetUsage());
  reg('opencodeHub.toggleAvatar', () => controller.setAvatar({ enabled: !controller.viewState.avatar.enabled }));
  reg('opencodeHub.restartEngine', () => controller.restartEngine());
  reg('opencodeHub.showLogs', () => log.show());
  reg('opencodeHub.getStarted', () => vscode.commands.executeCommand('workbench.action.openWalkthrough', `${context.extension.id}#gettingStarted`, false));
  reg('opencodeHub.sendFeedback', async () => {
    await host.focusView();
    controller.showPanel('feedback');
  });
  reg('opencodeHub.doctor', async () => {
    await host.focusView();
    await controller.send('/doctor');
  });
  reg('opencodeHub.nextAttention', () => controller.nextAttention());
  reg('opencodeHub.manageSecrets', async () => {
    await host.focusView();
    controller.showPanel('secrets');
  });
  reg('opencodeHub.notificationSettings', async () => {
    await host.focusView();
    controller.showPanel('notifications');
  });
  reg('opencodeHub.protectedFiles', async () => {
    await host.focusView();
    controller.showPanel('protected');
  });
  reg('opencodeHub.abort', () => controller.abort());
  // Dictation: the shortcut (tap to start or stop, hold to talk), and what the OpenHub Voice add-on hears.
  reg('opencodeHub.dictate', async () => {
    if (!view.visible) await host.focusView();
    controller.dictateKey();
  });
  reg(VOICE_EVENT_COMMAND, (event: unknown) => controller.dictation.event(event));
  reg('opencodeHub.dictationSettings', async () => {
    await host.focusView();
    controller.showPanel('dictation');
  });
  context.subscriptions.push(vscode.extensions.onDidChange(() => void controller.dictation.check()));
  reg('opencodeHub.reviewChanges', async () => {
    await host.focusView();
    controller.showPanel('changes');
  });
  reg('opencodeHub.review.keep', () => controller.reviewAction('keep'));
  reg('opencodeHub.review.undo', () => controller.reviewAction('undo'));
  reg('opencodeHub.review.next', () => controller.reviewAction('next'));
  reg('opencodeHub.review.previous', () => controller.reviewAction('previous'));
  reg('opencodeHub.review.open', () => controller.reviewAction('open'));
  reg('opencodeHub.moveToRight', () => host.moveView('right'));
  reg('opencodeHub.moveToLeft', () => host.moveView('left'));
  reg('opencodeHub.openInEditor', () => host.moveView('editor'));
  reg('opencodeHub.zoomIn', () => controller.zoom(0.1));
  reg('opencodeHub.zoomOut', () => controller.zoom(-0.1));
  reg('opencodeHub.zoomReset', () => controller.setZoom(1));
  reg('opencodeHub.attachActiveFile', async (uri?: vscode.Uri) => {
    const target = uri ?? vscode.window.activeTextEditor?.document.uri;
    if (target?.scheme !== 'file') return;
    await host.focusView();
    await controller.addPaths([target.fsPath]);
  });
  reg('opencodeHub.attachSelection', async () => {
    const att = selectionAttachment();
    if (!att) return void vscode.window.showInformationMessage('Select some code first.');
    await host.focusView();
    controller.addAttachment(att);
    view.post({ type: 'focusInput' });
  });
  reg('opencodeHub.explainSelection', () => askAboutCode(selectionAttachment(), 'Explain the attached code: what it does, how it does it, and anything in it that looks risky or surprising.'));
  // "Fix with OpenHub" in the Testing view's right-click menu.
  reg('opencodeHub.fixTest', async (item?: vscode.TestItem, items?: vscode.TestItem[]) => {
    const picked = (Array.isArray(items) && items.length ? items : item ? [item] : []).filter((t): t is vscode.TestItem => !!t && typeof t.label === 'string');
    if (!picked.length) return void vscode.window.showInformationMessage('Right-click a test in the Testing view and choose Fix with OpenHub.');
    const info: TestItemInfo[] = picked.map((t) => {
      const parents: string[] = [];
      for (let p = t.parent; p; p = p.parent) parents.unshift(p.label);
      return { label: t.label, file: t.uri ? vscode.workspace.asRelativePath(t.uri, false) : undefined, line: t.range ? t.range.start.line + 1 : undefined, parents };
    });
    await host.focusView();
    controller.workflow.fixTests(info);
  });
  reg('opencodeHub.fixSelection', async (uri?: vscode.Uri, range?: vscode.Range, problem?: string) => {
    // From the lightbulb: a document, the range of the problem and its message. From the menu: the selection.
    if (uri instanceof vscode.Uri && range instanceof vscode.Range) {
      const doc = await vscode.workspace.openTextDocument(uri);
      return askAboutCode(rangeAttachment(doc, range), fixPrompt(vscode.workspace.asRelativePath(uri, false), range.start.line + 1, problem));
    }
    const editor = vscode.window.activeTextEditor;
    const att = selectionAttachment();
    if (!editor || !att) return void vscode.window.showInformationMessage('Select the code to fix first.');
    const problems = vscode.languages.getDiagnostics(editor.document.uri).filter((d) => d.range.intersection(editor.selection) && d.severity <= vscode.DiagnosticSeverity.Warning);
    return askAboutCode(att, fixPrompt(vscode.workspace.asRelativePath(editor.document.uri, false), editor.selection.start.line + 1, problems.map(describeProblem).join('\n') || undefined));
  });
  context.subscriptions.push(
    vscode.languages.registerCodeActionsProvider(
      { scheme: 'file' },
      {
        provideCodeActions: (doc, _range, ctx) => {
          if (!cfg().get('editor.quickFix', true) || !vscode.workspace.isTrusted) return [];
          return ctx.diagnostics
            .filter((d) => d.severity <= vscode.DiagnosticSeverity.Warning)
            .slice(0, 3)
            .map((d) => {
              const action = new vscode.CodeAction(`Fix with OpenHub: ${truncateLine(d.message, 60)}`, vscode.CodeActionKind.QuickFix);
              action.diagnostics = [d];
              action.command = { command: 'opencodeHub.fixSelection', title: 'Fix with OpenHub', arguments: [doc.uri, d.range, describeProblem(d)] };
              return action;
            });
        },
      },
      { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] },
    ),
  );
  reg('opencodeHub.attachFiles', async (uri?: vscode.Uri, uris?: vscode.Uri[]) => {
    const picked = (uris?.length ? uris : uri ? [uri] : []).filter((u) => u.scheme === 'file').map((u) => u.fsPath);
    await host.focusView();
    if (picked.length) await controller.addPaths(picked);
    else await controller.pickFiles();
  });

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewId, view, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.window.registerWebviewPanelSerializer(ChatViewProvider.panelType, view),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('git.addAICoAuthor')) controller.onGitConfigChanged();
      if (!e.affectsConfiguration(SECTION)) return;
      if (e.affectsConfiguration(`${SECTION}.git`)) controller.onGitConfigChanged();
      renderStatus();
      if (e.affectsConfiguration(`${SECTION}.mcp`)) void mcp.sync();
      if (e.affectsConfiguration(`${SECTION}.notifications`)) controller.onNotifyConfigChanged();
      if (e.affectsConfiguration(`${SECTION}.fileLinks`)) controller.onFileLinksConfigChanged();
      if (e.affectsConfiguration(`${SECTION}.secrets`)) controller.onSecretsConfigChanged();
      const providers = e.affectsConfiguration(`${SECTION}.providers`);
      if (providers || e.affectsConfiguration(`${SECTION}.avatar`) || e.affectsConfiguration(`${SECTION}.chat`) || e.affectsConfiguration(`${SECTION}.approvals`) || e.affectsConfiguration(`${SECTION}.keepAwake`) || e.affectsConfiguration(`${SECTION}.changes`)) controller.onConfigChanged(providers);
      if (e.affectsConfiguration(`${SECTION}.budget`)) controller.workflow.configChanged();
      if (e.affectsConfiguration(`${SECTION}.dictation`)) void controller.dictation.configChanged();
      if (['environment', 'protectedFiles', 'commandGuard', 'codex.sandbox'].some((k) => e.affectsConfiguration(`${SECTION}.${k}`))) controller.onGuardConfigChanged();
      if (e.affectsConfiguration(`${SECTION}.claudeCode.auth`) || e.affectsConfiguration(`${SECTION}.codex.auth`)) controller.onAuthConfigChanged();
      if (e.affectsConfiguration(`${SECTION}.claudeCode.models`) || e.affectsConfiguration(`${SECTION}.codex.models`)) controller.onModelsConfigChanged();
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => void controller.onTrustChanged()),
    // Back from the browser or a terminal: a sign-in may have happened there.
    vscode.window.onDidChangeWindowState((state) => {
      if (state.focused && view.visible) controller.onShown();
      // Installed or turned on in another window, or on the user's computer in a remote window.
      if (state.focused) void controller.dictation.check();
      controller.presenceChanged();
    }),
    {
      dispose: () => {
        controller.windowClosing();
        controller.dispose();
        void ledger.flush();
        void mcp.dispose();
        void shutdownEngines();
      },
    },
  );

  // Start in the background: activation must not wait for a CLI to boot.
  void controller.activate().catch((err) => log.error(`Activation failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`));
  activeEngines = engines;
  closing = () => controller.windowClosing();
  shutdown = undefined;
  return { controller, view, engines, ledger };
}

let activeEngines: Map<EngineId, Engine> | undefined;
/** Told first when VS Code closes or reloads, so replies still running are remembered as cut off. */
let closing: (() => void) | undefined;
let shutdown: Promise<void> | undefined;

/** Stop every engine once; local engines save running replies to disk first. */
function shutdownEngines(): Promise<void> {
  const list = activeEngines;
  shutdown ??= list ? Promise.all([...list.values()].map((e) => e.dispose().catch(() => undefined))).then(() => undefined) : Promise.resolve();
  return shutdown;
}

/** VS Code waits for this promise (a few seconds) on shutdown: running replies are saved to disk. */
export function deactivate(): Promise<void> {
  closing?.();
  return shutdownEngines();
}

function truncateLine(text: string, max: number): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1).trimEnd()}…` : one;
}

/** "ts(2322): Type 'string' is not assignable to type 'number'." */
function describeProblem(d: vscode.Diagnostic): string {
  const code = typeof d.code === 'object' ? d.code.value : d.code;
  const origin = [d.source, code !== undefined && code !== '' ? `(${code})` : ''].filter(Boolean).join('');
  return `${origin ? `${origin}: ` : ''}${truncateLine(d.message, 600)}`;
}

function fixPrompt(file: string, line: number, problem: string | undefined): string {
  return problem
    ? `Fix this problem in ${file}, around line ${line}:\n\n${problem}\n\nThe code is attached. Find the cause, change only what is needed, and say briefly what you changed.`
    : `Find and fix what is wrong in the attached code from ${file} (around line ${line}). Change only what is needed, and say briefly what you changed.`;
}

function score(relative: string, q: string): number {
  if (!q) return 0;
  const lower = relative.toLowerCase();
  const base = lower.split('/').pop() ?? lower;
  if (base === q) return 0;
  if (base.startsWith(q)) return 1;
  if (base.includes(q)) return 2;
  if (lower.includes(q)) return 3;
  return 4;
}

function compact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}
