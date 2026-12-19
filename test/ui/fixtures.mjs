// View states used by the UI tests. They mirror what the extension host sends to the webview.
const now = Date.now();
const usage = (input, output, extra = {}) => ({ input, output, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0, ...extra });

export const commands = [
  ['new', 'Start a new session'], ['sessions', 'Switch to another session'], ['model', 'Choose the model', '[name]'], ['agent', 'Choose the agent', '[name]'],
  ['engine', 'Switch engine (opencode, BYOK, Claude Code, Codex, Copilot)', '[name]'], ['mcp', 'Show MCP servers and toggle them'], ['usage', 'Show token usage for this session and overall'],
  ['attach', 'Attach files to the next message'], ['compact', 'Summarize the conversation to free up context'], ['undo', 'Revert the last message and its file changes'],
  ['share', 'Create a share link for this session'], ['help', 'List available commands'],
  ['move', 'Dock the chat left, right, or open it as an editor tab', '[left|right|editor]'], ['zoom', 'Make the chat text larger or smaller', '[in|out|reset|120%]'],
].map(([name, description, argumentHint]) => ({ name, description, source: 'builtin', argumentHint }))
  .concat([{ name: 'review', description: 'review changes [commit|branch|pr], defaults to uncommitted', source: 'engine', argumentHint: '[arguments]' }, { name: 'greet', description: 'Greet someone', source: 'engine', argumentHint: '[arguments]' }]);

export const base = {
  engine: 'opencode',
  engines: [
    { engine: 'opencode', state: 'ready', version: '1.19.6' },
    { engine: 'direct', state: 'ready' },
    { engine: 'claude-code', state: 'ready', version: '2.1.328' },
    { engine: 'codex', state: 'unavailable', detail: 'Codex CLI not found.' },
    { engine: 'vscode-lm', state: 'idle' },
  ],
  capabilities: { agents: true, fork: true, forkAt: true, rewind: true, checkpointed: false, share: true, undo: true, compact: true, images: true, mcpToggle: true, permissions: true, providerAuth: true, remoteSessions: true, steer: true },
  folder: '/work/app',
  sessions: [
    { id: 'ses_1', engine: 'opencode', title: 'Refactor the auth middleware', createdAt: now - 3600_000, updatedAt: now - 120_000 },
    { id: 'ses_2', engine: 'opencode', title: 'Why is the CI job flaky?', createdAt: now - 86400_000, updatedAt: now - 5 * 3600_000 },
    { id: 'ses_3', engine: 'opencode', title: 'Write tests for the usage ledger', createdAt: now - 3 * 86400_000, updatedAt: now - 2 * 86400_000 },
  ],
  sessionId: undefined,
  bookmarks: [],
  messages: [],
  activity: 'idle',
  activityDetail: undefined,
  background: { tasks: [] },
  agentsWaitingSince: undefined,
  providers: [
    { id: 'anthropic', name: 'Anthropic', connected: true, signIn: 'Subscription sign-in', account: 'you@example.com', models: [{ providerId: 'anthropic', modelId: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', contextWindow: 1000000 }, { providerId: 'anthropic', modelId: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', contextWindow: 200000 }] },
    { id: 'openrouter', name: 'OpenRouter', connected: true, models: [{ providerId: 'openrouter', modelId: 'qwen/qwen3-coder', name: 'Qwen3 Coder', contextWindow: 262144 }] },
    { id: 'ollama', name: 'Ollama (local)', connected: true, models: [{ providerId: 'ollama', modelId: 'llama3.3:70b', name: 'llama3.3:70b' }] },
  ],
  model: { providerId: 'anthropic', modelId: 'claude-sonnet-5-5' },
  effort: undefined,
  agents: [{ name: 'build', description: 'The default agent.' }, { name: 'plan', description: 'Plan mode. Disallows all edit tools.' }],
  agent: 'build',
  commands,
  mcp: [
    { name: 'github', status: 'connected', enabled: true, canToggle: true, source: 'opencode', toolCount: 26 },
    { name: 'postgres', status: 'disabled', enabled: false, canToggle: true, source: 'opencode' },
    { name: 'sentry', status: 'failed', enabled: true, canToggle: true, source: 'opencode', error: 'Connection closed: spawn sentry-mcp ENOENT' },
    { name: 'linear', status: 'needs_auth', enabled: true, canToggle: true, source: 'opencode' },
  ],
  attachments: [],
  permissions: [],
  questions: [],
  scheduled: [],
  sessionUsage: undefined,
  usage: undefined,
  avatar: { enabled: true, style: 'buddy', moves: 'all' },
  companionCue: undefined,
  zoom: 1,
  htmlPreview: true,
  providerColors: true,
  activeFile: undefined,
  trusted: true,
  canRetry: false,
  recentModels: [],
  auth: undefined,
  approvals: 'ask',
  otherSessions: [],
  allSessions: undefined,
  peek: undefined,
  suggestion: undefined,
  panel: { name: 'none', nonce: 0 },
  diagnostics: '- OpenHub: 0.5.0\n- Editor: Visual Studio Code 1.106.0 (desktop)\n- OS: macOS arm64 (25.1.0)\n- Engine: opencode, ready (1.2.0)\n- Model: anthropic/claude-sonnet-5-5\n- Approvals: ask\n- Companion: buddy (webgl)\n- Workspace trusted: yes',
  feedbackDraft: undefined,
  notice: undefined,
  loading: false,
  modelList: { state: 'ready' },
  attention: [],
  notify: { levels: { approval: 'desktop', question: 'desktop', finished: 'vscode', failed: 'vscode' }, sound: false, badgeUnseen: true },
  keepAwake: { mode: 'agents', hours: 3, screen: false, holding: false },
  steering: [],
  steered: [],
  steerNoAsk: [],
  changes: { turns: [], session: [] },
  worktrees: { available: false, list: [] },
  compare: { runs: [] },
  plan: undefined,
  workflow: { budget: { monthly: 0, warnAt: [70, 85], countSubscriptions: false, askAtLimit: true, perProvider: {} }, spend: undefined, budgetCard: undefined, debug: undefined, lastTests: undefined, testCard: undefined, goal: undefined, goalDefaults: { check: 'npm test', maxRounds: 5, maxCost: 2 } },
  sessionMarks: {},
  fileLinks: 'side',
  changesCardOpen: false,
  secrets: { check: true, extraPatterns: [], ignore: [], local: false, save: { ok: true }, saved: [], asks: [] },
  guard: {
    envClean: true, notices: {}, hint: undefined, allowed: [], protectedOn: true,
    patterns: ['.env', '.env.*', '*.pem', '*.key', 'id_rsa*', 'id_ed25519*', '~/.ssh/*', '~/.aws/credentials', '~/.config/gh/hosts.yml', '.npmrc', '.netrc', '.pypirc'],
    home: '/home/me',
    engines: {
      opencode: { level: 'blocked', note: 'Its file tools are refused', allowOnce: true },
      'claude-code': { level: 'blocked', note: 'Its file tools are refused', allowOnce: false },
      'vscode-lm': { level: 'blocked', note: 'Through MCP tools, refused', allowOnce: true },
      direct: { level: 'blocked', note: 'Through MCP tools, refused', allowOnce: true },
      codex: { level: 'none', note: "Codex doesn't ask OpenHub. Keep its sandbox on.", allowOnce: false },
    },
    guardOn: true, stops: [], codexInfoSeen: [], codexSandbox: 'workspace-write',
  },
  dictation: {
    addon: 'absent', addonError: undefined,
    settings: { showButton: true, source: 'local', model: 'nemotron-en', language: '', whenStopped: 'keep', autoFallback: true, useHotwords: false, byok: { provider: 'openai', baseUrl: '', model: '' } },
    status: undefined, welcome: false, card: undefined, download: undefined, recording: undefined, line: undefined, test: undefined,
    key: { saved: false, shared: false }, vscodeLanguage: 'en', shortcut: 'Ctrl+Shift+Space',
  },
  newFeatures: [],
  git: { mode: 'off', workspaceScoped: false, checkPullRequests: true, outside: false, removed: 0, userPatterns: [], notes: [] },
  agentSetup: { offer: false, scope: 'user', hasProject: true, engines: [], installed: [], found: [], tools: {} },
};

const md = `The middleware re-validates the token on every request. Two changes fix it:

1. Cache the decoded claims on \`req.auth\`
2. Skip validation for the health check

\`\`\`ts
export function auth(req: Request, res: Response, next: NextFunction) {
  if (req.path === '/healthz') return next();
  req.auth ??= verify(req.headers.authorization); // cached
  next();
}
\`\`\`

See [src/middleware/auth.ts](src/middleware/auth.ts) and the [Express docs](https://expressjs.com/en/guide/using-middleware.html).

| Route | Before | After |
|---|---|---|
| /api/users | 41 ms | 12 ms |`;

export const conversation = {
  ...base,
  sessionId: 'ses_1',
  messages: [
    { id: 'm1', sessionId: 'ses_1', role: 'user', createdAt: now - 60_000, parts: [{ id: 'p1', type: 'text', text: 'Why is every request so slow after the auth change?' }, { id: 'p1f', type: 'file', filename: 'src/middleware/auth.ts', mime: 'text/plain', url: 'file:///work/app/src/middleware/auth.ts' }] },
    {
      id: 'm2', sessionId: 'ses_1', role: 'assistant', createdAt: now - 59_000, completedAt: now - 40_000, model: { providerId: 'anthropic', modelId: 'claude-sonnet-5-5' }, agent: 'build',
      usage: usage(8240, 612, { cacheRead: 15200, reasoning: 240, cost: 0.0412 }),
      parts: [
        { id: 'p2', type: 'reasoning', text: 'The user changed auth; check where verify() is called.' },
        { id: 'p3', type: 'tool', tool: 'grep', callId: 'c1', status: 'completed', title: 'verify\\(', input: { pattern: 'verify\\(' }, output: 'src/middleware/auth.ts:14\nsrc/routes/users.ts:9' },
        { id: 'p4', type: 'tool', tool: 'bash', callId: 'c2', status: 'error', title: 'npm run bench', input: { command: 'npm run bench' }, error: 'Missing script: "bench"' },
        { id: 'p5', type: 'text', text: md },
      ],
    },
  ],
  sessionUsage: { engine: 'opencode', sessionId: 'ses_1', title: 'Refactor the auth middleware', updatedAt: now, usage: usage(8240, 612, { cacheRead: 15200, reasoning: 240, cost: 0.0412 }), messages: 1, byModel: [{ engine: 'opencode', providerId: 'anthropic', modelId: 'claude-sonnet-5-5', usage: usage(8240, 612, { cacheRead: 15200, reasoning: 240, cost: 0.0412 }), messages: 1 }] },
};

/**
 * A reply that started three sub-agents: one has reported, two are still at work. The first
 * keeps its tool calls on its own part (opencode), the second in the reply (Claude Code).
 * The times are relative to `now`, so the state is made when a test needs it.
 */
export const agentsState = (now = Date.now()) => ({
  ...base,
  engine: 'claude-code',
  capabilities: { ...base.capabilities, agents: false, share: false, providerAuth: false, remoteSessions: false },
  agents: [],
  agent: undefined,
  sessionId: 'ses_1',
  activity: 'busy',
  model: { providerId: 'claude-code', modelId: 'claude-opus-5-5' },
  providers: [{ id: 'claude-code', name: 'Claude Code', connected: true, models: [{ providerId: 'claude-code', modelId: 'claude-opus-5-5', name: 'Opus 5.5', contextWindow: 1000000 }] }],
  messages: [
    { id: 'a1', sessionId: 'ses_1', role: 'user', createdAt: now - 400_000, parts: [{ id: 'a1p', type: 'text', text: 'Read the harness engineering course and write a beginner-friendly primer I can share with my peers.' }] },
    { id: 'a0', sessionId: 'ses_1', role: 'assistant', createdAt: now - 399_000, completedAt: now - 398_000, model: { providerId: 'claude-code', modelId: 'claude-opus-5-5' }, usage: usage(900, 400, { cacheRead: 97_300 }), contextTokens: 98_600, calls: 1, parts: [{ id: 'a0p', type: 'text', text: 'I will split the reading across three agents and write the pages once their notes are in.' }] },
    {
      id: 'a2', sessionId: 'ses_1', role: 'assistant', createdAt: now - 397_000, model: { providerId: 'claude-code', modelId: 'claude-opus-5-5' },
      parts: [
        {
          id: 'ag1', type: 'tool', tool: 'Agent', callId: 'call_ag1', status: 'completed', title: 'Read WalkingLabs lectures 1-7', input: { description: 'Read WalkingLabs lectures 1-7' }, output: 'Notes on lectures 1 to 7.', startedAt: now - 396_000, endedAt: now - 185_000,
          sub: { status: 'completed', type: 'general-purpose', sessionId: 'ses_child1', description: 'Read WalkingLabs lectures 1-7', prompt: 'Read lectures 1 to 7 of the course and take notes on every concept, with one example each.', tokens: 90_800, toolCount: 41, tools: [{ tool: 'WebFetch', title: 'https://walkinglabs.github.io/learn-harness-engineering/en/lecture-6', status: 'completed' }, { tool: 'WebFetch', title: 'https://walkinglabs.github.io/learn-harness-engineering/en/lecture-7', status: 'completed' }, { tool: 'Write', title: 'notes/lectures-1-7.md', status: 'completed' }], result: 'Notes on lectures 1 to 7 are in notes/lectures-1-7.md: 23 concepts, each with one example.' },
        },
        {
          id: 'ag2', type: 'tool', tool: 'Agent', callId: 'call_ag2', status: 'running', title: 'Read WalkingLabs lectures 8-14 and extras', input: { description: 'Read WalkingLabs lectures 8-14 and extras' }, startedAt: now - 224_000,
          sub: { status: 'running', type: 'general-purpose', description: 'Read WalkingLabs lectures 8-14 and extras', prompt: 'Read lectures 8 to 14 and the extra material, and take notes on every concept.', tokens: 119_600, toolCount: 2, activity: 'Fetching lecture 12', model: 'claude-sonnet-5-5', notes: [{ text: 'I will start with **lecture 11**, then the extras.', after: 0 }, { text: 'Lecture 11 is about evaluation harnesses. On to lecture 12.', after: 1 }] },
        },
        { id: 'ag2t1', type: 'tool', tool: 'WebFetch', callId: 'call_x1', parentCallId: 'call_ag2', status: 'completed', title: 'https://walkinglabs.github.io/learn-harness-engineering/en/lecture-11', input: { url: 'https://walkinglabs.github.io/learn-harness-engineering/en/lecture-11' }, output: 'Lecture 11: evaluation harnesses. A harness runs the same task many times and scores each run.' },
        { id: 'ag2t2', type: 'tool', tool: 'WebFetch', callId: 'call_x2', parentCallId: 'call_ag2', status: 'running', title: 'https://walkinglabs.github.io/learn-harness-engineering/en/lecture-12' },
        {
          id: 'ag3', type: 'tool', tool: 'Agent', callId: 'call_ag3', status: 'running', title: 'Research external harness engineering sources', input: { description: 'Research external harness engineering sources' }, startedAt: now - 224_000,
          sub: { status: 'running', type: 'Explore', description: 'Research external harness engineering sources', prompt: 'Find what OpenAI, Anthropic and Google have published on harness engineering.', tokens: 92_500 },
        },
      ],
    },
  ],
});

/**
 * A reply whose agents started agents of their own (Claude Code): three the conversation
 * started, the second of which started three, one of which started one more.
 */
export const nestedAgentsState = (now = Date.now()) => {
  const s = agentsState(now);
  const call = (id, description, sub, extra = {}) => ({ id, type: 'tool', tool: 'Agent', callId: `call_${id}`, status: sub.status, title: description, input: { description }, startedAt: now - 130_000, ...(sub.status === 'completed' ? { endedAt: now - 20_000, output: 'Done.' } : {}), ...extra, sub: { type: 'general-purpose', description, ...sub } });
  const parts = s.messages[2].parts;
  const at = parts.findIndex((p) => p.id === 'ag3');
  parts[1].sub.background = true;
  parts.splice(
    at,
    0,
    call('n1', 'Research engines serving options', { status: 'completed', tokens: 96_800, prompt: 'Compare vLLM, TGI, llama.cpp and Ollama as serving engines.\n\nFor each one: what it is for, how it batches requests, and what a beginner gets wrong.\nWrite the findings to research/engines.md. Do not edit any source code.', result: 'Findings are in research/engines.md.' }, { parentCallId: 'call_ag2' }),
    call('n2', 'Research quantization formats', { status: 'running', tokens: 95_100, activity: 'Reading the GGUF spec', prompt: 'Explain GGUF, AWQ and GPTQ for beginners.' }, { parentCallId: 'call_ag2' }),
    call('n3', 'Read the GGUF spec', { status: 'running', tokens: 12_400, type: 'Explore', prompt: 'Read the GGUF spec and list the quantization types it names.' }, { parentCallId: 'call_n2' }),
    call('n4', 'Research sampling and API settings', { status: 'completed', tokens: 67_900, prompt: 'List every sampling setting an OpenAI-compatible API exposes.' }, { parentCallId: 'call_ag2' }),
  );
  return s;
};

/**
 * A reply with one step of every kind, drawn as a timeline: thinking, a file read, commands
 * (one short, one with a very long output, one that failed), an edit, an MCP tool and a
 * step that is still running. The model is opencode's own, so the accent is opencode's.
 */
export const stepsState = (now = Date.now()) => ({
  ...base,
  sessionId: 'ses_1',
  activity: 'busy',
  model: { providerId: 'opencode', modelId: 'big-pickle' },
  messages: [
    { id: 's1', sessionId: 'ses_1', role: 'user', createdAt: now - 60_000, parts: [{ id: 's1p', type: 'text', text: 'Why is every request so slow after the auth change?' }] },
    {
      id: 's2', sessionId: 'ses_1', role: 'assistant', createdAt: now - 59_000, model: { providerId: 'opencode', modelId: 'big-pickle' },
      parts: [
        { id: 'st1', type: 'reasoning', text: 'The slowdown started with the auth change, so the middleware is the first place to look.' },
        { id: 'st2', type: 'tool', tool: 'read', callId: 'k2', status: 'completed', title: 'src/middleware/auth.ts', input: { filePath: 'src/middleware/auth.ts' }, output: '14  req.auth = verify(req.headers.authorization);', startedAt: now - 50_000, endedAt: now - 49_600 },
        { id: 'st3', type: 'tool', tool: 'bash', callId: 'k3', status: 'completed', title: 'Measure request latency', input: { command: 'npm run bench -- --route /health', description: 'Measure request latency' }, output: 'GET /health  1000 requests\np50 212 ms   p95 388 ms', startedAt: now - 49_000, endedAt: now - 44_900 },
        { id: 'st4', type: 'tool', tool: 'bash', callId: 'k4', status: 'completed', title: 'Print the build log', input: { command: 'cat build.log' }, output: Array.from({ length: 5000 }, (_, i) => `build line ${i + 1}`).join('\n'), startedAt: now - 44_000, endedAt: now - 6_000 },
        { id: 'st5', type: 'tool', tool: 'edit', callId: 'k5', status: 'completed', title: 'src/middleware/auth.ts', input: { filePath: 'src/middleware/auth.ts', oldString: 'req.auth = verify(', newString: 'req.auth ??= verify(' }, output: 'Edit applied.', startedAt: now - 5_900, endedAt: now - 5_880 },
        { id: 'st6', type: 'tool', tool: 'mcp__docs__search', callId: 'k6', status: 'completed', title: 'token caching', input: { query: 'token caching' }, output: '2 pages found.' },
        { id: 'st7', type: 'tool', tool: 'bash', callId: 'k7', status: 'error', title: 'Run the linter', input: { command: 'npm run lint' }, output: 'src/middleware/auth.ts\n  14:3  error', error: 'Command exited with 1' },
        { id: 'st8', type: 'text', text: 'The middleware verified the token on every request. See [the docs](https://expressjs.com/en/guide/using-middleware.html).' },
        { id: 'st9', type: 'tool', tool: 'webfetch', callId: 'k9', status: 'running', title: 'https://expressjs.com/en/guide/using-middleware.html', input: { url: 'https://expressjs.com/en/guide/using-middleware.html' }, startedAt: now - 2_000 },
      ],
    },
  ],
});

/**
 * A reply as an agent writes a package: prose, then several files written one after another
 * with long absolute paths (some outside the project), commands, and one that failed.
 */
export const foldState = (now = Date.now()) => {
  const far = '/home/skandh487/Projects/pode-ops-tools/pipelines/ingestion/ingestion_uc_bronze_xoe_logs';
  const write = (id, path, ms = 300) => ({ id, type: 'tool', tool: 'Write', callId: `c_${id}`, status: 'completed', title: path, input: { file_path: path, content: `# ${id}\n` }, output: `Wrote ${path}`, startedAt: now - 30_000, endedAt: now - 30_000 + ms });
  const bash = (id, command, extra = {}) => ({ id, type: 'tool', tool: 'Bash', callId: `c_${id}`, status: 'completed', title: command, input: { command }, output: `ran: ${command}`, startedAt: now - 20_000, endedAt: now - 19_800, ...extra });
  return {
    ...base,
    sessionId: 'ses_1',
    activity: 'busy',
    messages: [
      { id: 'f1', sessionId: 'ses_1', role: 'user', createdAt: now - 60_000, parts: [{ id: 'f1p', type: 'text', text: 'Port the bronze ingestion package.' }] },
      {
        id: 'f2', sessionId: 'ses_1', role: 'assistant', createdAt: now - 59_000, model: { providerId: 'anthropic', modelId: 'claude-sonnet-5-5' },
        parts: [
          { id: 'ft1', type: 'text', text: 'Now `classify.py`, the `python_after` hook:' },
          write('w1', '/work/app/pipelines/ingestion/classify.py'),
          write('w2', '/work/app/pipelines/ingestion/schema.py'),
          write('w3', '/work/app/pipelines/ingestion/sources.py'),
          { id: 'ft2', type: 'text', text: 'Now the bronze entrypoint, outside this project:' },
          write('w4', `${far}/ingestion_uc_bronze_xoe_logs/ingest.py`),
          write('w5', `${far}/setup.py`),
          { id: 'ft3', type: 'text', text: 'Now the boilerplate:' },
          bash('b1', 'set -e; SRC=/tmp/orderly_zip.7UM4/orderly-reimagine-develop/pipelines/ingestion/ingestion_uc_bronze_oms_ordertech_orders; cp -r "$SRC" .'),
          { id: 'ft4', type: 'text', text: 'Now silver:' },
          bash('b2', 'mkdir -p /tmp/xoe_port_scripts'),
          bash('b3', 'cd pipelines/transform'),
          bash('b4', 'npm run bench', { status: 'error', output: undefined, error: 'Missing script: "bench"' }),
          bash('b5', 'ls pipelines'),
          { id: 'r1', type: 'tool', tool: 'Read', callId: 'c_r1', status: 'completed', title: '/work/app/README.md', input: { file_path: '/work/app/README.md' }, output: '# App' },
          { id: 'r2', type: 'tool', tool: 'Read', callId: 'c_r2', status: 'completed', title: '/work/app/package.json', input: { file_path: '/work/app/package.json' }, output: '{}' },
          { id: 'r3', type: 'tool', tool: 'Read', callId: 'c_r3', status: 'running', title: '/work/app/src/index.ts', input: { file_path: '/work/app/src/index.ts' }, startedAt: now - 1_000 },
        ],
      },
    ],
  };
};

const day = (offset) => {
  const d = new Date(now - offset * 86400_000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

export const usageSummary = {
  since: now - 21 * 86400_000,
  total: usage(1_284_000, 96_400, { cacheRead: 3_410_000, cacheWrite: 212_000, reasoning: 41_200, cost: 18.37 }),
  messages: 412,
  byModel: [
    { engine: 'opencode', providerId: 'anthropic', modelId: 'claude-sonnet-5-5', usage: usage(820_000, 61_000, { cacheRead: 2_900_000, cacheWrite: 200_000, reasoning: 30_000, cost: 14.2 }), messages: 240 },
    { engine: 'opencode', providerId: 'anthropic', modelId: 'claude-haiku-5-5', usage: usage(140_000, 9_000, { cacheRead: 300_000, cost: 0.9 }), messages: 61 },
    { engine: 'direct', providerId: 'openrouter', modelId: 'qwen/qwen3-coder', usage: usage(210_000, 18_000, { cacheRead: 150_000, cost: 0.77 }), messages: 58 },
    { engine: 'claude-code', providerId: 'claude-code', modelId: 'claude-sonnet-5-5', usage: usage(74_000, 5_400, { cacheRead: 60_000, cacheWrite: 12_000, cost: 2.5 }), messages: 22 },
    { engine: 'direct', providerId: 'ollama', modelId: 'llama3.3:70b', usage: usage(40_000, 3_000), messages: 31 },
  ],
  byDay: [13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0].map((o, i) => ({ day: day(o), usage: usage([40, 95, 20, 130, 160, 70, 15, 5, 110, 180, 240, 90, 150, 60][i] * 1000, [4, 9, 2, 11, 13, 6, 1, 1, 9, 14, 21, 8, 12, 5][i] * 1000) })),
  sessions: [
    conversation.sessionUsage,
    { engine: 'opencode', sessionId: 'ses_2', title: 'Why is the CI job flaky?', updatedAt: now - 5 * 3600_000, usage: usage(52_000, 3_100, { cacheRead: 88_000, cost: 0.61 }), messages: 9, byModel: [] },
    { engine: 'direct', sessionId: 'ses_d1', title: 'Regex for semver ranges', updatedAt: now - 86400_000, usage: usage(4_200, 900), messages: 3, byModel: [] },
  ],
};

/**
 * A turn the way opencode reports it: one reply per model call. Steps, a few words between
 * them, four sub-agents, then the answer. `busy` leaves the last reply unfinished.
 */
export const turnState = (now = Date.now(), busy = false) => {
  const model = { providerId: 'openai', modelId: 'gpt-6.3-astra' };
  const reply = (id, at, parts, u) => ({ id, sessionId: 'ses_1', role: 'assistant', createdAt: now - at, completedAt: now - at + 900, model, usage: u, calls: 1, parts });
  const agent = (id, description, started, ended, result) => ({
    id, type: 'tool', tool: 'task', callId: `call_${id}`, status: 'completed', title: description, input: { agent: 'general', description, prompt: `Research ${description.toLowerCase()}. Save your notes.` }, output: result, startedAt: now - started, endedAt: now - ended,
    sub: { status: 'completed', type: 'general', sessionId: `ses_${id}`, description, prompt: `Research ${description.toLowerCase()}. Objective: practical stats. Save your output notes to research_notes/.`, result, toolCount: 6 },
  });
  const report = ['**Mirai range:** 402 miles EPA-estimated.', '**Refuelling:** 3-5 minutes.', '**California:** 42 open retail stations, 87% availability in September 2026.', '**Hydrogen:** $25.99-$29.99/kg in December 2026.', '**Fuel cost:** $0.36-$0.42/mile at rated range.', ...Array.from({ length: 14 }, (_, i) => `Source note ${i + 1}: dated and linked.`)].join('\n');
  const messages = [
    { id: 't0', sessionId: 'ses_1', role: 'user', createdAt: now - 230_000, parts: [{ id: 't0p', type: 'text', text: 'research about the topic on hydrogen based cars and come up with stats' }] },
    reply('t1', 229_000, [{ id: 't1a', type: 'tool', tool: 'skill', callId: 'c1', status: 'completed', title: 'deep-research', input: { name: 'deep-research' }, output: 'Loaded.' }], usage(600, 40, { cacheRead: 9200 })),
    reply('t2', 226_000, [
      { id: 't2a', type: 'tool', tool: 'bash', callId: 'c2', status: 'completed', title: 'Get-ChildItem research_notes -Directory', input: { command: 'Get-ChildItem research_notes -Directory -ErrorAction SilentlyContinue' }, output: Array.from({ length: 151 }, (_, i) => `d----- research_notes/item-${i + 1}`).join('\n'), startedAt: now - 226_000, endedAt: now - 221_700 },
      { id: 't2b', type: 'tool', tool: 'grep', callId: 'c3', status: 'completed', title: 'hydrogen', input: { pattern: 'hydrogen' }, output: 'no matches', startedAt: now - 221_000, endedAt: now - 218_500 },
    ], usage(700, 60, { cacheRead: 9800 })),
    reply('t3', 218_000, [{ id: 't3a', type: 'tool', tool: 'bash', callId: 'c4', status: 'completed', title: 'New-Item', input: { command: "New-Item -ItemType Directory -Force -Path 'research_notes/Hydrogen cars in numbers','reports'" }, output: '', startedAt: now - 218_000, endedAt: now - 217_500 }], usage(500, 50, { cacheRead: 10_600 })),
    reply('t4', 217_000, [
      { id: 't4n', type: 'text', text: 'I am researching hydrogen cars across three areas: market adoption, practicality and emissions.' },
      agent('g1', 'Market adoption and sales', 216_000, 97_000, 'Around 77,000 hydrogen passenger cars were on the road at the end of 2025.'),
      agent('g2', 'Hydrogen driving costs', 216_000, 147_000, report),
      agent('g3', 'Lifecycle emissions', 216_000, 145_000, 'Renewable hydrogen matches battery-electric cars over the lifecycle.'),
    ], usage(900, 300, { cacheRead: 11_000 })),
    reply('t5', 96_000, [{ id: 't5n', type: 'text', text: 'The Toyota Mirai has an EPA-estimated range of 402 miles. I am still checking the market figures.' }, agent('g4', 'Compile the report', 95_000, 44_000, 'Report written to reports/hydrogen.md.')], usage(1200, 200, { cacheRead: 12_400 })),
    {
      ...reply('t6', 43_000, [{ id: 't6p', type: 'text', text: busy ? 'Around **77,000 hydrogen passenger' : '### Hydrogen cars in numbers\n\nAround **77,000 hydrogen passenger cars** were on the road worldwide at the end of 2025. South Korea, the US and Japan accounted for 91% of that fleet.\n\n- **Range:** Toyota Mirai, 402 miles EPA-estimated\n- **Fuel cost:** about $36-$42 per 100 miles in California' }], busy ? undefined : usage(1500, 420, { cacheRead: 14_000, cost: 0.12 })),
      completedAt: busy ? undefined : now - 8_000,
      contextTokens: busy ? undefined : 30_200,
    },
  ];
  return { ...base, sessionId: 'ses_1', model, activity: busy ? 'busy' : 'idle', messages };
};
