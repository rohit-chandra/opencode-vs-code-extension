import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { debugContext } from '../core/debugContext';
import { errorMessage } from '../core/engine';
import { newId } from '../core/ids';
import { runShell } from '../core/shell';
import type { ShellHandle } from '../core/shell';
import type { UsageLedger } from '../core/usageLedger';
import type { TerminalRun } from '../shared/context';
import { GOAL_DEFAULT_COST, GOAL_DEFAULT_ROUNDS, afterCheck, defaultCheck, goalSupported, goalUnsupportedReason, roundMessage } from '../shared/goal';
import type { GoalRun } from '../shared/goal';
import type { ViewState } from '../shared/protocol';
import { cleanOutput } from '../shared/shell';
import { billingKind, budgetSettings, monthKey, monthSpend, newWarnings, overBudget, spendCsv, warnedLevels } from '../shared/spend';
import type { BillingKind, BudgetSettings, BudgetWarning, MonthSpend } from '../shared/spend';
import { failedCount, fixPrompt, summarizeTestRun, testItemsContext, testRunContext, testRunner } from '../shared/testRuns';
import type { TestItemInfo } from '../shared/testRuns';
import type { Attachment, EngineId } from '../shared/types';
import { ENGINE_LABELS } from '../shared/types';
import type { WorkflowAction, WorkflowState } from '../shared/workflow';
import type { ControllerHost } from './controller';

/** What the workflow features need from the chat controller. */
export interface WorkflowHost {
  host: ControllerHost;
  ledger: UsageLedger;
  state(): Readonly<ViewState>;
  set(patch: Partial<WorkflowState>): void;
  addAttachment(attachment: Attachment): void;
  notify(level: 'info' | 'warn' | 'error', text: string): void;
  insertText(text: string): void;
  focusInput(): void;
  /** Send through the chat's normal path (the same checks as the Send button); returns why it was not sent. */
  send(text: string): Promise<{ level: 'warn' | 'error'; text: string } | undefined>;
  abort(): Promise<void>;
  openUsage(): void;
  /** The folder a session works in (its worktree, or the project folder). */
  folderOf(engine: EngineId, sessionId: string | undefined): string | undefined;
}

/** Where the budget levels already warned about this month are kept (VS Code's storage for this folder). */
const WARNED_KEY = 'budget.warned';
/** A failing terminal run older than this is not offered with a test from the Testing view. */
const RECENT_RUN_MS = 30 * 60_000;

/**
 * Monthly spend and the budget, the paused debugger and failing tests as context, and goal
 * mode, for `ChatController` (owned as `controller.workflow`). Everything sent to a model goes
 * through `WorkflowHost.send` or becomes an attachment of the user's next message, so it takes
 * the same path, and the same checks, as what the user types.
 */
export class Workflow {
  private disposed = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Sign-in facts seen for engines and providers, so a reply of a session in the background is billed right too. */
  private signIns = new Map<string, string>();
  private apiKey = new Map<EngineId, boolean>();
  /** A warning waiting for the reply in progress to end. */
  private pendingWarning: BudgetWarning | undefined;
  /** The latest failing test run seen in a terminal. */
  private lastRun: TerminalRun | undefined;
  private goals = new Map<string, GoalRun>();
  /** Sessions in which the user allowed a goal's check command to run. */
  private allowed = new Set<string>();
  private check: { goal: string; handle: ShellHandle } | undefined;
  /** The tests shorten it. */
  spendDebounceMs = 400;

  constructor(private readonly c: WorkflowHost) {
    c.ledger.billingOf = (engine, providerId) => this.billingOf(engine, providerId);
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    this.check?.handle.stop();
  }

  /** The workflow part of the first view state. */
  initial(): WorkflowState {
    return {
      budget: this.budget(),
      spend: undefined,
      budgetCard: undefined,
      debug: undefined,
      lastTests: undefined,
      testCard: undefined,
      goal: undefined,
      goalDefaults: { check: '', maxRounds: GOAL_DEFAULT_ROUNDS, maxCost: GOAL_DEFAULT_COST },
    };
  }

  async handle(action: WorkflowAction): Promise<void> {
    switch (action.kind) {
      case 'spendRefresh':
        return this.refreshSpend();
      case 'budgetSave':
        await this.c.host.updateConfig('budget.monthly', Math.max(0, Number(action.monthly) || 0));
        await this.c.host.updateConfig('budget.warnAt', action.warnAt);
        await this.c.host.updateConfig('budget.countSubscriptions', action.countSubscriptions);
        await this.c.host.updateConfig('budget.askAtLimit', action.askAtLimit);
        this.c.set({ budget: this.budget() });
        return this.refreshSpend(true);
      case 'budgetProviders':
        return this.c.host.openSettings('opencodeHub.budget.perProvider');
      case 'budgetDismiss':
        return this.c.set({ budgetCard: undefined });
      case 'spendExport': {
        const months = this.c.ledger.months();
        if (!months.some((m) => m.rows.length)) return this.c.notify('info', 'Nothing to export yet: no replies have been counted.');
        return this.c.host.saveText(`openhub-usage-${monthKey(Date.now())}.csv`, spendCsv(months));
      }
      case 'addDebug':
        return this.addDebug();
      case 'addTests':
        if (!this.lastRun) return this.c.notify('info', "No failing test run yet. Run your tests in VS Code's terminal (with shell integration on) and they show up here.");
        return this.addRun(this.lastRun);
      case 'testCardFix':
        this.c.set({ testCard: undefined });
        if (!this.lastRun) return;
        this.addRun(this.lastRun);
        this.c.insertText(fixPrompt(this.c.state().engine));
        return this.c.focusInput();
      case 'testCardDismiss':
        return this.c.set({ testCard: undefined });
      case 'goalPrepare':
        return this.refreshGoalDefaults();
      case 'goalStart':
        return this.startGoal(action);
      case 'goalStop':
        return this.stopGoal('You stopped the goal.');
      case 'goalDismiss': {
        const g = this.openGoal();
        if (g && g.status !== 'running') this.goals.delete(g.id);
        return this.showGoal();
      }
    }
  }

  /* ------------------------------------------------------------ spend */

  private budget(): BudgetSettings {
    const h = this.c.host;
    return budgetSettings({
      monthly: h.config<unknown>('budget.monthly', 0),
      warnAt: h.config<unknown>('budget.warnAt', [70, 85]),
      countSubscriptions: h.config<unknown>('budget.countSubscriptions', false),
      askAtLimit: h.config<unknown>('budget.askAtLimit', true),
      perProvider: h.config<unknown>('budget.perProvider', {}),
    });
  }

  billingOf(engine: EngineId, providerId: string): BillingKind {
    const s = this.c.state();
    if (s.engine === engine) {
      const p = s.providers.find((x) => x.id === providerId);
      if (p?.signIn) this.signIns.set(`${engine}|${providerId}`, p.signIn);
      if (s.auth?.engine === engine) this.apiKey.set(engine, (s.auth.billing ?? s.auth.mode) === 'apiKey');
    }
    return billingKind(engine, providerId, { signIn: this.signIns.get(`${engine}|${providerId}`), apiKeyBilling: this.apiKey.get(engine) });
  }

  private spendNow(): MonthSpend {
    const s = this.c.state();
    const names = Object.fromEntries(s.providers.map((p) => [p.id, p.name]));
    return monthSpend(this.c.ledger.month(), this.budget(), Date.now(), names);
  }

  /** The ledger changed: the Month view follows, and a threshold may have been crossed. */
  usageChanged(): void {
    if (this.disposed) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.refreshSpend(true), this.spendDebounceMs);
  }

  configChanged(): void {
    this.c.set({ budget: this.budget() });
    this.refreshSpend(true);
  }

  private refreshSpend(check = false): void {
    if (this.disposed) return;
    const spend = this.spendNow();
    this.c.set({ spend, budget: this.budget() });
    if (check) this.checkBudget(spend);
  }

  private warned(month: string): string[] {
    const saved = this.c.host.state.get<{ month: string; levels: string[] }>(WARNED_KEY);
    return saved?.month === month ? saved.levels : [];
  }

  private checkBudget(spend: MonthSpend): void {
    const warnings = newWarnings(spend, this.warned(spend.month));
    if (!warnings.length) return;
    const w = warnings[0];
    const levels = [...new Set([...this.warned(spend.month), ...warnings.flatMap((x) => warnedLevels(spend, x))])];
    void this.c.host.state.update(WARNED_KEY, { month: spend.month, levels });
    const text = warnings.map((x) => x.text).join(' ');
    const warning = { ...w, text };
    // Under the next reply: while one is being written, it waits for its end.
    if (this.c.state().activity !== 'idle') this.pendingWarning = warning;
    else this.showWarning(warning);
  }

  private showWarning(w: BudgetWarning): void {
    this.c.set({ budgetCard: w });
    if (!this.c.host.presence().visible) this.c.host.budgetAlert(w.text);
  }

  /** Before a message is sent: over the budget with `askAtLimit` on, the user is asked. False: do not send. */
  async budgetGate(): Promise<boolean> {
    const budget = this.budget();
    if (!budget.askAtLimit || (!budget.monthly && !Object.keys(budget.perProvider).length)) return true;
    const question = overBudget(this.spendNow());
    if (!question) return true;
    return this.c.host.confirm(question, 'Send anyway');
  }

  /* --------------------------------------------------------- debugger */

  /** The debugger stopped somewhere, or (undefined) runs again or ended. */
  setDebug(at: { file: string; line: number } | undefined): void {
    const now = this.c.state().workflow?.debug;
    if (now?.file === at?.file && now?.line === at?.line) return;
    this.c.set({ debug: at });
  }

  private async addDebug(): Promise<void> {
    const res = await this.c.host.debugSnapshot().catch((err: unknown) => ({ problem: `Could not read the debug session: ${errorMessage(err)}`, snapshot: undefined }));
    if (!res.snapshot) return this.c.notify('info', res.problem ?? 'Start debugging and pause first (a breakpoint, or Pause).');
    const root = this.c.host.cwd();
    const rel = (f: string) => (root && path.isAbsolute(f) && !path.relative(root, f).startsWith('..') ? path.relative(root, f) : f);
    const ctx = debugContext(res.snapshot, rel);
    const top = res.snapshot.frames[0];
    const name = `Debug: ${top ? `${top.file ? path.basename(top.file) : '?'}:${top.line}` : res.snapshot.session}`;
    if (this.c.state().attachments.some((a) => a.context === 'debug' && a.text === ctx.text)) return;
    this.c.addAttachment({ id: newId('att'), kind: 'selection', context: 'debug', name, label: ctx.label, mime: 'text/plain', text: ctx.text, size: ctx.text.length });
    this.c.focusInput();
  }

  /* ------------------------------------------------------------ tests */

  /** A command ended in one of VS Code's terminals. A failing test run gets a card and the + menu item. */
  terminalRunEnded(run: TerminalRun): void {
    if (run.exitCode === undefined || run.exitCode === 0 || !testRunner(run.command)) return;
    this.lastRun = run;
    const summary = summarizeTestRun(run);
    const patch: Partial<WorkflowState> = { lastTests: { label: summary.chip, at: run.endedAt } };
    if (this.c.host.config('tests.offerFix', true) && this.c.host.presence().visible && this.c.host.workspaceTrusted()) patch.testCard = { id: newId('tests'), headline: summary.headline, runner: summary.runner };
    this.c.set(patch);
  }

  private addRun(run: TerminalRun): void {
    const ctx = testRunContext(run);
    if (this.c.state().attachments.some((a) => a.context === 'tests' && a.text === ctx.text)) return;
    this.c.addAttachment({ id: newId('att'), kind: 'selection', context: 'tests', name: `Tests: ${run.command}`, label: ctx.label, mime: 'text/plain', text: ctx.text, size: ctx.text.length });
  }

  /** "Fix with OpenHub" in the Testing view: the tests picked, and the last failing run when it is recent. */
  fixTests(items: TestItemInfo[]): void {
    if (!items.length) return;
    const run = this.lastRun && Date.now() - this.lastRun.endedAt < RECENT_RUN_MS ? this.lastRun : undefined;
    const ctx = testItemsContext(items, run);
    this.c.addAttachment({ id: newId('att'), kind: 'selection', context: 'tests', name: `Test: ${items[0].label}`, label: ctx.label, mime: 'text/plain', text: ctx.text, size: ctx.text.length });
    this.c.insertText(fixPrompt(this.c.state().engine, items.length === 1));
    this.c.focusInput();
  }

  /* ------------------------------------------------------------- goal */

  /** The project's suggested check command, read when `/goal` is about to be used. */
  async refreshGoalDefaults(): Promise<void> {
    const root = this.c.host.cwd();
    const pkg = root ? await fs.readFile(path.join(root, 'package.json'), 'utf8').catch(() => undefined) : undefined;
    const check = this.c.host.config<string>('goal.check', '') || defaultCheck(pkg);
    this.c.set({ goalDefaults: { check, maxRounds: GOAL_DEFAULT_ROUNDS, maxCost: GOAL_DEFAULT_COST } });
  }

  private openGoal(): GoalRun | undefined {
    const s = this.c.state();
    for (const g of this.goals.values()) {
      if (g.engine !== s.engine) continue;
      if (g.sessionId ? g.sessionId === s.sessionId : !s.sessionId || g.status === 'running') return g;
    }
    return undefined;
  }

  private runningGoal(engine: EngineId, sessionId: string | undefined): GoalRun | undefined {
    for (const g of this.goals.values()) if (g.status === 'running' && g.engine === engine && (!g.sessionId || g.sessionId === sessionId)) return g;
    return undefined;
  }

  /** The view follows the open session (called when the session or engine on screen changes). */
  showGoal(): void {
    const g = this.openGoal();
    this.c.set({ goal: g ? { ...g, rounds: g.rounds.map((r) => ({ ...r })) } : undefined });
  }

  /** Another session or engine was opened: a running goal elsewhere cannot go on unseen. */
  viewChanged(): void {
    const s = this.c.state();
    for (const g of this.goals.values()) {
      if (g.status !== 'running' || !g.sessionId) continue;
      if (g.engine !== s.engine || g.sessionId !== s.sessionId) this.end(g, 'stopped', 'Stopped: you opened another session. Open it again and start /goal to go on.');
    }
    this.showGoal();
  }

  private costOf(g: GoalRun): { cost: number; tokens: number } {
    if (!g.sessionId) return { cost: 0, tokens: 0 };
    return this.c.ledger.sessionCost(g.engine, g.sessionId);
  }

  private baseline = new Map<string, { cost: number; tokens: number }>();

  private updateCost(g: GoalRun): void {
    const base = this.baseline.get(g.id) ?? { cost: 0, tokens: 0 };
    const now = this.costOf(g);
    g.cost = Math.max(0, now.cost - base.cost);
    const tokens = now.tokens - base.tokens;
    g.costKnown = g.cost > 0 || tokens <= 0;
  }

  private async startGoal(a: Extract<WorkflowAction, { kind: 'goalStart' }>): Promise<void> {
    const s = this.c.state();
    const reason = goalUnsupportedReason(s.engine);
    if (reason || !goalSupported(s.engine)) return this.c.notify('warn', reason ?? `Not with ${ENGINE_LABELS[s.engine]}.`);
    const text = a.text.trim();
    if (!text) return this.c.notify('warn', 'Write what should be done after /goal, for example: /goal Make the refund tests pass.');
    const check = a.check.trim();
    if (!check) return this.c.notify('warn', 'Give the command that passes when the goal is reached, for example npm test.');
    if (s.activity !== 'idle') return this.c.notify('warn', 'Wait for the reply to finish, or stop it, then start the goal.');
    if (!this.c.host.workspaceTrusted()) return this.c.notify('warn', 'Goals are off in untrusted workspaces: the check command runs on your computer.');
    const folder = this.c.folderOf(s.engine, s.sessionId);
    if (!folder) return this.c.notify('warn', 'Open a folder first: the check command runs in the project folder.');
    const maxRounds = Math.max(1, Math.min(50, Math.round(a.maxRounds) || GOAL_DEFAULT_ROUNDS));
    const maxCost = Math.max(0, Number(a.maxCost) || 0);
    const key = `${s.engine}|${s.sessionId ?? ''}`;
    // Like a ! command, but OpenHub runs it by itself after every reply: the first time in a session, the user says yes.
    if (!s.sessionId || !this.allowed.has(key)) {
      const ok = await this.c.host.confirm(`OpenHub will run \`${check}\` in ${folder} after each reply, until it passes (at most ${maxRounds} ${maxRounds === 1 ? 'round' : 'rounds'}${maxCost ? ` or $${maxCost}` : ''}). Run it?`, 'Run it');
      if (!ok) {
        this.c.insertText(`/goal ${text}`);
        return;
      }
    }
    const old = this.openGoal();
    if (old && old.status !== 'running') this.goals.delete(old.id);
    const goal: GoalRun = { id: newId('goal'), engine: s.engine, sessionId: s.sessionId, text, check, maxRounds, maxCost, startedAt: Date.now(), cost: 0, costKnown: true, rounds: [{ n: 1, status: 'working' }], status: 'running' };
    this.goals.set(goal.id, goal);
    if (goal.sessionId) this.baseline.set(goal.id, this.costOf(goal));
    this.showGoal();
    this.sendingGoal = goal.id;
    const failed = await this.c.send(text).finally(() => (this.sendingGoal = undefined));
    if (failed) {
      this.end(goal, 'failed', `The first message was not sent: ${failed.text}`);
      this.c.notify(failed.level, failed.text);
      this.c.insertText(`/goal ${text}`);
      return;
    }
    goal.sessionId ??= this.c.state().sessionId;
    if (goal.sessionId) this.allowed.add(`${goal.engine}|${goal.sessionId}`);
    this.showGoal();
  }

  /** The goal whose message is being sent right now (its own rounds are not the user's steering). */
  private sendingGoal: string | undefined;

  /** A message went to an engine. One the user sent while a goal runs in that session steers it: it is the next round. */
  noteSend(engine: EngineId, sessionId: string): void {
    const g = this.runningGoal(engine, sessionId);
    if (!g) return;
    if (!g.sessionId) {
      g.sessionId = sessionId;
      this.baseline.set(g.id, { cost: 0, tokens: 0 });
    }
    if (this.sendingGoal === g.id) return;
    const last = g.rounds.at(-1);
    if (last?.status === 'working') last.byUser = true;
    else g.rounds.push({ n: g.rounds.length + 1, status: 'working', byUser: true });
    this.showGoal();
  }

  /** A reply of the open session ended. A running goal there runs its check now. */
  turnEnded(engine: EngineId, sessionId: string, how: { stopped: boolean; error?: string }): void {
    const g = this.runningGoal(engine, sessionId);
    if (!g || g.sessionId !== sessionId) {
      if (this.pendingWarning) {
        this.showWarning(this.pendingWarning);
        this.pendingWarning = undefined;
      }
      return;
    }
    if (this.pendingWarning) {
      this.showWarning(this.pendingWarning);
      this.pendingWarning = undefined;
    }
    const round = g.rounds.at(-1)!;
    if (how.stopped) {
      round.status = 'stopped';
      return this.end(g, 'stopped', 'Stopped: you stopped the reply.');
    }
    if (how.error) {
      round.status = 'error';
      return this.end(g, 'failed', `Stopped: the reply failed (${how.error.split('\n')[0].slice(0, 160)}).`);
    }
    void this.runCheck(g, round);
  }

  private async runCheck(g: GoalRun, round: GoalRun['rounds'][number]): Promise<void> {
    const cwd = this.c.folderOf(g.engine, g.sessionId);
    if (!cwd) return this.end(g, 'failed', 'Stopped: there is no project folder to run the check in.');
    round.status = 'checking';
    this.showGoal();
    let res: { code: number | null; stopped: boolean; output: string };
    try {
      const handle = runShell({ command: g.check, cwd, shell: this.c.host.shellPath(), onOutput: () => undefined, everyMs: 1000 });
      this.check = { goal: g.id, handle };
      res = await handle.done;
    } catch (err) {
      round.status = 'error';
      return this.end(g, 'failed', `Stopped: \`${g.check}\` could not run (${errorMessage(err)}).`);
    } finally {
      this.check = undefined;
    }
    if (g.status !== 'running') return;
    if (res.stopped) {
      round.status = 'stopped';
      return this.end(g, 'stopped', 'You stopped the goal.');
    }
    const passed = res.code === 0;
    round.status = passed ? 'passed' : 'failed';
    round.exitCode = res.code ?? undefined;
    if (!passed) round.failing = failedCount(res.output);
    this.updateCost(g);
    const step = afterCheck(g, passed);
    if (step.kind === 'reached') return this.end(g, 'reached', `\`${g.check}\` passes.`);
    if (step.kind === 'limit') return this.end(g, 'limit', step.reason);
    // The user's own message went out while the check ran: that is the next round.
    if (g.rounds.at(-1) !== round || this.c.state().activity !== 'idle') return this.showGoal();
    const n = g.rounds.length + 1;
    g.rounds.push({ n, status: 'working' });
    this.showGoal();
    this.sendingGoal = g.id;
    const failed = await this.c.send(roundMessage(n, g.check, cleanOutput(res.output), res.code ?? undefined)).finally(() => (this.sendingGoal = undefined));
    if (failed) {
      g.rounds.pop();
      this.end(g, 'failed', `Stopped: round ${n} could not be sent (${failed.text})`);
    }
  }

  private end(g: GoalRun, status: GoalRun['status'], reason: string): void {
    if (g.status !== 'running') return;
    g.status = status;
    g.reason = reason;
    g.endedAt = Date.now();
    this.updateCost(g);
    for (const r of g.rounds) if (r.status === 'working' || r.status === 'checking') r.status = 'stopped';
    if (this.check?.goal === g.id) this.check.handle.stop();
    this.showGoal();
  }

  private async stopGoal(reason: string): Promise<void> {
    const g = this.openGoal();
    if (!g || g.status !== 'running') return;
    const busy = this.c.state().activity !== 'idle' && g.rounds.at(-1)?.status === 'working';
    this.end(g, 'stopped', reason);
    if (busy) await this.c.abort();
  }

  /** `/goal <text>` typed and sent as a message: starts with the default check and limits. */
  async goalCommand(args: string): Promise<void> {
    await this.refreshGoalDefaults();
    const d = this.c.state().workflow.goalDefaults;
    if (!args.trim()) return this.c.notify('info', 'Type /goal followed by what should be done, then set the check command in the popup.');
    if (!d.check) return this.c.notify('warn', 'This project has no test script to check with. Type /goal in the message box and give the check command in the popup.');
    return this.startGoal({ kind: 'goalStart', text: args, check: d.check, maxRounds: d.maxRounds, maxCost: d.maxCost });
  }
}
