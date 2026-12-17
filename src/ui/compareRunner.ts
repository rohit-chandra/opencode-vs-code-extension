import type { Engine, Logger } from '../core/engine';
import { errorMessage, withoutStack } from '../core/engine';
import { newId } from '../core/ids';
import type { KeyValueStore } from '../core/usageLedger';
import { asideRequest, asideWithTranscript, transcriptText } from '../shared/aside';
import type { CompareAction, CompareMode, CompareRun, CompareSide, CompareSideKey, CompareState, CompareTarget } from '../shared/compare';
import { agentSessionTitle, compareKind, differencesRequest, keptAnswerNote, parseDifferences } from '../shared/compare';
import type { ViewState } from '../shared/protocol';
import { messageText } from '../shared/reducer';
import { splitTurn, turnReply } from '../shared/turns';
import type { Attachment, ChatMessage, EngineEvent, EngineId, ModelRef, PromptInput, ProviderInfo, TokenUsage } from '../shared/types';
import { ENGINE_LABELS } from '../shared/types';
import type { PickItem } from './controller';
import type { WorktreeSessions } from './worktreeSessions';

/** Where the comparisons of a workspace are kept, so the cards come back after a reload. */
const KEY = 'compare.runs';
const MAX_RUNS = 60;
const COPY_NOTE = 'Answered from a copy of the conversation, sent as one request: it pays for reading the whole conversation again.';
const DIFF_SYSTEM = 'You compare answers. Follow the format you are given exactly.';

export interface CompareHost {
  log: Logger;
  state: KeyValueStore;
  engines: Map<EngineId, Engine>;
  view(): Readonly<ViewState>;
  /** The comparisons the chat should show changed. */
  changed(compare: CompareState): void;
  notify(level: 'info' | 'warn' | 'error', text: string): void;
  confirm(message: string, action: string): Promise<boolean>;
  pick<T>(items: PickItem<T>[], options: { title: string; placeholder?: string }): Promise<T | undefined>;
  copy(text: string): Promise<void>;
  /** Open or update the side-by-side tab. */
  showCompare(run: CompareRun, reveal: boolean): void;
  /** Record what a call used in the usage ledger, under the conversation. */
  recordUsage(engine: EngineId, sessionId: string, messageId: string, model: ModelRef, usage: TokenUsage): void;
  worktrees: WorktreeSessions;
  /** Start an engine when it is not running; false when it cannot start. */
  startEngine(engine: EngineId): Promise<boolean>;
  /** Send a message as the user would (Ask both again). */
  send(text: string): Promise<void>;
  /** Switch the open conversation to a model of its engine. */
  setModel(model: ModelRef): Promise<void>;
  /** Continue on another engine: a new session there, with this conversation attached. */
  continueElsewhere(engine: EngineId, model: ModelRef, from: { engine: EngineId; sessionId: string }): Promise<void>;
}

/**
 * Compare models (see `src/shared/compare.ts`). "Compare with…" arms the next message; when it
 * is sent the controller hands it here:
 *  - a question: the session's model answers in the session as usual, the second one answers
 *    read-only through the side-question machinery (`Engine.askAside`, else a copy of the
 *    conversation through `suggestTitle`), and the card compares the two;
 *  - in build mode, where the folder is a git repository: both run as agents, each in a session
 *    of its own in its own worktree (`WorktreeSessions`), and the project folder is untouched
 *    until one is kept.
 */
export class CompareRunner {
  private next: CompareTarget | undefined;
  private aborts = new Map<string, AbortController>();
  /** "Keep B's": the conversation's model is told with the next message. */
  private notes = new Map<string, Attachment>();
  /** Answers-kind runs whose session-side is still being written: the ids the conversation had before. */
  private known = new Map<string, Set<string>>();

  constructor(private readonly host: CompareHost) {}

  /* ------------------------------------------------------------------ state */

  private all(): CompareRun[] {
    const list = this.host.state.get<CompareRun[]>(KEY);
    return Array.isArray(list) ? list.filter((r) => r && typeof r.id === 'string' && Array.isArray(r.sides)) : [];
  }

  private saveRun(run: CompareRun): void {
    const list = this.all().filter((r) => r.id !== run.id);
    void this.host.state.update(KEY, [...list, run].slice(-MAX_RUNS));
    this.publish();
    if (this.tabRun === run.id) this.host.showCompare(run, false);
  }

  run(id: string): CompareRun | undefined {
    return this.all().find((r) => r.id === id);
  }

  /** The state for the chat: the armed model and the open conversation's comparisons. */
  current(): CompareState {
    const v = this.host.view();
    return { next: this.next, runs: v.sessionId ? this.all().filter((r) => r.engine === v.engine && r.sessionId === v.sessionId) : [] };
  }

  publish(): void {
    this.host.changed(this.current());
  }

  private update(id: string, fn: (run: CompareRun) => CompareRun): CompareRun | undefined {
    const run = this.run(id);
    if (!run) return undefined;
    const next = fn(run);
    this.saveRun(next);
    return next;
  }

  private side(id: string, key: CompareSideKey, patch: Partial<CompareSide>): CompareRun | undefined {
    return this.update(id, (r) => ({ ...r, sides: r.sides.map((s) => (s.key === key ? { ...s, ...patch } : s)) }));
  }

  /* ------------------------------------------------------- picking a model */

  /** Model names of every engine that is running, for the picker and the labels. */
  private async catalogs(): Promise<Map<EngineId, ProviderInfo[]>> {
    const v = this.host.view();
    const out = new Map<EngineId, ProviderInfo[]>([[v.engine, v.providers]]);
    await Promise.all(
      [...this.host.engines.values()]
        .filter((e) => e.id !== v.engine && e.status().state === 'ready')
        .map(async (e) => {
          const list = await Promise.race([e.listProviders().catch(() => [] as ProviderInfo[]), new Promise<ProviderInfo[]>((r) => setTimeout(() => r([]), 8000))]);
          out.set(e.id, list);
        }),
    );
    return out;
  }

  nameOf(engine: EngineId, model: ModelRef | undefined, catalogs?: Map<EngineId, ProviderInfo[]>): string {
    if (!model) return 'the model';
    const lists = catalogs?.get(engine) ?? (engine === this.host.view().engine ? this.host.view().providers : []);
    return lists.flatMap((p) => p.models).find((m) => m.providerId === model.providerId && m.modelId === model.modelId)?.name ?? model.modelId;
  }

  /** "Compare with…": the second model, of any engine. */
  async pickTarget(title = 'Compare the next message with…'): Promise<CompareTarget | undefined> {
    const v = this.host.view();
    const catalogs = await this.catalogs();
    type Choice = { target?: CompareTarget; start?: EngineId };
    const items: PickItem<Choice>[] = [];
    const engines = [v.engine, ...[...this.host.engines.keys()].filter((e) => e !== v.engine)];
    for (const engine of engines) {
      const list = catalogs.get(engine);
      if (!list) {
        if (this.host.engines.get(engine)?.status().state !== 'unavailable') items.push({ label: `$(play) ${ENGINE_LABELS[engine]}…`, description: 'start it to list its models', value: { start: engine } });
        continue;
      }
      for (const p of list) {
        for (const m of p.models) {
          if (engine === v.engine && v.model && m.providerId === v.model.providerId && m.modelId === v.model.modelId) continue;
          items.push({ label: m.name, description: `${ENGINE_LABELS[engine]}${p.name && p.name !== ENGINE_LABELS[engine] ? ` · ${p.name}` : ''}`, value: { target: { engine, model: { providerId: m.providerId, modelId: m.modelId }, name: m.name } } });
        }
      }
    }
    if (items.length === 0) {
      this.host.notify('warn', 'No other model to compare with. Sign in to a provider or start another engine first.');
      return undefined;
    }
    const choice = await this.host.pick(items, { title, placeholder: 'A model of any engine' });
    if (!choice) return undefined;
    if (choice.start) {
      if (!(await this.host.startEngine(choice.start))) {
        this.host.notify('warn', `${ENGINE_LABELS[choice.start]} could not start, so its models cannot be compared.`);
        return undefined;
      }
      return this.pickTarget(title);
    }
    return choice.target;
  }

  async arm(): Promise<void> {
    const target = await this.pickTarget();
    if (!target) return;
    this.next = target;
    this.publish();
  }

  clear(): void {
    this.next = undefined;
    this.publish();
  }

  /** The armed model, taken: compare applies to one message only. */
  take(): CompareTarget | undefined {
    const t = this.next;
    this.next = undefined;
    if (t) this.publish();
    return t;
  }

  /** What "Keep B's" left for the next message of this conversation. */
  takeNote(engine: EngineId, sessionId: string): Attachment | undefined {
    const k = `${engine}|${sessionId}`;
    const note = this.notes.get(k);
    this.notes.delete(k);
    return note;
  }

  /** Answers or agents, for a message sent now (see `compareKind`). */
  kindFor(engine: EngineId, agent: string | undefined, readOnly: boolean): 'answers' | 'agents' {
    return compareKind({ engine, agent, readOnly, worktrees: this.host.worktrees.state.available });
  }

  /* ---------------------------------------------------------------- answers */

  /**
   * The message is going to the session as usual; the second model answers read-only. Called
   * just before the message is handed to the engine, with the conversation as it is.
   */
  startAnswers(engine: EngineId, sessionId: string, question: string, input: PromptInput, target: CompareTarget, messages: readonly ChatMessage[]): CompareRun {
    const now = Date.now();
    const mainName = this.nameOf(engine, input.model);
    const run: CompareRun = {
      id: newId('cmp'),
      engine,
      sessionId,
      question,
      kind: 'answers',
      createdAt: now,
      sides: [
        { key: 'a', engine, model: input.model!, name: mainName, mode: 'session', status: 'running', startedAt: now },
        { key: 'b', engine: target.engine, model: target.model, name: target.name, mode: this.readOnlyMode(engine, target.engine), status: 'running', startedAt: now },
      ],
    };
    this.known.set(run.id, new Set(messages.map((m) => m.id)));
    this.saveRun(run);
    void this.askReadOnly(run.id, 'b', target, question, messages);
    return run;
  }

  private readOnlyMode(main: EngineId, side: EngineId): CompareMode {
    const e = this.host.engines.get(side);
    return main === side && e?.askAside && (side === 'claude-code' || side === 'opencode') ? 'branched' : 'copy';
  }

  /** One read-only answer: from the session itself where its engine can, else from a copy of the conversation. */
  private async askReadOnly(runId: string, key: CompareSideKey, target: CompareTarget, question: string, messages: readonly ChatMessage[]): Promise<void> {
    const run = this.run(runId);
    if (!run) return;
    const abort = new AbortController();
    this.aborts.set(`${runId}|${key}`, abort);
    const engine = this.host.engines.get(target.engine);
    const transcript = asideWithTranscript(messages, question);
    let scratch: string | undefined;
    try {
      if (!engine) throw new Error(`${ENGINE_LABELS[target.engine]} is not available.`);
      if (engine.status().state !== 'ready' && !(await this.host.startEngine(target.engine))) throw new Error(`${ENGINE_LABELS[target.engine]} could not start.`);
      let answer: { text: string; usage?: TokenUsage; model?: ModelRef; branched: boolean } | undefined;
      if (target.engine === run.engine) {
        answer = engine.askAside ? await engine.askAside(run.sessionId, { model: target.model, text: asideRequest(question), transcript }, abort.signal) : undefined;
      } else if (target.engine === 'opencode') {
        // opencode answers only inside a session of its own: a throw-away one, removed after.
        scratch = (await engine.createSession('OpenHub compare')).id;
        answer = engine.askAside ? await engine.askAside(scratch, { model: target.model, text: transcript, transcript }, abort.signal) : undefined;
      }
      if (!answer && !abort.signal.aborted) {
        if (!engine.suggestTitle) throw new Error(`${ENGINE_LABELS[target.engine]} cannot answer apart from its own sessions.`);
        const t = await engine.suggestTitle(scratch ?? run.sessionId, { model: target.model, text: transcript, maxTokens: 4096, system: 'Answer the question at the end about the conversation you are given.' }, abort.signal);
        answer = t && { ...t, branched: false };
      }
      if (abort.signal.aborted) return;
      if (!answer?.text.trim()) throw new Error('The model sent no answer.');
      const used = answer.model ?? target.model;
      if (answer.usage) this.host.recordUsage(target.engine === run.engine ? run.engine : target.engine, run.sessionId, `compare_${runId}_${key}`, used, answer.usage);
      const u = answer.usage;
      this.side(runId, key, {
        status: 'done',
        endedAt: Date.now(),
        text: answer.text.trim(),
        cost: u?.cost || undefined,
        tokens: u ? u.input + u.output + u.cacheRead + u.cacheWrite : undefined,
        mode: answer.branched ? 'branched' : 'copy',
        note: answer.branched ? undefined : COPY_NOTE,
      });
    } catch (err) {
      if (!abort.signal.aborted) this.side(runId, key, { status: 'failed', endedAt: Date.now(), error: withoutStack(errorMessage(err)) });
    } finally {
      this.aborts.delete(`${runId}|${key}`);
      if (scratch) await engine?.deleteSession(scratch).catch(() => undefined);
    }
  }

  /* ----------------------------------------------------------------- agents */

  /**
   * Build mode: both models run as agents, each in a new session in its own worktree. The
   * conversation so far goes with the message as context; the project folder is not touched.
   */
  async startAgents(engine: EngineId, sessionId: string, question: string, input: PromptInput, target: CompareTarget, messages: readonly ChatMessage[]): Promise<CompareRun | undefined> {
    const now = Date.now();
    const run: CompareRun = {
      id: newId('cmp'),
      engine,
      sessionId,
      question,
      kind: 'agents',
      createdAt: now,
      sides: [
        { key: 'a', engine, model: input.model!, name: this.nameOf(engine, input.model), mode: 'agent', status: 'running', startedAt: now },
        { key: 'b', engine: target.engine, model: target.model, name: target.name, mode: 'agent', status: 'running', startedAt: now },
      ],
    };
    this.saveRun(run);
    // A new session knows nothing of this conversation: it goes along as context.
    const context = messages.some((m) => !m.id.startsWith('local_')) ? `Earlier in this conversation (for context):\n\n<conversation>\n${transcriptText(messages)}\n</conversation>\n\nTask:\n${question}` : undefined;
    await Promise.all(
      run.sides.map((s) =>
        this.startAgent(run.id, s, { ...input, model: s.model, agent: s.engine === engine ? input.agent : undefined, effort: s.engine === engine ? input.effort : undefined, text: context ?? question }, question).catch((err) => {
          this.side(run.id, s.key, { status: 'failed', endedAt: Date.now(), error: withoutStack(errorMessage(err)) });
        }),
      ),
    );
    return this.run(run.id);
  }

  private async startAgent(runId: string, side: CompareSide, input: PromptInput, question: string): Promise<void> {
    const engine = this.host.engines.get(side.engine);
    if (!engine) throw new Error(`${ENGINE_LABELS[side.engine]} is not available.`);
    if (engine.status().state !== 'ready' && !(await this.host.startEngine(side.engine))) throw new Error(`${ENGINE_LABELS[side.engine]} could not start.`);
    const { session, worktree } = await this.host.worktrees.createSession(engine, `${question.split(/\s+/).slice(0, 5).join(' ')} ${side.name}`, runId, agentSessionTitle(question, side.name));
    this.side(runId, side.key, { sessionId: session.id, worktree, startedAt: Date.now() });
    await engine.sendPrompt(session.id, input);
  }

  /* ----------------------------------------------------------------- events */

  /** Every engine event, before the controller drops the ones about other sessions. */
  onEvent(engineId: EngineId, event: EngineEvent): void {
    if (event.type !== 'session.status' || event.activity !== 'idle') return;
    for (const run of this.all()) {
      for (const s of run.sides) {
        if (s.status !== 'running') continue;
        if (s.mode === 'agent' && s.engine === engineId && s.sessionId === event.sessionId) void this.agentDone(run.id, s);
        else if (s.mode === 'session' && run.engine === engineId && run.sessionId === event.sessionId) void this.sessionDone(run.id, s);
      }
    }
  }

  /** The session's own model has answered: its answer, time and cost go on the card. */
  private async sessionDone(runId: string, side: CompareSide): Promise<void> {
    const run = this.run(runId);
    const engine = run && this.host.engines.get(run.engine);
    if (!run || !engine) return;
    const v = this.host.view();
    const messages = v.engine === run.engine && v.sessionId === run.sessionId ? v.messages : await engine.getMessages(run.sessionId).catch(() => [] as ChatMessage[]);
    const known = this.known.get(runId) ?? new Set<string>();
    const start = messages.findIndex((m) => m.role === 'user' && !m.id.startsWith('local_') && !known.has(m.id));
    const replies = start >= 0 ? messages.slice(start + 1).filter((m) => m.role === 'assistant' && !m.id.startsWith('local_')) : [];
    const summary = replyOf(replies);
    this.known.delete(runId);
    this.update(runId, (r) => ({
      ...r,
      turnId: start >= 0 ? messages[start].id : r.turnId,
      sides: r.sides.map((s) => (s.key === side.key ? { ...s, status: summary.error && !summary.text ? 'failed' : 'done', endedAt: Date.now(), text: summary.text, error: summary.error, cost: summary.cost, tokens: summary.tokens, readFiles: summary.readFiles } : s)),
    }));
  }

  /** An agent's turn ended: its answer, and what it changed in its worktree. */
  private async agentDone(runId: string, side: CompareSide): Promise<void> {
    const engine = this.host.engines.get(side.engine);
    if (!engine || !side.sessionId) return;
    const messages = await engine.getMessages(side.sessionId).catch(() => [] as ChatMessage[]);
    const summary = replyOf(messages.filter((m) => m.role === 'assistant'));
    const wt = await this.host.worktrees.turnEnded(side.engine, side.sessionId);
    const ch = wt?.changes;
    this.side(runId, side.key, { status: summary.error && !summary.text ? 'failed' : 'done', endedAt: Date.now(), text: summary.text, error: summary.error, cost: summary.cost, tokens: summary.tokens, readFiles: summary.readFiles, files: ch?.files ?? 0, added: ch?.added ?? 0, removed: ch?.removed ?? 0 });
  }

  /* ---------------------------------------------------------------- actions */

  private tabRun: string | undefined;

  async act(runId: string, action: CompareAction, key?: CompareSideKey): Promise<void> {
    const run = this.run(runId);
    if (!run) return this.host.notify('warn', 'That comparison is no longer there.');
    const side = key ? run.sides.find((s) => s.key === key) : undefined;
    try {
      switch (action) {
        case 'sideBySide':
          this.tabRun = run.id;
          return this.host.showCompare(run, true);
        case 'copy':
          if (side?.text) await this.host.copy(side.text);
          return;
        case 'stop':
          return this.stop(run);
        case 'again':
          return this.again(run);
        case 'diff':
          return this.differences(run);
        case 'addModel':
          return this.addModel(run);
        case 'keep':
          if (!side) return;
          return run.kind === 'agents' ? this.keepAgent(run, side) : this.keepAnswer(run, side);
        case 'review':
          if (side?.worktree) return this.host.worktrees.review(side.worktree, `${side.name}'s changes`);
          return;
        case 'discard':
          return this.discardAgents(run);
      }
    } catch (err) {
      this.host.notify('error', withoutStack(errorMessage(err)));
    }
  }

  private async stop(run: CompareRun): Promise<void> {
    for (const s of run.sides) {
      if (s.status !== 'running') continue;
      this.aborts.get(`${run.id}|${s.key}`)?.abort();
      if (s.mode === 'agent' && s.sessionId) await this.host.engines.get(s.engine)?.abort(s.sessionId).catch(() => undefined);
      if (s.mode !== 'session') this.side(run.id, s.key, { status: 'stopped', endedAt: Date.now() });
    }
  }

  /** "Ask both again": the same message, compared with the same second model. */
  private async again(run: CompareRun): Promise<void> {
    const b = run.sides.find((s) => s.key === 'b');
    if (!b) return;
    this.next = { engine: b.engine, model: b.model, name: b.name };
    this.publish();
    await this.host.send(run.question);
  }

  /** Keep an answer. B's (or C's) becomes the reply the conversation goes on from. */
  private async keepAnswer(run: CompareRun, side: CompareSide): Promise<void> {
    if (side.status !== 'done' || !side.text) return this.host.notify('warn', `${side.name} has no answer to keep yet.`);
    this.update(run.id, (r) => ({ ...r, kept: side.key }));
    if (side.key === 'a') return;
    this.notes.set(`${run.engine}|${run.sessionId}`, { id: `att_kept_${Date.now().toString(36)}`, kind: 'selection', name: `${side.name}'s answer.md`, mime: 'text/markdown', text: keptAnswerNote(side.name, side.text) });
    const same = side.engine === run.engine;
    const switchTo = await this.host.confirm(
      same ? `Kept ${side.name}'s answer: it goes to the model with your next message. Switch this session to ${side.name} too?` : `Kept ${side.name}'s answer. ${side.name} runs on ${ENGINE_LABELS[side.engine]}, so this session cannot switch to it. Continue in a new ${ENGINE_LABELS[side.engine]} session with this conversation attached?`,
      same ? `Switch to ${side.name}` : `Continue with ${side.name}`,
    );
    if (!switchTo) return;
    if (same) await this.host.setModel(side.model);
    else await this.host.continueElsewhere(side.engine, side.model, { engine: run.engine, sessionId: run.sessionId });
  }

  /** "Keep A's changes": that worktree is merged into the folder, the others are removed. */
  private async keepAgent(run: CompareRun, side: CompareSide): Promise<void> {
    if (side.status === 'running') return this.host.notify('warn', `${side.name} is still working. Wait for it, or stop it first.`);
    if (!side.worktree) return this.host.notify('warn', `${side.name} has no worktree to keep.`);
    const live = this.host.worktrees.of(side.engine, side.sessionId);
    if (!live) return this.host.notify('warn', `${side.name}'s worktree is gone already.`);
    if (!(await this.host.worktrees.merge(live))) return;
    for (const other of run.sides) {
      if (other.key === side.key || !other.sessionId) continue;
      const wt = this.host.worktrees.of(other.engine, other.sessionId);
      if (other.status === 'running') await this.host.engines.get(other.engine)?.abort(other.sessionId).catch(() => undefined);
      if (wt) await this.host.worktrees.discard(wt, false).catch((err) => this.host.log.warn(`Could not remove a worktree: ${errorMessage(err)}`));
    }
    this.update(run.id, (r) => ({ ...r, kept: side.key }));
  }

  private async discardAgents(run: CompareRun): Promise<void> {
    if (!(await this.host.confirm('Remove both worktrees, their branches and everything the agents changed in them? This cannot be undone. Your project folder is not touched.', 'Remove both'))) return;
    for (const s of run.sides) {
      if (!s.sessionId) continue;
      if (s.status === 'running') await this.host.engines.get(s.engine)?.abort(s.sessionId).catch(() => undefined);
      const wt = this.host.worktrees.of(s.engine, s.sessionId);
      if (wt) await this.host.worktrees.discard(wt, false);
    }
    this.update(run.id, (r) => ({ ...r, discarded: true, sides: r.sides.map((s) => (s.status === 'running' ? { ...s, status: 'stopped', endedAt: Date.now() } : s)) }));
    this.host.notify('info', 'Removed both worktrees. Your folder is as it was.');
  }

  /** "Add a model": a third column, answered read-only like the second. */
  private async addModel(run: CompareRun): Promise<void> {
    if (run.kind !== 'answers') return this.host.notify('info', 'A third agent cannot be added to a comparison of agents that edit.');
    if (run.sides.some((s) => s.key === 'c')) return this.host.notify('info', 'Three models is the most this view compares.');
    const target = await this.pickTarget('Add a model to this comparison');
    if (!target) return;
    const engine = this.host.engines.get(run.engine);
    const messages = (await engine?.getMessages(run.sessionId).catch(() => [] as ChatMessage[])) ?? [];
    const cut = run.turnId ? messages.findIndex((m) => m.id === run.turnId) : -1;
    this.update(run.id, (r) => ({ ...r, sides: [...r.sides, { key: 'c', engine: target.engine, model: target.model, name: target.name, mode: this.readOnlyMode(run.engine, target.engine), status: 'running', startedAt: Date.now() }] }));
    await this.askReadOnly(run.id, 'c', target, run.question, cut >= 0 ? messages.slice(0, cut) : messages);
  }

  /**
   * "Highlight differences": one small call to the cheapest model of the conversation's engine,
   * only when asked for. The answer is two lines: what both say, where they differ.
   */
  private async differences(run: CompareRun): Promise<void> {
    const done = run.sides.filter((s) => s.status === 'done' && s.text);
    if (done.length < 2) return this.host.notify('info', 'Both answers have to be there first.');
    const engine = this.host.engines.get(run.engine);
    if (!engine?.suggestTitle) return this.host.notify('warn', `${ENGINE_LABELS[run.engine]} cannot make this extra call.`);
    const model = this.cheapest(run.engine) ?? run.sides[0].model;
    this.update(run.id, (r) => ({ ...r, diff: { status: 'running' } }));
    try {
      const answer = await engine.suggestTitle(run.sessionId, { model, text: differencesRequest(run.question, done.map((s) => ({ name: s.name, text: s.text! }))), maxTokens: 300, system: DIFF_SYSTEM });
      if (!answer?.text.trim()) throw new Error('The model sent no answer.');
      if (answer.usage) this.host.recordUsage(run.engine, run.sessionId, `compare_${run.id}_diff`, answer.model ?? model, answer.usage);
      const parsed = parseDifferences(answer.text);
      this.update(run.id, (r) => ({ ...r, diff: { status: 'done', ...parsed, cost: answer.usage?.cost || undefined, model: this.nameOf(run.engine, answer.model ?? model) } }));
    } catch (err) {
      this.update(run.id, (r) => ({ ...r, diff: { status: 'failed', error: withoutStack(errorMessage(err)) } }));
    }
  }

  /** The engine's cheapest model with a known price (the open conversation's list), if any. */
  private cheapest(engine: EngineId): ModelRef | undefined {
    const v = this.host.view();
    if (v.engine !== engine) return undefined;
    const priced = v.providers.flatMap((p) => p.models).filter((m) => m.pricing && m.pricing.input + m.pricing.output > 0);
    priced.sort((a, b) => a.pricing!.input + a.pricing!.output - (b.pricing!.input + b.pricing!.output));
    return priced[0] ? { providerId: priced[0].providerId, modelId: priced[0].modelId } : undefined;
  }

  dispose(): void {
    for (const a of this.aborts.values()) a.abort();
    this.aborts.clear();
  }
}

/** A turn's answer, cost and tokens from its replies. */
function replyOf(replies: readonly ChatMessage[]): { text: string; error?: string; cost?: number; tokens?: number; readFiles: number } {
  if (replies.length === 0) return { text: '', readFiles: 0 };
  const { answer } = splitTurn(replies);
  const whole = turnReply(replies, answer.length ? answer : undefined);
  const text = messageText(whole) || replies.map(messageText).filter(Boolean).pop() || '';
  const u = whole.usage;
  const readFiles = replies.flatMap((m) => m.parts).filter((p) => p.type === 'tool' && /read|view|cat|open|grep|glob|search|list/i.test(p.tool)).length;
  return { text, error: replies[replies.length - 1].error, cost: u?.cost || undefined, tokens: u ? u.input + u.output + u.cacheRead + u.cacheWrite : undefined, readFiles };
}
