import type { BackgroundKind, BackgroundState, BackgroundTask } from '../../shared/turnStatus';

/**
 * What a Claude Code reply has left running in the background, read from the CLI's own events
 * (verified against Claude Code 2.1.352):
 *
 *  - `system/task_started` with `is_backgrounded` (a Bash call with `run_in_background`, a
 *    Monitor, a background agent), and `system/task_updated` with `patch.is_backgrounded` for a
 *    call that was moved to the background later;
 *  - `system/background_tasks_changed`, the whole list each time a task starts or ends;
 *  - `system/task_notification` when one has ended;
 *  - the `assistant` message that made the call, for the command line, and the call's result
 *    (`tool_use_result.backgroundOutputPath`) for the file the CLI writes the output to;
 *  - `result`, the end of the model's reply. With tasks still listed, the turn only waits
 *    from there until a task's report wakes the model again.
 *
 * It knows nothing of processes: `ClaudeCodeEngine` feeds it the events of a reply and asks
 * the CLI for output (`get_task_output`) on its own.
 */
export class ClaudeBackground {
  private tasks = new Map<string, BackgroundTask>();
  /** Every task the CLI has announced in this reply, running in the background or not (one may be moved there later). */
  private known = new Map<string, BackgroundTask>();
  /** The calls of the reply that could start one: what was asked, by the call's id. */
  private calls = new Map<string, { tool: string; command?: string; description?: string }>();
  /** Output files the CLI named for a task before the task itself was announced. */
  private paths = new Map<string, string>();
  private replyEndedAt: number | undefined;

  /** Follow one event. Returns whether the state changed. */
  feed(ev: Record<string, unknown>, now: number): boolean {
    const before = this.signature();
    if (ev.type === 'result') {
      this.replyEndedAt = now;
    } else if (ev.type === 'assistant' || ev.type === 'stream_event') {
      // The model is answering again (a task's report woke it): the turn no longer only waits.
      if (!ev.parent_tool_use_id) this.replyEndedAt = undefined;
      if (ev.type === 'assistant') this.noteCalls(ev);
    } else if (ev.type === 'user') {
      this.noteResults(ev);
    } else if (ev.type === 'system') {
      const id = typeof ev.task_id === 'string' ? ev.task_id : undefined;
      if (ev.subtype === 'init') {
        this.replyEndedAt = undefined;
      } else if (ev.subtype === 'task_started' && id) {
        // The list names a task a moment before its start is announced: the start adds the call (and so the command line).
        const prior = this.known.get(id);
        const task = { ...prior, ...this.describe(id, ev, now), ...(prior ? { startedAt: prior.startedAt } : {}) };
        this.known.set(id, task);
        if (ev.is_backgrounded) this.tasks.set(id, task);
      } else if (ev.subtype === 'task_updated' && id) {
        const patch = (ev.patch && typeof ev.patch === 'object' ? ev.patch : {}) as { is_backgrounded?: unknown; status?: unknown };
        const known = this.known.get(id);
        if (patch.is_backgrounded === true && known) this.tasks.set(id, known);
        if (typeof patch.status === 'string' && patch.status !== 'running' && patch.status !== 'pending') this.tasks.delete(id);
      } else if (ev.subtype === 'task_notification' && id) {
        this.tasks.delete(id);
        this.known.delete(id);
      } else if (ev.subtype === 'background_tasks_changed' && Array.isArray(ev.tasks)) {
        // The CLI's own list is the truth: what it does not name has ended.
        const next = new Map<string, BackgroundTask>();
        for (const raw of ev.tasks as Record<string, unknown>[]) {
          const taskId = typeof raw?.task_id === 'string' ? raw.task_id : undefined;
          if (!taskId) continue;
          const task = this.tasks.get(taskId) ?? this.known.get(taskId) ?? this.describe(taskId, raw, now);
          this.known.set(taskId, task);
          next.set(taskId, task);
        }
        this.tasks = next;
      }
    }
    return this.signature() !== before;
  }

  /** What a task has printed so far (the end of it), as the CLI answered `get_task_output`. Returns whether anything changed. */
  setOutput(taskId: string, output: string, more: boolean, now: number): boolean {
    const task = this.tasks.get(taskId);
    if (!task || (task.output ?? '') === output) return false;
    // Asked every few seconds from the task's start on, so "when it last printed" is right to within that.
    this.replace({ ...task, output, outputMore: more || undefined, ...(output.trim() ? { outputAt: now } : {}) });
    return true;
  }

  get(taskId: string): BackgroundTask | undefined {
    return this.tasks.get(taskId);
  }

  /** The tasks that print something: commands and monitors (an agent's steps are in the conversation). */
  printing(): BackgroundTask[] {
    return [...this.tasks.values()].filter((t) => t.kind !== 'agent');
  }

  /** `canStop`: the process can take requests (it is kept open), so one task can be stopped by itself. */
  state(canStop: boolean): BackgroundState {
    const tasks = [...this.tasks.values()].sort((a, b) => a.startedAt - b.startedAt).map((t) => ({ ...t, ...(canStop && t.kind !== 'agent' ? { canStop: true } : {}) }));
    return { tasks, ...(tasks.length && this.replyEndedAt !== undefined ? { replyEndedAt: this.replyEndedAt } : {}) };
  }

  private replace(task: BackgroundTask): void {
    this.tasks.set(task.id, task);
    this.known.set(task.id, task);
  }

  private signature(): string {
    return JSON.stringify([[...this.tasks.values()], this.tasks.size ? this.replyEndedAt : undefined]);
  }

  private describe(id: string, ev: Record<string, unknown>, now: number): BackgroundTask {
    const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
    const callId = text(ev.tool_use_id);
    const call = callId ? this.calls.get(callId) : undefined;
    const kind = taskKind(text(ev.task_type), call?.tool);
    const command = kind === 'agent' ? undefined : call?.command;
    const label = text(ev.description) ?? call?.description ?? command ?? (kind === 'agent' ? 'Agent' : kind === 'monitor' ? 'Monitor' : 'Background command');
    const outputPath = this.paths.get(id);
    return { id, kind, label, ...(command ? { command } : {}), ...(callId ? { callId } : {}), startedAt: typeof ev.start_time === 'number' && ev.start_time > 0 ? ev.start_time : now, ...(outputPath ? { outputPath } : {}) };
  }

  private noteCalls(ev: Record<string, unknown>): void {
    const content = (ev.message as { content?: unknown } | undefined)?.content;
    if (!Array.isArray(content)) return;
    for (const block of content as { type?: string; id?: string; name?: string; input?: unknown }[]) {
      if (block?.type !== 'tool_use' || !block.id) continue;
      const input = (block.input && typeof block.input === 'object' ? block.input : {}) as Record<string, unknown>;
      const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
      this.calls.set(block.id, { tool: block.name ?? 'tool', command: text(input.command), description: text(input.description) });
    }
  }

  /** A call's result that says where the output of the task it started is written. */
  private noteResults(ev: Record<string, unknown>): void {
    const result = ev.tool_use_result;
    if (!result || typeof result !== 'object') return;
    const r = result as { backgroundTaskId?: unknown; backgroundOutputPath?: unknown };
    if (typeof r.backgroundTaskId !== 'string' || typeof r.backgroundOutputPath !== 'string' || !r.backgroundOutputPath) return;
    this.paths.set(r.backgroundTaskId, r.backgroundOutputPath);
    const task = this.tasks.get(r.backgroundTaskId) ?? this.known.get(r.backgroundTaskId);
    if (!task || task.outputPath === r.backgroundOutputPath) return;
    const next = { ...task, outputPath: r.backgroundOutputPath };
    this.known.set(task.id, next);
    if (this.tasks.has(task.id)) this.tasks.set(task.id, next);
  }
}

/** A Monitor is a `local_bash` task like a background command: the tool that started it tells them apart. */
function taskKind(taskType: string | undefined, tool: string | undefined): BackgroundKind {
  if (tool === 'Monitor' || (taskType ?? '').includes('monitor')) return 'monitor';
  if (taskType === 'local_agent' || tool === 'Task' || tool === 'Agent') return 'agent';
  if (taskType === 'local_bash' || tool === 'Bash') return 'command';
  return 'other';
}
