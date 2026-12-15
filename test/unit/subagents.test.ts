import { describe, expect, it } from 'vitest';
import { AssistantWriter } from '../../src/core/localEngine';
import { ClaudeStreamTranslator } from '../../src/engines/cli/claudeStream';
import { CodexStreamTranslator } from '../../src/engines/cli/codexStream';
import { mapPart } from '../../src/engines/opencode/mapping';
import { mapV2Tool } from '../../src/engines/opencode/mappingV2';
import { SubAgentTracker, hydrateAgents } from '../../src/engines/opencode/subagents';
import { applyMessageEvent } from '../../src/shared/reducer';
import { agentElapsed, agentLabel, agentRows, agentStepsInReply, agentTranscript, agentTurn, agentsAtWork, formatDuration } from '../../src/shared/subagents';
import { clipTranscript } from '../../src/ui/controller';
import { MAX_SUBAGENT_NOTE_CHARS, MAX_SUBAGENT_TOOLS } from '../../src/shared/types';
import type { ChatMessage, EngineEvent, Part, SubAgentRun, ToolPart } from '../../src/shared/types';

const user = (id: string, text = 'go'): ChatMessage => ({ id, sessionId: 's', role: 'user', createdAt: 0, parts: [{ id: `${id}p`, type: 'text', text }] });
const reply = (id: string, parts: Part[]): ChatMessage => ({ id, sessionId: 's', role: 'assistant', createdAt: 1, parts });
const agent = (id: string, sub: Partial<SubAgentRun>, extra: Partial<ToolPart> = {}): ToolPart => ({ id, type: 'tool', tool: 'task', callId: `call_${id}`, status: sub.status === 'running' ? 'running' : 'completed', sub: { status: 'completed', ...sub }, ...extra });

describe('agentTurn', () => {
  it('lists the agents of the latest turn in the order they were started', () => {
    const messages = [
      user('u1'),
      reply('r1', [agent('old', { description: 'An earlier agent' })]),
      user('u2'),
      reply('r2', [{ id: 't', type: 'text', text: 'On it.' }, agent('a', { status: 'running', description: 'Read the docs', type: 'general', tokens: 1200 }, { startedAt: 10 })]),
      reply('r3', [agent('b', { status: 'completed', prompt: 'Summarise   the\nchangelog', result: 'Done.' }, { startedAt: 20, endedAt: 50 })]),
    ];
    const turn = agentTurn(messages, true);
    expect(turn.running).toBe(1);
    expect(turn.agents).toMatchObject([
      { id: 'a', messageId: 'r2', callId: 'call_a', label: 'Read the docs', type: 'general', state: 'running', tokens: 1200, startedAt: 10 },
      { id: 'b', messageId: 'r3', label: 'Summarise the changelog', state: 'completed', result: 'Done.', endedAt: 50 },
    ]);
  });

  it('shows nothing once the conversation has moved on, and ignores what the extension wrote itself', () => {
    const withAgent = [user('u1'), reply('r1', [agent('a', {})])];
    expect(agentTurn([...withAgent, user('u2')], true).agents).toEqual([]);
    expect(agentTurn([...withAgent, user('u2'), reply('r2', [{ id: 't', type: 'text', text: 'hi' }])], false).agents).toEqual([]);
    // `/help` output and the like sit in the list without being part of the conversation.
    const local: ChatMessage = { ...user('local_1', '/help'), id: 'local_1' };
    expect(agentTurn([...withAgent, local, { ...reply('local_2', []), id: 'local_2' }], false).agents).toHaveLength(1);
    expect(agentTurn([], true)).toEqual({ agents: [], running: 0 });
    expect(agentTurn([reply('r0', [agent('a', {})])], false).agents).toHaveLength(1);
  });

  it('calls an agent stopped when it was still running as its session went idle', () => {
    const messages = [user('u'), reply('r', [agent('a', { status: 'running', activity: 'Reading' }), agent('b', { status: 'error' }, { status: 'error', error: 'It ran out of turns.' })])];
    expect(agentTurn(messages, true)).toMatchObject({ running: 1, agents: [{ state: 'running', activity: 'Reading' }, { state: 'error', error: 'It ran out of turns.' }] });
    const idle = agentTurn(messages, false);
    expect(idle.running).toBe(0);
    expect(idle.agents[0]).toMatchObject({ state: 'stopped', activity: undefined });
  });

  it('takes an agent\'s tool calls from its own list, or from the calls in the reply that name it as their parent', () => {
    const own = agent('a', { tools: [{ tool: 'read', title: 'a.ts', status: 'completed' }], toolCount: 7 });
    const child: ToolPart = { id: 'c1', type: 'tool', tool: 'Read', callId: 'x1', parentCallId: 'call_b', status: 'running', title: 'b.ts' };
    const other: ToolPart = { id: 'c2', type: 'tool', tool: 'Bash', callId: 'x2', status: 'completed' };
    const turn = agentTurn([user('u'), reply('r', [own, agent('b', { status: 'running' }), child, other])], true);
    expect(turn.agents[0]).toMatchObject({ toolCount: 7, tools: [{ tool: 'read', title: 'a.ts' }] });
    expect(turn.agents[1]).toMatchObject({ toolCount: 1, tools: [{ tool: 'Read', title: 'b.ts', status: 'running' }] });
  });

  it('falls back to the call\'s output for the report, and names an agent by whatever is known', () => {
    const turn = agentTurn([user('u'), reply('r', [agent('a', { type: 'explore' }, { output: 'From the call.' })])], false);
    expect(turn.agents[0]).toMatchObject({ label: 'explore agent', result: 'From the call.' });
    expect(agentLabel(undefined, undefined, undefined)).toBe('Agent');
    expect(agentLabel('  ', 'x'.repeat(200), 'general')).toHaveLength(80);
  });

  it('keeps the same list object while nothing has agents, so views that depend on it do not redraw', () => {
    expect(agentTurn([user('u')], true)).toBe(agentTurn([user('u2'), reply('r', [])], false));
  });
});

describe('agents started by agents', () => {
  const nested = [
    user('u1'),
    reply('a1', [
      agent('author', { description: 'Author modules 3, 4' }),
      agent('research', { status: 'running', description: 'Research missing concepts', background: true }),
      agent('engines', { description: 'Research engines' }, { parentCallId: 'call_research' }),
      agent('quant', { status: 'running', description: 'Research quantization' }, { parentCallId: 'call_research' }),
      agent('gguf', { description: 'Read the GGUF spec' }, { parentCallId: 'call_quant' }),
      agent('last', { description: 'Author modules 7, 8' }),
      agent('lost', { description: 'Started by a call that is not here' }, { parentCallId: 'call_gone' }),
    ]),
  ];

  it('knows who started each agent, and how many agents each one started', () => {
    const { agents, running } = agentTurn(nested, true);
    expect(agents.map((a) => [a.id, a.parentId, a.children])).toEqual([
      ['author', undefined, 0],
      ['research', undefined, 2],
      ['engines', 'research', 0],
      ['quant', 'research', 1],
      ['gguf', 'quant', 0],
      ['last', undefined, 0],
      ['lost', undefined, 0],
    ]);
    expect(running).toBe(2);
    expect(agents[1].background).toBe(true);
    expect(agents[0].background).toBeUndefined();
    // The agents an agent started are also among its tool calls.
    expect(agents[1].tools.map((t) => t.tool)).toEqual(['task', 'task']);
  });

  it('lays them out as a tree: each agent followed by the ones it started, with the lines that pass by', () => {
    const rows = agentRows(agentTurn(nested, true).agents);
    expect(rows.map((r) => [r.agent.id, r.depth, r.first, r.last, r.rails])).toEqual([
      ['author', 0, true, false, []],
      ['research', 0, false, false, []],
      ['engines', 1, true, false, [0]],
      ['quant', 1, false, true, [0]],
      ['gguf', 2, true, true, [0]],
      ['last', 0, false, false, []],
      ['lost', 0, false, true, []],
    ]);
  });

  it('keeps a flat list flat, and survives agents that name each other or themselves', () => {
    const flat = agentRows(agentTurn([user('u1'), reply('a1', [agent('x', {}), agent('y', {})])], false).agents);
    expect(flat.map((r) => [r.depth, r.first, r.last])).toEqual([[0, true, false], [0, false, true]]);
    const loop = agentTurn([user('u1'), reply('a1', [agent('p', {}, { parentCallId: 'call_q' }), agent('q', {}, { parentCallId: 'call_p' }), agent('self', {}, { parentCallId: 'call_self' })])], false).agents;
    expect(agentRows(loop).map((r) => r.agent.id).sort()).toEqual(['p', 'q', 'self']);
  });
});

describe('agentTranscript', () => {
  const call = (id: string, parent: string, extra: Partial<ToolPart> = {}): ToolPart => ({ id, type: 'tool', tool: 'Read', callId: `call_${id}`, status: 'completed', parentCallId: parent, output: `out ${id}`, ...extra });
  const shape = (parts: Part[]) => parts.map((p) => (p.type === 'text' ? `text:${p.text}` : p.type === 'tool' ? `tool:${p.id}` : p.type === 'notice' ? `notice:${p.text}` : p.type));

  it('puts an agent\'s own text between its calls, where the steps are in the reply (Claude Code)', () => {
    const messages = [
      user('u1'),
      reply('a1', [
        agent('ag', { status: 'completed', result: 'All done.', notes: [{ text: 'I will read both files.', after: 0 }, { text: 'One more.', after: 1 }, { text: 'All done.', after: 2 }] }),
        call('r1', 'call_ag'),
        call('other', 'call_someone_else'),
        call('r2', 'call_ag'),
      ]),
    ];
    const [node] = agentTurn(messages, false).agents;
    expect(agentStepsInReply(messages, node)).toBe(true);
    const t = agentTranscript(messages, node);
    expect(t.source).toBe('reply');
    // In order, with the calls' own outputs; the report is the last thing it wrote, so it is there once.
    expect(shape(t.parts)).toEqual(['text:I will read both files.', 'tool:r1', 'text:One more.', 'tool:r2', 'text:All done.']);
    expect(t.parts[1]).toMatchObject({ output: 'out r1' });
  });

  it('adds the report when it is not what the agent wrote last, and the error of one that failed', () => {
    const messages = [user('u1'), reply('a1', [agent('ag', { status: 'error', notes: [{ text: 'Looking.', after: 0 }] }, { status: 'error', error: 'Ran out of turns.' }), call('r1', 'call_ag')])];
    expect(shape(agentTranscript(messages, agentTurn(messages, false).agents[0]).parts)).toEqual(['text:Looking.', 'tool:r1', 'notice:Ran out of turns.']);
    const done = [user('u1'), reply('a1', [agent('ag', { status: 'completed', result: 'Found it.' }), call('r1', 'call_ag')])];
    expect(shape(agentTranscript(done, agentTurn(done, false).agents[0]).parts)).toEqual(['tool:r1', 'text:Found it.']);
  });

  it('reads the agent\'s own session where it has one (opencode): every step, without the prompt', () => {
    const messages = [user('u1'), reply('a1', [agent('ag', { status: 'completed', sessionId: 'child', result: 'The word is pineapple.', tools: [{ tool: 'read', status: 'completed' }] })])];
    const [node] = agentTurn(messages, false).agents;
    expect(agentStepsInReply(messages, node)).toBe(false);
    const session: ChatMessage[] = [
      user('c1', 'read it'),
      reply('c2', [{ id: 'c2r', type: 'reasoning', text: 'Which file?' }, { id: 'c2t', type: 'tool', tool: 'read', callId: 'x', status: 'completed', output: 'the secret word is pineapple' }]),
      { ...reply('c3', [{ id: 'c3t', type: 'text', text: 'The word is pineapple.' }]), error: undefined },
    ];
    const t = agentTranscript(messages, node, session);
    expect(t.source).toBe('session');
    expect(shape(t.parts)).toEqual(['reasoning', 'tool:c2t', 'text:The word is pineapple.']);
    expect(t.parts[1]).toMatchObject({ output: 'the secret word is pineapple' });
    // A session that ended in an error says so.
    expect(shape(agentTranscript(messages, node, [{ ...reply('c2', []), error: 'The model refused.' }]).parts)).toEqual(['notice:The model refused.', 'text:The word is pineapple.']);
  });

  it('falls back to what is known when the engine reports no steps: the calls by name and the report', () => {
    const messages = [user('u1'), reply('a1', [agent('ag', { status: 'completed', sessionId: 'thread', result: 'Done.', tools: [{ tool: 'shell', title: 'ls', status: 'completed' }] })])];
    const t = agentTranscript(messages, agentTurn(messages, false).agents[0]);
    expect(t.source).toBe('summary');
    expect(t.parts).toMatchObject([{ type: 'tool', tool: 'shell', title: 'ls', status: 'completed' }, { type: 'text', text: 'Done.' }]);
    expect((t.parts[0] as ToolPart).output).toBeUndefined();
  });

  it('cuts long outputs and very long sessions before they are sent to the view', () => {
    const long = reply('c', [{ id: 't', type: 'tool', tool: 'read', callId: 'x', status: 'completed', output: 'x'.repeat(500_000) }, { id: 'txt', type: 'text', text: 'kept' }]);
    const clipped = clipTranscript([long]);
    expect((clipped[0].parts[0] as ToolPart).output!.length).toBeLessThan(61_000);
    expect((clipped[0].parts[0] as ToolPart).output).toMatch(/more characters were not kept\)$/);
    expect(clipped[0].parts[1]).toEqual({ id: 'txt', type: 'text', text: 'kept' });
    expect((long.parts[0] as ToolPart).output).toHaveLength(500_000);
    expect(clipTranscript(Array.from({ length: 400 }, (_, i) => reply(`m${i}`, [])))).toHaveLength(300);
  });
});

describe('formatDuration and agentElapsed', () => {
  it('formats seconds, minutes and hours', () => {
    expect([0, 999, 45_000, 60_000, 211_000, 3_725_000].map(formatDuration)).toEqual(['0s', '1s', '45s', '1m 00s', '3m 31s', '1h 02m']);
  });

  it('counts up for a running agent and stops at its end', () => {
    expect(agentElapsed({ startedAt: 1000, endedAt: 4000, state: 'completed' }, 9000)).toBe(3000);
    expect(agentElapsed({ startedAt: 1000, state: 'running' }, 9000)).toBe(8000);
    expect(agentElapsed({ startedAt: 1000, state: 'stopped' }, 9000)).toBeUndefined();
    expect(agentElapsed({ state: 'running' }, 9000)).toBeUndefined();
  });
});

function writer() {
  const message: ChatMessage = { id: 'm', sessionId: 's', role: 'assistant', createdAt: 0, parts: [] };
  const events: EngineEvent[] = [];
  return { message, events, w: new AssistantWriter(message, (e) => events.push(e)) };
}
const tool = (message: ChatMessage, callId: string) => message.parts.find((p): p is ToolPart => p.type === 'tool' && p.callId === callId)!;

// Event shapes below were captured from Claude Code 2.1.336 (`-p --output-format stream-json --verbose`),
// started with two `Agent` calls; the CLI launched both in the background.
describe('ClaudeStreamTranslator: sub-agents', () => {
  const call = { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 20, cache_creation_input_tokens: 0 };
  const main = (content: unknown[]) => ({ type: 'assistant', message: { id: 'msg_1', model: 'claude-opus-5-5', content, usage: call }, parent_tool_use_id: null });
  const launched = (id: string) => ({ type: 'user', message: { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content: [{ type: 'text', text: 'Async agent launched successfully. (This tool result is internal metadata)\nagentId: af7b' }] }] }, parent_tool_use_id: null });
  const result = (usage: Record<string, number>, cost: number) => ({ type: 'result', subtype: 'success', is_error: false, session_id: 'sess', total_cost_usd: cost, usage });

  it('follows a background agent from launch to report', () => {
    const { message, events, w } = writer();
    const t = new ClaudeStreamTranslator(w);
    const feed: Record<string, unknown>[] = [
      main([{ type: 'tool_use', id: 'toolu_1', name: 'Agent', input: { description: 'Find the word', prompt: 'read it', subagent_type: 'general-purpose' } }]),
      { type: 'system', subtype: 'task_started', task_id: 'af7b', tool_use_id: 'toolu_1', description: 'Find the word', subagent_type: 'general-purpose', is_backgrounded: true, prompt: 'read it' },
      launched('toolu_1'),
      { type: 'assistant', message: { id: 'msg_s1', model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 'toolu_3', name: 'Read', input: { file_path: '/p/hello.txt' } }], usage: call }, parent_tool_use_id: 'toolu_1' },
      { type: 'system', subtype: 'task_progress', task_id: 'af7b', tool_use_id: 'toolu_1', description: 'Reading hello.txt', usage: { total_tokens: 121, tool_uses: 1, duration_ms: 139 }, last_tool_name: 'Read' },
      { type: 'user', message: { role: 'user', content: [{ tool_use_id: 'toolu_3', type: 'tool_result', content: '1\tthe secret word is pineapple' }] }, parent_tool_use_id: 'toolu_1' },
    ];
    for (const ev of feed) t.handle(ev);

    // Launched, not finished: the call keeps running and never shows the note meant for the model.
    expect(tool(message, 'toolu_1')).toMatchObject({
      tool: 'Agent',
      status: 'running',
      title: 'Find the word',
      sub: { status: 'running', type: 'general-purpose', description: 'Find the word', prompt: 'read it', activity: 'Reading hello.txt', tokens: 121, toolCount: 1 },
    });
    expect(tool(message, 'toolu_1').output).toBeUndefined();
    expect(tool(message, 'toolu_1').startedAt).toBeGreaterThan(0);
    // The agent's own call names the call that started the agent.
    expect(tool(message, 'toolu_3')).toMatchObject({ tool: 'Read', parentCallId: 'toolu_1', status: 'completed', output: '1\tthe secret word is pineapple' });
    expect(agentTurn([message], true).agents).toMatchObject([{ label: 'Find the word', state: 'running', tools: [{ tool: 'Read', status: 'completed' }] }]);

    t.handle({ type: 'assistant', message: { id: 'msg_s2', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'The word is pineapple.' }], usage: call }, parent_tool_use_id: 'toolu_1' });
    t.handle({ type: 'system', subtype: 'task_updated', task_id: 'af7b', patch: { status: 'completed', end_time: 1 } });
    expect(tool(message, 'toolu_1').sub!.status).toBe('completed');
    t.handle({ type: 'system', subtype: 'task_notification', task_id: 'af7b', tool_use_id: 'toolu_1', status: 'completed', summary: 'The word is pineapple.', usage: { total_tokens: 150, tool_uses: 1, duration_ms: 322 } });
    expect(tool(message, 'toolu_1')).toMatchObject({ status: 'completed', output: 'The word is pineapple.', sub: { status: 'completed', result: 'The word is pineapple.', tokens: 150, toolCount: 1 } });
    expect(tool(message, 'toolu_1').endedAt).toBeGreaterThan(0);
    // The agent's own words are not part of the reply.
    expect(message.parts.filter((p) => p.type === 'text')).toEqual([]);
    // Every copy handed out stands on its own: a later update did not change an earlier one.
    const firstSeen = events.find((e) => e.type === 'part.updated' && e.part.type === 'tool' && e.part.callId === 'toolu_1') as { part: ToolPart };
    expect(firstSeen.part.sub).toEqual({ status: 'running', type: 'general-purpose', description: 'Find the word', prompt: 'read it' });
  });

  it('follows an agent that an agent started, and says which agents run in the background', () => {
    const { message, w } = writer();
    const t = new ClaudeStreamTranslator(w);
    const feed: Record<string, unknown>[] = [
      main([{ type: 'tool_use', id: 'toolu_1', name: 'Agent', input: { description: 'Research', prompt: 'find what is missing', run_in_background: true } }]),
      launched('toolu_1'),
      { type: 'assistant', message: { id: 'msg_s1', model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 'toolu_2', name: 'Agent', input: { description: 'Research engines', prompt: 'compare the serving engines', subagent_type: 'Explore' } }], usage: call }, parent_tool_use_id: 'toolu_1' },
      { type: 'assistant', message: { id: 'msg_s2', model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 'toolu_3', name: 'WebFetch', input: { url: 'https://example.com' } }], usage: call }, parent_tool_use_id: 'toolu_2' },
      { type: 'user', message: { role: 'user', content: [{ tool_use_id: 'toolu_2', type: 'tool_result', content: 'Three engines compared.' }] }, parent_tool_use_id: 'toolu_1' },
    ];
    for (const ev of feed) t.handle(ev);
    expect(tool(message, 'toolu_1').sub).toMatchObject({ status: 'running', background: true, prompt: 'find what is missing' });
    expect(tool(message, 'toolu_2')).toMatchObject({ parentCallId: 'toolu_1', status: 'completed', sub: { status: 'completed', type: 'Explore', prompt: 'compare the serving engines', toolCount: 1 } });
    expect(tool(message, 'toolu_2').sub!.background).toBeUndefined();
    const { agents } = agentTurn([message], true);
    expect(agents.map((a) => [a.label, a.parentId ? agents.find((x) => x.id === a.parentId)!.label : 'main', a.children, a.state])).toEqual([
      ['Research', 'main', 1, 'running'],
      ['Research engines', 'Research', 0, 'completed'],
    ]);
    expect(agents[1].tools).toMatchObject([{ tool: 'WebFetch' }]);
  });

  it('keeps what an agent wrote between its calls for its transcript, up to a limit, and out of the reply', () => {
    const { message, w } = writer();
    const t = new ClaudeStreamTranslator(w);
    const by = (id: string, content: unknown[]) => ({ type: 'assistant', message: { id, model: 'claude-opus-5-5', content, usage: call }, parent_tool_use_id: 'toolu_1' });
    const feed: Record<string, unknown>[] = [
      main([{ type: 'tool_use', id: 'toolu_1', name: 'Agent', input: { description: 'Find the word', prompt: 'read it' } }]),
      by('s1', [{ type: 'text', text: 'I will read the file.' }]),
      by('s2', [{ type: 'tool_use', id: 'toolu_2', name: 'Read', input: { file_path: '/p/a.txt' } }]),
      { type: 'user', message: { role: 'user', content: [{ tool_use_id: 'toolu_2', type: 'tool_result', content: 'pineapple' }] }, parent_tool_use_id: 'toolu_1' },
      // Text and a call in one message: the text came first.
      by('s3', [{ type: 'text', text: 'One more file.' }, { type: 'tool_use', id: 'toolu_3', name: 'Read', input: { file_path: '/p/b.txt' } }, { type: 'text', text: '   ' }]),
      { type: 'user', message: { role: 'user', content: [{ tool_use_id: 'toolu_3', type: 'tool_result', content: 'mango' }] }, parent_tool_use_id: 'toolu_1' },
      by('s4', [{ type: 'text', text: 'The words are pineapple and mango.' }]),
      { type: 'user', message: { role: 'user', content: [{ tool_use_id: 'toolu_1', type: 'tool_result', content: 'The words are pineapple and mango.' }] }, parent_tool_use_id: null },
    ];
    for (const ev of feed) t.handle(ev);
    expect(tool(message, 'toolu_1').sub!.notes).toEqual([
      { text: 'I will read the file.', after: 0 },
      { text: 'One more file.', after: 1 },
      { text: 'The words are pineapple and mango.', after: 2 },
    ]);
    expect(message.parts.filter((p) => p.type === 'text')).toEqual([]);
    const transcript = agentTranscript([message], agentTurn([message], false).agents[0]);
    expect(transcript.parts.map((p) => (p.type === 'text' ? p.text : p.type === 'tool' ? `${p.tool}: ${p.output}` : p.type))).toEqual(['I will read the file.', 'Read: pineapple', 'One more file.', 'Read: mango', 'The words are pineapple and mango.']);

    // A talkative agent does not grow its part without end.
    t.handle(by('s5', [{ type: 'text', text: 'x'.repeat(MAX_SUBAGENT_NOTE_CHARS * 2) }]));
    t.handle(by('s6', [{ type: 'text', text: 'dropped' }]));
    const notes = tool(message, 'toolu_1').sub!.notes!;
    expect(notes).toHaveLength(4);
    expect(notes[3].text).toMatch(/the rest of this agent's text was not kept\)$/);
    expect(notes.reduce((n, x) => n + x.text.length, 0)).toBeLessThan(MAX_SUBAGENT_NOTE_CHARS + 100);
  });

  it('treats a call that waits for its agent as the agent: done when the call returns', () => {
    const { message, w } = writer();
    const t = new ClaudeStreamTranslator(w);
    t.handle(main([{ type: 'tool_use', id: 'toolu_1', name: 'Task', input: { description: 'Count files', prompt: 'count', subagent_type: 'Explore' } }]));
    t.handle({ type: 'assistant', message: { id: 'msg_s1', content: [{ type: 'tool_use', id: 'toolu_2', name: 'Glob', input: { pattern: '**/*' } }], usage: call }, parent_tool_use_id: 'toolu_1' });
    expect(tool(message, 'toolu_1')).toMatchObject({ status: 'running', sub: { status: 'running', type: 'Explore', toolCount: 1, tokens: 121 } });
    t.handle({ type: 'user', message: { role: 'user', content: [{ tool_use_id: 'toolu_1', type: 'tool_result', content: [{ type: 'text', text: '42 files.' }] }] }, parent_tool_use_id: null });
    expect(tool(message, 'toolu_1')).toMatchObject({ status: 'completed', output: '42 files.', sub: { status: 'completed' } });
    expect(agentTurn([message], false).agents[0]).toMatchObject({ state: 'completed', result: '42 files.' });
  });

  it('reports an agent that failed, and one that could not be started', () => {
    const { message, w } = writer();
    const t = new ClaudeStreamTranslator(w);
    t.handle(main([{ type: 'tool_use', id: 'toolu_1', name: 'Agent', input: { description: 'A', prompt: 'a' } }, { type: 'tool_use', id: 'toolu_2', name: 'Agent', input: { description: 'B', prompt: 'b' } }]));
    t.handle({ type: 'system', subtype: 'task_started', task_id: 't1', tool_use_id: 'toolu_1', is_backgrounded: true });
    t.handle(launched('toolu_1'));
    t.handle({ type: 'system', subtype: 'task_notification', task_id: 't1', tool_use_id: 'toolu_1', status: 'failed', summary: 'It ran out of turns.' });
    t.handle({ type: 'user', message: { role: 'user', content: [{ tool_use_id: 'toolu_2', type: 'tool_result', is_error: true, content: 'No such agent type.' }] }, parent_tool_use_id: null });
    expect(agentTurn([message], false).agents).toMatchObject([
      { label: 'A', state: 'error', error: 'It ran out of turns.' },
      { label: 'B', state: 'error', error: 'No such agent type.' },
    ]);
  });

  it('leaves other tools alone: a call that is not an agent never becomes one', () => {
    const { message, w } = writer();
    const t = new ClaudeStreamTranslator(w);
    t.handle(main([{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'npm test', run_in_background: true } }]));
    t.handle({ type: 'system', subtype: 'task_started', task_id: 'b1', tool_use_id: 'toolu_1', description: 'npm test', task_type: 'local_bash', is_backgrounded: true });
    t.handle({ type: 'assistant', message: { id: 'x', content: [{ type: 'text', text: 'noise' }], usage: call }, parent_tool_use_id: 'toolu_1' });
    t.handle({ type: 'user', message: { role: 'user', content: [{ tool_use_id: 'toolu_1', type: 'tool_result', content: 'Command running in background' }] }, parent_tool_use_id: null });
    t.handle({ type: 'system', subtype: 'task_notification', task_id: 'b1', tool_use_id: 'toolu_1', status: 'completed', summary: 'done' });
    expect(tool(message, 'toolu_1')).toMatchObject({ status: 'completed', output: 'Command running in background' });
    expect(tool(message, 'toolu_1').sub).toBeUndefined();
    expect(agentTurn([message], true).agents).toEqual([]);
  });

  it('adds up the results of a reply that was woken again by its agents; the cost stays a running total', () => {
    const { w } = writer();
    const t = new ClaudeStreamTranslator(w);
    t.handle(result({ input_tokens: 200, output_tokens: 60, cache_read_input_tokens: 40, cache_creation_input_tokens: 0 }, 0.006024));
    t.handle(result({ input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, 0.006024));
    t.handle(result({ input_tokens: 100, output_tokens: 30, cache_read_input_tokens: 20, cache_creation_input_tokens: 0 }, 0.007028));
    expect(w.usage).toEqual({ input: 300, output: 90, reasoning: 0, cacheRead: 60, cacheWrite: 0, cost: 0.007028 });
  });

  it('marks agents that were still running as failed when the reply is stopped', () => {
    const { message, w } = writer();
    const t = new ClaudeStreamTranslator(w);
    t.handle(main([{ type: 'tool_use', id: 'toolu_1', name: 'Agent', input: { description: 'A', prompt: 'a' } }]));
    w.finishOpenTools('Stopped');
    expect(tool(message, 'toolu_1')).toMatchObject({ status: 'error', error: 'Stopped', sub: { status: 'error' } });
  });
});

// Captured from codex-cli 0.174 (`codex exec --json`) with the model calling `multi_agent_v1.spawn_agent`.
describe('CodexStreamTranslator: sub-agents', () => {
  const thread = '01a2422a-f27c-7552-a840-c84df92ec566';
  const spawn = (status: string, receivers: string[]) => ({ id: 'item_1', type: 'collab_tool_call', tool: 'spawn_agent', sender_thread_id: 'main', receiver_thread_ids: receivers, prompt: 'just say hi', agents_states: receivers.length ? { [receivers[0]]: { status: 'pending_init', message: null } } : {}, status });

  it('shows a spawned agent and learns how it ended from the calls that follow', () => {
    const { message, w } = writer();
    const t = new CodexStreamTranslator(w);
    t.handle({ type: 'item.started', item: spawn('in_progress', []) });
    expect(tool(message, 'item_1')).toMatchObject({ tool: 'spawn_agent', status: 'running', title: 'just say hi', sub: { status: 'running', prompt: 'just say hi' } });
    t.handle({ type: 'item.completed', item: spawn('completed', [thread]) });
    expect(tool(message, 'item_1')).toMatchObject({ status: 'completed', sub: { status: 'running', sessionId: thread } });
    expect(agentTurn([message], true).agents).toMatchObject([{ label: 'just say hi', state: 'running' }]);
    // A later call that waits for the agent reports its state.
    t.handle({ type: 'item.completed', item: { id: 'item_2', type: 'collab_tool_call', tool: 'wait', sender_thread_id: 'main', receiver_thread_ids: [thread], prompt: null, agents_states: { [thread]: { status: 'completed', message: 'hi' } }, status: 'completed' } });
    expect(tool(message, 'item_2')).toMatchObject({ tool: 'wait', status: 'completed', title: '1 agent' });
    expect(agentTurn([message], true).agents).toMatchObject([{ state: 'completed', result: 'hi' }]);
  });

  it('reports an agent that could not be started, and one that ended in an error', () => {
    const { message, w } = writer();
    const t = new CodexStreamTranslator(w);
    t.handle({ type: 'item.completed', item: { ...spawn('failed', []), id: 'item_9' } });
    expect(tool(message, 'item_9')).toMatchObject({ status: 'error', sub: { status: 'error' } });
    t.handle({ type: 'item.completed', item: spawn('completed', [thread]) });
    t.handle({ type: 'item.completed', item: { id: 'item_2', type: 'collab_tool_call', tool: 'wait', receiver_thread_ids: [thread], agents_states: { [thread]: { status: 'errored', message: 'model refused' } }, status: 'completed' } });
    expect(tool(message, 'item_1').sub).toMatchObject({ status: 'error', result: 'model refused' });
  });
});

// Part and event shapes captured from opencode 1.19.6 (`task` tool) and OpenCode 2.4.4 (`subagent` tool).
describe('opencode mapping: sub-agents', () => {
  it('reads the agent of an OpenCode 1 task call: what it is for, where it runs, when it ran', () => {
    const state = { status: 'running', title: 'Find the word', input: { description: 'Find the word', prompt: 'read it', subagent_type: 'general' }, metadata: { parentSessionId: 'ses_p', sessionId: 'ses_child', model: { modelID: 'mock-small', providerID: 'mock' } }, time: { start: 100 } };
    const running = mapPart({ id: 'p1', sessionID: 'ses_p', messageID: 'm1', type: 'tool', tool: 'task', callID: 'c1', state }) as ToolPart;
    expect(running).toMatchObject({ status: 'running', startedAt: 100, sub: { status: 'running', type: 'general', description: 'Find the word', prompt: 'read it', sessionId: 'ses_child', model: 'mock-small' } });
    const done = mapPart({ id: 'p1', sessionID: 'ses_p', messageID: 'm1', type: 'tool', tool: 'task', callID: 'c1', state: { ...state, status: 'completed', output: 'pineapple', time: { start: 100, end: 900 } } }) as ToolPart;
    expect(done).toMatchObject({ status: 'completed', endedAt: 900, sub: { status: 'completed' } });
    // Other tools get their times and no agent.
    const read = mapPart({ id: 'p2', sessionID: 'ses_p', messageID: 'm1', type: 'tool', tool: 'read', callID: 'c2', state: { status: 'completed', time: { start: 1, end: 2 } } }) as ToolPart;
    expect(read).toMatchObject({ startedAt: 1, endedAt: 2 });
    expect(read.sub).toBeUndefined();
  });

  it('reads the agent of an OpenCode 2 subagent call, which returns while the agent works on', () => {
    const input = { agent: 'general', description: 'Find the word', prompt: 'read it' };
    const note = [{ type: 'text', text: 'The subagent is working in the background (sessionID: ses_child). You will receive a <background-result> message.' }];
    // Before the child session exists there is nothing to follow yet.
    expect(mapV2Tool('m1', { id: 'c1', name: 'subagent', state: { status: 'running', input } }).sub).toMatchObject({ status: 'running', type: 'general', description: 'Find the word', prompt: 'read it', sessionId: undefined });
    const launched = mapV2Tool('m1', { id: 'c1', name: 'subagent', state: { status: 'completed', input, content: note, metadata: { sessionID: 'ses_child', status: 'running' } }, time: { created: 5, ran: 10, completed: 12 } });
    // The agent is still running, and the note meant for the model is not shown as its output.
    expect(launched).toMatchObject({ status: 'completed', startedAt: 10, sub: { status: 'running', sessionId: 'ses_child' } });
    expect(launched.output).toBeUndefined();
    expect(mapV2Tool('m1', { id: 'c1', name: 'subagent', state: { status: 'error', input, error: { message: 'No such agent' } } })).toMatchObject({ status: 'error', sub: { status: 'error' } });
    expect(mapV2Tool('m1', { id: 'c2', name: 'read', state: { status: 'completed', input: { path: 'a' } } }).sub).toBeUndefined();
  });
});

describe('SubAgentTracker', () => {
  const start = (): { tracker: SubAgentTracker; events: EngineEvent[]; messages: () => ChatMessage[]; parent: ToolPart } => {
    const events: EngineEvent[] = [];
    const tracker = new SubAgentTracker((e) => events.push(e));
    const parent: ToolPart = { id: 'p1', type: 'tool', tool: 'subagent', callId: 'c1', status: 'completed', startedAt: 10, sub: { status: 'running', description: 'Find the word', sessionId: 'ses_child' } };
    return { tracker, events, parent, messages: () => events.reduce((list, e) => applyMessageEvent(list, e, 'ses_p'), [user('u'), reply('m1', [parent])].map((m) => ({ ...m, sessionId: 'ses_p' }))) };
  };

  it('puts what happens in the child session onto the call that started the agent', () => {
    const { tracker, events, parent, messages } = start();
    tracker.child('ses_child');
    // The call keeps spinning while its agent works, although the call itself has returned.
    expect(tracker.parent('ses_p', 'm1', parent)).toMatchObject({ status: 'running', sub: { status: 'running', toolCount: 0, tools: [] } });
    expect(tracker.parent('ses_p', 'm1', { ...parent, id: 'other', sub: undefined })).toEqual({ ...parent, id: 'other', sub: undefined });

    tracker.tool('ses_child', { callId: 'x1', tool: 'read', title: 'hello.txt', status: 'running' });
    tracker.tool('ses_child', { callId: 'x1', tool: 'read', status: 'completed' });
    tracker.tokens('ses_child', 150);
    tracker.text('ses_child', 'The word is pineapple.');
    tracker.status('ses_child', 'completed', 900);
    expect(events.every((e) => e.type === 'part.updated' && e.sessionId === 'ses_p' && e.messageId === 'm1')).toBe(true);
    expect(agentTurn(messages(), true).agents).toMatchObject([{ label: 'Find the word', state: 'completed', tokens: 150, toolCount: 1, tools: [{ tool: 'read', title: 'hello.txt', status: 'completed' }], result: 'The word is pineapple.', startedAt: 10, endedAt: 900 }]);
    const last = (events.at(-1) as { part: ToolPart }).part;
    expect(last).toMatchObject({ status: 'completed', output: 'The word is pineapple.' });
    // A follow-up sets the agent to work again.
    tracker.status('ses_child', 'running', 950);
    expect(agentTurn(messages(), true).agents[0]).toMatchObject({ state: 'running', endedAt: undefined });
    tracker.status('ses_child', 'error', 990);
    expect((events.at(-1) as { part: ToolPart }).part).toMatchObject({ status: 'error', sub: { status: 'error' } });
  });

  it('says nothing for repeated news, for sessions that are not agents, or before it knows the call', () => {
    const { tracker, events, parent } = start();
    tracker.tool('ses_other', { callId: 'x', tool: 'read', status: 'running' });
    tracker.tokens('ses_other', 10);
    tracker.child('ses_child');
    tracker.tool('ses_child', { callId: 'x1', tool: 'read', status: 'running' });
    expect(events).toEqual([]);
    expect(tracker.isChild('ses_child')).toBe(true);
    expect(tracker.isChild('ses_other')).toBe(false);
    expect(tracker.isChild(undefined)).toBe(false);
    // What happened before the call was known is not lost.
    expect(tracker.parent('ses_p', 'm1', parent).sub).toMatchObject({ toolCount: 1, tools: [{ tool: 'read', status: 'running' }] });
    tracker.tool('ses_child', { callId: 'x1', tool: 'read', status: 'running' });
    tracker.tokens('ses_child', 0);
    expect(events).toEqual([]);
    tracker.tokens('ses_child', 150);
    tracker.tokens('ses_child', 150);
    expect(events).toHaveLength(1);
  });

  it('keeps only the latest tool calls of a busy agent, and counts them all', () => {
    const { tracker, parent } = start();
    tracker.parent('ses_p', 'm1', parent);
    for (let i = 0; i < MAX_SUBAGENT_TOOLS + 15; i++) tracker.tool('ses_child', { callId: `x${i}`, tool: 'read', title: `f${i}`, status: 'completed' });
    const sub = tracker.parent('ses_p', 'm1', parent).sub!;
    expect(sub.toolCount).toBe(MAX_SUBAGENT_TOOLS + 15);
    expect(sub.tools).toHaveLength(MAX_SUBAGENT_TOOLS);
    expect(sub.tools!.at(-1)!.title).toBe(`f${MAX_SUBAGENT_TOOLS + 14}`);
  });
});

describe('hydrateAgents', () => {
  const child = (text: string): ChatMessage[] => [
    { ...user('cu', 'read it'), sessionId: 'ses_child' },
    { ...reply('c1', [{ id: 't1', type: 'tool', tool: 'read', callId: 'x', status: 'completed', title: 'hello.txt' }]), sessionId: 'ses_child', contextTokens: 150 },
    { ...reply('c2', [{ id: 't2', type: 'text', text }]), sessionId: 'ses_child', contextTokens: 310, completedAt: 900 },
  ];

  it('fills in what agents did from their own sessions', async () => {
    const waited = agent('a', { status: 'completed', sessionId: 'ses_a', description: 'Waited for' }, { output: '<task_result>pineapple</task_result>', endedAt: 500 });
    const background = agent('b', { status: 'running', sessionId: 'ses_b', description: 'In the background' }, { status: 'completed', output: undefined });
    const stillAtWork = agent('c', { status: 'running', sessionId: 'ses_c' }, { status: 'completed' });
    const unreadable = agent('d', { status: 'completed', sessionId: 'ses_gone' });
    const messages = [user('u'), reply('r', [waited, background, stillAtWork, unreadable, agent('e', { status: 'completed' })])];
    const asked: string[] = [];
    await hydrateAgents(messages, async (id) => {
      asked.push(id);
      if (id === 'ses_gone') throw new Error('404');
      // OpenCode 1 says nothing about the child's state (the call does); OpenCode 2 does.
      return { messages: child(`report of ${id}`), status: id === 'ses_a' ? undefined : id === 'ses_b' ? 'completed' : 'running' };
    });
    expect(asked.sort()).toEqual(['ses_a', 'ses_b', 'ses_c', 'ses_gone']);
    const [a, b, c, d] = agentTurn(messages, true).agents;
    expect(a).toMatchObject({ state: 'completed', tokens: 310, toolCount: 1, tools: [{ tool: 'read', title: 'hello.txt' }], result: '<task_result>pineapple</task_result>', endedAt: 500 });
    expect(b).toMatchObject({ state: 'completed', tokens: 310, result: 'report of ses_b', endedAt: 900 });
    expect((messages[1].parts[1] as ToolPart).status).toBe('completed');
    expect(c).toMatchObject({ state: 'running', toolCount: 1, endedAt: undefined });
    expect((messages[1].parts[2] as ToolPart).status).toBe('running');
    expect(d).toMatchObject({ state: 'completed', toolCount: 0 });
  });

  it('reads nothing for a conversation without agents, and only the latest ones of a long one', async () => {
    let calls = 0;
    const load = async () => (calls++, { messages: [] });
    await hydrateAgents([user('u'), reply('r', [{ id: 't', type: 'text', text: 'hi' }])], load);
    expect(calls).toBe(0);
    await hydrateAgents([user('u'), reply('r', Array.from({ length: 40 }, (_, i) => agent(`a${i}`, { sessionId: `ses_${i}` })))], load);
    expect(calls).toBe(12);
  });
});

describe('agentsAtWork: whether the latest turn still waits for an agent', () => {
  const user = (id: string): ChatMessage => ({ id, sessionId: 's', role: 'user', createdAt: 1, parts: [{ id: `${id}p`, type: 'text', text: 'go' }] });
  const call = (id: string, status: ToolPart['status'], sub?: ToolPart['sub']): ToolPart => ({ id, type: 'tool', tool: 'task', callId: id, status, sub });
  const reply = (id: string, parts: ChatMessage['parts'], error?: string): ChatMessage => ({ id, sessionId: 's', role: 'assistant', createdAt: 2, parts, error });

  it('is true while a call that started an agent runs with its agent', () => {
    expect(agentsAtWork([user('u'), reply('a', [call('c1', 'running', { status: 'running' })]), reply('b', [{ id: 't', type: 'text', text: 'Started.' }])])).toBe(true);
    expect(agentsAtWork([user('u'), reply('a', [call('c1', 'pending', { status: 'running' })])])).toBe(true);
  });

  it('is false once every agent has reported, and for calls that are not agents', () => {
    expect(agentsAtWork([user('u'), reply('a', [call('c1', 'completed', { status: 'completed' })])])).toBe(false);
    expect(agentsAtWork([user('u'), reply('a', [call('c1', 'running')])])).toBe(false);
    expect(agentsAtWork([])).toBe(false);
  });

  it('does not count an agent the model left running after its call returned (no report will end the turn)', () => {
    expect(agentsAtWork([user('u'), reply('a', [call('c1', 'completed', { status: 'running' })])])).toBe(false);
  });

  it('looks at the latest turn only, and not at a turn that failed', () => {
    expect(agentsAtWork([user('u'), reply('a', [call('c1', 'running', { status: 'running' })]), user('u2'), reply('b', [{ id: 't', type: 'text', text: 'Hi' }])])).toBe(false);
    expect(agentsAtWork([user('u'), reply('a', [call('c1', 'running', { status: 'running' })], 'refused')])).toBe(false);
    expect(agentsAtWork([user('u'), reply('a', [call('c1', 'running', { status: 'running' })]), user('u2')])).toBe(false);
  });
});
