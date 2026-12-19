import { describe, expect, it } from 'vitest';
import { ClaudeBackground } from '../../src/engines/cli/claudeBackground';

// Event shapes and their order as Claude Code 2.1.352 writes them (`--output-format stream-json`,
// CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1) for a Bash call with `run_in_background` and for a Monitor.
const call = (id: string, name: string, input: Record<string, unknown>, parent: string | null = null) => ({ type: 'assistant', parent_tool_use_id: parent, message: { id: `msg_${id}`, role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
const listed = (...tasks: Record<string, unknown>[]) => ({ type: 'system', subtype: 'background_tasks_changed', tasks });
const started = (task_id: string, tool_use_id: string, extra: Record<string, unknown> = {}) => ({ type: 'system', subtype: 'task_started', task_id, run_id: `run-${task_id}`, tool_use_id, description: 'count slowly', is_backgrounded: true, task_type: 'local_bash', ...extra });
const launched = (tool_use_id: string, task_id: string, file: string) => ({
  type: 'user',
  parent_tool_use_id: null,
  message: { role: 'user', content: [{ tool_use_id, type: 'tool_result', content: `Command running in background with ID: ${task_id}. Output is being written to: ${file}.`, is_error: false }] },
  tool_use_result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: task_id, backgroundOutputPath: file },
});
const text = { type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_t', role: 'assistant', content: [{ type: 'text', text: 'Started it.' }] } };
const result = { type: 'result', subtype: 'success' };
const ended = (task_id: string, status = 'completed') => ({ type: 'system', subtype: 'task_notification', task_id, status, summary: 'count slowly', output_file: '/tmp/x.output' });

/** Feed events one second apart from `at`, returning which of them changed the state. */
function feed(bg: ClaudeBackground, events: Record<string, unknown>[], at = 1000): boolean[] {
  return events.map((ev, i) => bg.feed(ev, at + i * 1000));
}

describe('ClaudeBackground', () => {
  it('a command started in the background: listed with its command line and output file, and the reply\'s end starts the wait', () => {
    const bg = new ClaudeBackground();
    const changed = feed(bg, [
      { type: 'system', subtype: 'init' },
      call('toolu_1', 'Bash', { command: 'gh run watch 21754 --exit-status', description: 'Watch the CI run', run_in_background: true }),
      listed({ task_id: 'bk98', run_id: 'r1', task_type: 'local_bash', description: 'Watch the CI run', start_time: 777 }),
      started('bk98', 'toolu_1', { description: 'Watch the CI run' }),
      launched('toolu_1', 'bk98', '/tmp/claude/tasks/bk98.output'),
      text,
      result,
    ]);
    expect(changed).toEqual([false, false, true, true, true, false, true]);
    expect(bg.state(true)).toEqual({
      tasks: [{ id: 'bk98', kind: 'command', label: 'Watch the CI run', command: 'gh run watch 21754 --exit-status', callId: 'toolu_1', startedAt: 777, outputPath: '/tmp/claude/tasks/bk98.output', canStop: true }],
      replyEndedAt: 7000,
    });
    // A process that takes no requests cannot stop one task by itself.
    expect(bg.state(false).tasks[0].canStop).toBeUndefined();
  });

  it('while the model still answers there is no wait, and a report that wakes it ends the wait', () => {
    const bg = new ClaudeBackground();
    feed(bg, [call('toolu_1', 'Bash', { command: 'sleep 60', run_in_background: true }), started('t1', 'toolu_1')]);
    expect(bg.state(true).replyEndedAt).toBeUndefined();
    expect(bg.feed(result, 5000)).toBe(true);
    expect(bg.state(true).replyEndedAt).toBe(5000);
    // The model answers again (a Monitor event woke it): working, then waiting again from the new end.
    expect(bg.feed({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start' } }, 6000)).toBe(true);
    expect(bg.state(true).replyEndedAt).toBeUndefined();
    expect(bg.feed(text, 6500)).toBe(false);
    bg.feed(result, 8000);
    expect(bg.state(true).replyEndedAt).toBe(8000);
    // A sub-agent's own model calls do not wake the conversation's model.
    expect(bg.feed({ type: 'assistant', parent_tool_use_id: 'toolu_9', message: { content: [] } }, 9000)).toBe(false);
    expect(bg.state(true).replyEndedAt).toBe(8000);
  });

  it('a task that ends leaves the list; with none left there is nothing to wait for', () => {
    const bg = new ClaudeBackground();
    feed(bg, [call('toolu_1', 'Bash', { command: 'a', run_in_background: true }), started('t1', 'toolu_1'), call('toolu_2', 'Bash', { command: 'b', run_in_background: true }), started('t2', 'toolu_2'), result]);
    expect(bg.state(true).tasks.map((t) => t.command)).toEqual(['a', 'b']);
    expect(bg.feed(ended('t1'), 9000)).toBe(true);
    expect(bg.state(true).tasks.map((t) => t.id)).toEqual(['t2']);
    expect(bg.feed(listed(), 9500)).toBe(true);
    expect(bg.state(true)).toEqual({ tasks: [] });
    // Said again: nothing new.
    expect(bg.feed(listed(), 9600)).toBe(false);
  });

  it('the CLI\'s own list is the truth: a task it no longer names has ended, one it names is listed even without its start', () => {
    const bg = new ClaudeBackground();
    feed(bg, [call('toolu_1', 'Bash', { command: 'a', run_in_background: true }), started('t1', 'toolu_1')]);
    bg.feed(listed({ task_id: 't7', task_type: 'local_bash', description: 'Rebuild on change', start_time: 4242 }), 3000);
    expect(bg.state(false).tasks).toEqual([{ id: 't7', kind: 'command', label: 'Rebuild on change', startedAt: 4242 }]);
  });

  it('a Monitor is a local_bash task too: the tool that started it tells them apart; agents are agents', () => {
    const bg = new ClaudeBackground();
    feed(bg, [
      call('toolu_m', 'Monitor', { command: 'tail -f build.log', description: 'watch the build' }),
      started('m1', 'toolu_m', { description: 'watch the build' }),
      call('toolu_a', 'Agent', { description: 'Research', prompt: 'find it', run_in_background: true }),
      started('a1', 'toolu_a', { description: 'Research', task_type: 'local_agent' }),
    ]);
    expect(bg.state(true).tasks.map((t) => [t.id, t.kind, t.canStop, t.command])).toEqual([
      ['m1', 'monitor', true, 'tail -f build.log'],
      // An agent is not stopped from here, and its prompt is not a command line.
      ['a1', 'agent', undefined, undefined],
    ]);
    expect(bg.printing().map((t) => t.id)).toEqual(['m1']);
  });

  it('a foreground call that is moved to the background later joins the list then', () => {
    const bg = new ClaudeBackground();
    feed(bg, [call('toolu_1', 'Bash', { command: 'npm run build' }), started('t1', 'toolu_1', { is_backgrounded: false })]);
    expect(bg.state(true).tasks).toEqual([]);
    expect(bg.feed({ type: 'system', subtype: 'task_updated', task_id: 't1', patch: { is_backgrounded: true } }, 5000)).toBe(true);
    expect(bg.state(true).tasks.map((t) => t.command)).toEqual(['npm run build']);
    // Killed (stop_task): gone before the notification says so.
    expect(bg.feed({ type: 'system', subtype: 'task_updated', task_id: 't1', patch: { status: 'killed', end_time: 1 } }, 6000)).toBe(true);
    expect(bg.state(true).tasks).toEqual([]);
  });

  it('output: kept with the time it was last seen to change', () => {
    const bg = new ClaudeBackground();
    feed(bg, [call('toolu_1', 'Bash', { command: 'a', run_in_background: true }), started('t1', 'toolu_1')]);
    expect(bg.setOutput('t1', '', false, 3000)).toBe(false);
    expect(bg.setOutput('t1', 'line 1\n', false, 4000)).toBe(true);
    expect(bg.get('t1')).toMatchObject({ output: 'line 1\n', outputAt: 4000 });
    // Asked again with nothing new: the time stays.
    expect(bg.setOutput('t1', 'line 1\n', false, 8000)).toBe(false);
    expect(bg.get('t1')!.outputAt).toBe(4000);
    expect(bg.setOutput('t1', 'line 1\nline 2\n', true, 9000)).toBe(true);
    expect(bg.state(true).tasks[0]).toMatchObject({ output: 'line 1\nline 2\n', outputAt: 9000, outputMore: true });
    // Not for a task that has gone.
    expect(bg.setOutput('nope', 'x', false, 1)).toBe(false);
  });

  it('events without a task id, and other system events, change nothing', () => {
    const bg = new ClaudeBackground();
    expect(feed(bg, [{ type: 'system', subtype: 'task_started', is_backgrounded: true }, { type: 'system', subtype: 'session_state_changed', state: 'idle' }, { type: 'keep_alive' }, { type: 'user', message: { content: 'hi' } }, result])).toEqual([false, false, false, false, false]);
    expect(bg.state(true)).toEqual({ tasks: [] });
  });
});
