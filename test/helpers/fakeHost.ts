import { readdirSync, readFileSync, rmSync } from 'node:fs';
import * as path from 'node:path';
import type { Attachment, EngineId } from '../../src/shared/types';
import type { TerminalRun } from '../../src/shared/context';
import type { HostToWebview, ViewState } from '../../src/shared/protocol';
import type { ControllerHost, PickItem } from '../../src/ui/controller';
import type { AgentSystem } from '../../src/ui/agentSetup';
import type { DiffSide } from '../../src/ui/changeTracker';
import type { CompareRun } from '../../src/shared/compare';
import type { DebugSnapshot } from '../../src/core/debugContext';
import { applyMessageEvent } from '../../src/shared/reducer';
import type { AttentionAlert, AttentionItem } from '../../src/shared/attention';
import { MemoryStore } from './context';
import { FakeVoice } from './fakeVoice';
import type { TestContext } from './context';

/**
 * In-memory ControllerHost. It also plays the role of the webview: it applies the
 * messages the controller posts, so tests can assert on exactly what the UI would show.
 */
export class FakeHost implements ControllerHost {
  state = new MemoryStore();
  posted: HostToWebview[] = [];
  view: ViewState | undefined;
  infos: string[] = [];
  errors: string[] = [];
  saved: { name: string; content: string }[] = [];
  copied: string[] = [];
  terminals: { name: string; command: string }[] = [];
  opened: string[] = [];
  trusted = true;
  /** Queued answers for pick()/input()/confirm(), consumed in order. */
  picks: ((items: PickItem<unknown>[]) => unknown)[] = [];
  inputs: (string | undefined)[] = [];
  confirms: boolean[] = [];
  filesToPick: string[] = [];
  files: { path: string; relative: string }[] = [];
  /** A pretend OpenHub Voice add-on: not installed unless a test installs it. */
  voice = new FakeVoice();
  /**
   * Agent setup's machine: a home inside the test's folder, and no network (a test that installs
   * sets `archives` to local `.tar.gz` files by `repo@commit`). Folders "revealed" are recorded.
   */
  archives = new Map<string, Uint8Array>();
  revealed: string[] = [];
  private system: AgentSystem | undefined;
  get agentSystem(): AgentSystem {
    const home = path.join(path.dirname(this.ctx.storageDir), 'home');
    this.system ??= {
      home,
      platform: process.platform,
      env: { PATH: process.env.PATH ?? '', HOME: home },
      fetchArchive: async (repo, commit) => {
        const a = this.archives.get(`${repo}@${commit}`);
        if (!a) throw new Error(`No archive for ${repo}@${commit} in this test (the tests make no requests).`);
        return a;
      },
      reveal: async (folder) => void this.revealed.push(folder),
      copilot: async () => false,
    };
    return this.system;
  }
  set agentSystem(v: AgentSystem) {
    this.system = v;
  }

  constructor(private readonly ctx: TestContext) {}

  /** The context's `Safety` when the test made one (`makeContext({ safety: true })`), shared with its engines. */
  get safety() {
    return this.ctx.safety;
  }

  get storageDir() {
    return this.ctx.storageDir;
  }

  get log() {
    return this.ctx.log;
  }
  get secrets() {
    return this.ctx.secrets;
  }
  config = <T>(key: string, fallback: T): T => this.ctx.config(key, fallback);
  updateConfig = async (key: string, value: unknown): Promise<void> => {
    this.ctx.settings[key] = value;
  };
  workspaceTrusted = () => this.trusted;
  cwd = () => this.ctx.cwd();

  post(message: HostToWebview): void {
    this.posted.push(message);
    if (message.type === 'state') this.view = message.state;
    else if (message.type === 'patch' && this.view) this.view = { ...this.view, ...message.patch };
    else if ((message.type === 'event' || message.type === 'events') && this.view?.sessionId) {
      let messages = this.view.messages;
      for (const event of message.type === 'event' ? [message.event] : message.events) messages = applyMessageEvent(messages, event, this.view.sessionId);
      this.view = { ...this.view, messages };
    }
  }

  info(m: string): void {
    this.infos.push(m);
  }
  error(m: string): void {
    this.errors.push(m);
  }
  async pick<T>(items: PickItem<T>[]): Promise<T | undefined> {
    const next = this.picks.shift();
    return next ? (next(items as PickItem<unknown>[]) as T | undefined) : undefined;
  }
  async input(): Promise<string | undefined> {
    return this.inputs.shift();
  }
  async confirm(): Promise<boolean> {
    return this.confirms.shift() ?? true;
  }
  /** The options of the last file picker. */
  pickOptions: { title?: string; filters?: Record<string, string[]>; many?: boolean } | undefined;
  async pickFiles(options?: { title?: string; filters?: Record<string, string[]>; many?: boolean }): Promise<string[]> {
    this.pickOptions = options;
    return this.filesToPick;
  }
  async findFiles(query: string, limit: number) {
    return this.files.filter((f) => f.relative.includes(query)).slice(0, limit);
  }
  /** Where each opened file was asked to open (`openFile`'s `how`), in order. */
  openedHow: (string | undefined)[] = [];
  async openFile(file: string, how?: string): Promise<void> {
    this.openedHow.push(how);
    this.opened.push(file);
  }
  /** Folders the controller asked to open, with the session each was opened for. */
  folders: { directory: string; then?: { engine: EngineId; sessionId: string } }[] = [];
  /** What a window opened for a session hands to its controller at start-up. */
  pendingSession: { engine: EngineId; sessionId: string } | undefined;
  async openFolder(directory: string, then?: { engine: EngineId; sessionId: string }): Promise<void> {
    this.folders.push({ directory, then });
  }
  takePendingSession(): { engine: EngineId; sessionId: string } | undefined {
    const p = this.pendingSession;
    this.pendingSession = undefined;
    return p;
  }
  async openExternal(url: string): Promise<void> {
    this.opened.push(url);
  }
  async copy(text: string): Promise<void> {
    this.copied.push(text);
  }
  async readClipboard(): Promise<string> {
    return this.copied.at(-1) ?? '';
  }
  async insertIntoEditor(): Promise<void> {}
  async saveText(name: string, content: string): Promise<void> {
    this.saved.push({ name, content });
  }
  readonly texts: string[] = [];
  async openText(content: string): Promise<void> {
    this.texts.push(content);
  }
  readonly settingsOpened: { query: string; scope?: 'workspace' }[] = [];
  async openSettings(query: string, scope?: 'workspace'): Promise<void> {
    this.settingsOpened.push({ query, scope });
  }
  /** Settings of VS Code itself (`git.addAICoAuthor`) as the tests set them. */
  readonly editorSettings: Record<string, unknown> = {};
  editorSetting(key: string): unknown {
    return this.editorSettings[key];
  }
  /** Settings the tests pretend are set for the workspace. */
  readonly workspaceSettings = new Set<string>();
  settingScope(key: string): 'workspace' | 'global' {
    return this.workspaceSettings.has(key) ? 'workspace' : 'global';
  }
  runInTerminal(name: string, command: string): void {
    this.terminals.push({ name, command });
  }
  shellPath(): string | undefined {
    return undefined;
  }
  /** What the keep-awake status bar item says; undefined while it is hidden. */
  awakeText: string | undefined;
  awakeStatus(text: string | undefined): void {
    this.awakeText = text;
  }
  /** No system tool in the tests: nothing is ever held. */
  awakePlatform(): undefined {
    return undefined;
  }
  async focusView(): Promise<void> {}
  moved: string[] = [];
  async moveView(to: 'left' | 'right' | 'editor'): Promise<void> {
    this.moved.push(to);
  }
  environment() {
    return { extensionVersion: '9.9.9', editor: 'Test Editor 1.0.0', ui: 'desktop', platform: 'linux', arch: 'x64', osRelease: '6.0.0-test' };
  }
  /** What the editor has open, for the current-file chip. */
  editorFile: Attachment | undefined;
  activeFileAttachment() {
    return this.editorFile;
  }
  repo: string | undefined = 'example/opencode-hub';
  repository() {
    return this.repo;
  }
  /** Whether the chat is on screen and the window focused (the tests change it). */
  shown = { visible: true, focused: true };
  presence() {
    return this.shown;
  }
  /** What the badges and the status bar last showed. */
  attentionShown: AttentionItem[] = [];
  /** Sessions whose turn only waits for background work: the editor tab's "· waiting". */
  waitingShown: AttentionItem[] = [];
  showAttention(items: AttentionItem[], waiting: AttentionItem[] = []) {
    this.attentionShown = items;
    this.waitingShown = waiting;
  }
  alerts: AttentionAlert[] = [];
  alert(a: AttentionAlert) {
    this.alerts.push(a);
  }
  /** Diffs the review opened, newest last. */
  diffs: { left: DiffSide; right: DiffSide; title: string }[] = [];
  async openDiff(left: DiffSide, right: DiffSide, title: string) {
    this.diffs.push({ left, right, title });
  }
  deleted: string[] = [];
  async deleteFile(absolute: string) {
    this.deleted.push(absolute);
    rmSync(absolute, { force: true });
  }
  /** The review's status bar line; undefined when no review is open. */
  reviewing: string | undefined;
  reviewStatus(text: string | undefined) {
    this.reviewing = text;
  }
  /** Folders opened in a new window (worktrees). */
  windows: string[] = [];
  async openWindow(directory: string) {
    this.windows.push(directory);
  }
  /** Multi-file diffs opened (a worktree's changes). */
  changeSets: { title: string; files: { left: DiffSide; right: DiffSide; label: string }[] }[] = [];
  async openChanges(title: string, files: { left: DiffSide; right: DiffSide; label: string }[]) {
    this.changeSets.push({ title, files });
  }
  /** What the side-by-side tab of a comparison was given, newest last. */
  compareTabs: { run: CompareRun; reveal: boolean }[] = [];
  showCompare(run: CompareRun, reveal: boolean) {
    this.compareTabs.push({ run, reveal });
  }
  /** `gh` for "Open PR": none in the tests unless a test sets one. */
  gh: string | null = null;
  gitPaths() {
    return { gh: this.gh };
  }

  /** The active terminal's last command, as shell integration would report it; `terminalProblem` when there is none. */
  terminalRun: TerminalRun | undefined;
  terminalProblem: string | undefined;
  terminalOutput() {
    return { run: this.terminalRun, problem: this.terminalProblem };
  }
  /** What is selected in the active terminal. */
  terminalSelected: { text?: string; terminal?: string; problem?: string } = {};
  async terminalSelection() {
    return this.terminalSelected;
  }
  /** VS Code's GitHub session: none unless a test sets one. `githubAsked` records each request (true: may sign in). */
  githubSession: string | undefined;
  githubAsked: boolean[] = [];
  async githubToken(create: boolean) {
    this.githubAsked.push(create);
    return this.githubSession;
  }
  /** Titles of the plan tabs opened, in order. */
  plansOpened: string[] = [];
  async openPlan(title: string) {
    this.plansOpened.push(title);
  }

  /** Wait until the mirrored view satisfies a predicate. */
  async until(pred: (v: ViewState) => boolean, timeoutMs = 60_000, what = 'condition'): Promise<ViewState> {
    const start = Date.now();
    for (;;) {
      if (this.view && pred(this.view)) return this.view;
      if (Date.now() - start > timeoutMs) {
        // What the engines logged last: without it a timeout in CI says nothing about its cause.
        console.error(`Timed out waiting for ${what}. Last engine log lines:\n${this.ctx.logs.slice(-80).join('\n')}\n${opencodeLogTail(this.ctx.env?.XDG_DATA_HOME)}`);
        throw new Error(`Timed out waiting for ${what}. activity=${this.view?.activity} messages=${this.view?.messages.length} notice=${this.view?.notice?.text}`);
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  /** What `debugSnapshot` answers (a paused debugger in the tests). */
  debug: { snapshot?: DebugSnapshot; problem?: string } = { problem: 'No debug session is running. Start debugging and pause first.' };
  async debugSnapshot(): Promise<{ snapshot?: DebugSnapshot; problem?: string }> {
    return this.debug;
  }
  budgetAlerts: string[] = [];
  budgetAlert(text: string): void {
    this.budgetAlerts.push(text);
  }

  pickByLabel(pattern: RegExp): void {
    this.picks.push((items) => {
      const hit = items.find((i) => pattern.test(i.label));
      if (!hit) throw new Error(`No pick item matches ${pattern}: ${items.map((i) => i.label).join(' | ')}`);
      return hit.value;
    });
  }
}

/** The end of the opencode server's own log, when the test gave it a data folder of its own. */
function opencodeLogTail(dataHome: string | undefined, lines = 80): string {
  if (!dataHome) return '';
  try {
    const dir = path.join(dataHome, 'opencode', 'log');
    const newest = readdirSync(dir).sort().at(-1);
    if (!newest) return '';
    return `Last lines of opencode's log (${newest}):\n${readFileSync(path.join(dir, newest), 'utf8').split('\n').slice(-lines).join('\n')}`;
  } catch {
    return '';
  }
}
