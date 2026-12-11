import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import type { Engine } from '../../src/core/engine';
import { setCliListTtl } from '../../src/core/localEngine';
import { runCapture } from '../../src/core/process';
import { ClaudeCodeEngine } from '../../src/engines/cli/claudeCode';
import { claudeHome, claudeProjectDir, codexHome } from '../../src/engines/cli/cliHistory';
import { CodexEngine } from '../../src/engines/cli/codex';
import { OpencodeEngine } from '../../src/engines/opencode/engine';
import type { ChatMessage, Part, ToolPart } from '../../src/shared/types';
import { findBin, makeContext, record, sleep } from '../helpers/context';
import type { TestContext } from '../helpers/context';
import { makeOpencodeProject, makeOpencodeV2Project } from '../helpers/opencodeProject';
// @ts-expect-error plain ESM fixture without types
import { createMockLlm } from '../fixtures/mock-llm.mjs';

/**
 * WHOSE SESSIONS ARE THESE, AND WHERE ARE THEY KEPT?
 *
 * The history must show exactly the conversations of the person at this computer, for the open
 * project, and the same conversations their CLI shows in a terminal. These tests check that with
 * the real CLIs (opencode 1 and 2, Claude Code, Codex), in both directions:
 *
 *  1. a chat started in the extension is in the CLI's own store, and the terminal can continue it;
 *  2. a conversation started in a terminal is listed here, opens with its messages, and continues;
 *  3. turns made in a terminal on a conversation that is open here show up here;
 *  4. nothing of another user (another home / data folder) or of another project is ever listed;
 *  5. every session is listed, not only the newest page of them.
 *
 * "Another user" is another home or data folder on this machine: the extension has no network
 * code that could carry a session from one computer to another, so a second store is the only
 * way two people's sessions could ever meet.
 */

// These tests change the CLI's store and look at the history right away.
setCliListTtl(0);

type Mock = { listen(): Promise<number>; close(): Promise<void>; log: { path: string; body: Record<string, unknown> }[] };
const MODEL = { providerId: 'mock', modelId: 'mock-small' };

const texts = (parts: Part[]) => parts.filter((p): p is Extract<Part, { type: 'text' }> => p.type === 'text').map((p) => p.text);
const said = (messages: ChatMessage[], role: 'user' | 'assistant') => messages.filter((m) => m.role === role).map((m) => texts(m.parts).join(''));
const titles = async (engine: Engine) => (await engine.listSessions()).map((s) => s.title);

/** Environment for the CLIs under test, without variables inherited from a parent agent session. */
function cleanEnv(extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (/^(CLAUDE|ANTHROPIC_|OPENAI_|CODEX_)/.test(k)) delete env[k];
  return { ...env, ...extra };
}

/** One folder, however it is spelled (links, Windows short names, slashes, letter case). */
const sameDir = (a: string | undefined, b: string): boolean => {
  const norm = (p: string) => {
    let real = p;
    try {
      real = realpathSync.native(p);
    } catch {
      /* compare as written */
    }
    return process.platform === 'win32' ? real.replace(/\\/g, '/').toLowerCase() : real;
  };
  return !!a && norm(a) === norm(b);
};

/** What a terminal opened in `cwd` has in its environment (opencode goes by PWD, not only by the process's folder). */
const shell = (cwd: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({ ...env, PWD: cwd });

async function ask(engine: Engine, sessionId: string, text: string, model = MODEL): Promise<ChatMessage[]> {
  const rec = record(engine);
  await engine.sendPrompt(sessionId, { text, attachments: [], model });
  await rec.waitIdle(sessionId, 90_000);
  return engine.getMessages(sessionId);
}

/* ------------------------------------------------------------------- opencode */

const opencode1 = await findBin('opencode', 'OPENCODE_BIN');
const opencode2 = await findBin('opencode2', 'OPENCODE2_BIN');

describe.each([
  { name: 'OpenCode 1', bin: opencode1, make: makeOpencodeProject, v2: false },
  { name: 'OpenCode 2', bin: opencode2, make: makeOpencodeV2Project, v2: true },
])('sessions: $name keeps them, the extension shows the same ones', ({ bin, make, v2 }) => {
  let mock: Mock;
  let mine: ReturnType<typeof make>;
  let theirs: ReturnType<typeof make>;
  let ctx: TestContext;
  let engine: OpencodeEngine;
  const others: { engine: OpencodeEngine; ctx: TestContext }[] = [];

  const start = async (cwd: string, env: NodeJS.ProcessEnv) => {
    const c = makeContext({ cwd, env, settings: { 'opencode.path': bin } });
    const e = new OpencodeEngine(c);
    expect((await e.start()).state).toBe('ready');
    others.push({ engine: e, ctx: c });
    return e;
  };

  beforeAll(async () => {
    if (!bin) return;
    mock = createMockLlm();
    const port = await mock.listen();
    mine = make(port);
    theirs = make(port);
    ctx = makeContext({ cwd: mine.dir, env: mine.env, settings: { 'opencode.path': bin } });
    engine = new OpencodeEngine(ctx);
    const status = await engine.start();
    expect(status.detail ?? '').toBe('');
    expect(status.state).toBe('ready');
  }, 180_000);

  afterAll(async () => {
    for (const o of others) await o.engine.dispose().catch(() => undefined);
    await engine?.dispose();
    await mock?.close();
    await sleep(300);
    for (const o of others) o.ctx.cleanup();
    mine?.cleanup();
    theirs?.cleanup();
    ctx?.cleanup();
  });

  it.skipIf(!bin)('a chat started here is in the CLI\'s own store: the terminal lists it', async () => {
    const session = await engine.createSession();
    const messages = await ask(engine, session.id, 'started in the extension');
    expect(said(messages, 'assistant').join('')).toContain('started in the extension');
    // The store on disk is the CLI's own, under this user's data folder.
    expect(existsSync(path.join(mine.env.XDG_DATA_HOME!, 'opencode'))).toBe(true);
    if (v2) return; // OpenCode 2's terminal commands talk to a background service of their own; the store is the same folder.
    const listed = await runCapture(bin!, ['session', 'list', '--format', 'json'], { cwd: mine.dir, env: shell(mine.dir, mine.env), timeoutMs: 60_000 });
    expect(listed.code, listed.stderr).toBe(0);
    const ids = (JSON.parse(listed.stdout) as { id: string }[]).map((s) => s.id);
    expect(ids).toContain(session.id);
  });

  it.skipIf(!bin || v2)('a session started in the terminal is listed here, opens with its messages and continues', async () => {
    const before = new Set((await engine.listSessions()).map((s) => s.id));
    const ran = await runCapture(bin!, ['run', '--model', 'mock/mock-small', 'started in the terminal'], { cwd: mine.dir, env: shell(mine.dir, mine.env), timeoutMs: 90_000 });
    expect(ran.code, ran.stderr).toBe(0);
    const fresh = (await engine.listSessions()).filter((s) => !before.has(s.id));
    expect(fresh).toHaveLength(1);
    const opened = await engine.getMessages(fresh[0].id);
    // (`opencode run` puts a message of several words in quotes.)
    expect(said(opened, 'user').map((t) => t.replace(/^"|"$/g, ''))).toEqual(['started in the terminal']);
    expect(said(opened, 'assistant').join('')).toContain('started in the terminal');
    // …and the conversation goes on from here, with what was said in the terminal still in it.
    await ask(engine, fresh[0].id, 'continued in the extension');
    const last = mock.log.filter((l) => l.path === '/chat/completions').pop()!;
    expect(JSON.stringify(last.body.messages)).toContain('started in the terminal');
    // The terminal sees the turn made here.
    const exported = await runCapture(bin!, ['export', fresh[0].id], { cwd: mine.dir, env: shell(mine.dir, mine.env), timeoutMs: 60_000 });
    expect(exported.code, exported.stderr).toBe(0);
    expect(exported.stdout).toContain('continued in the extension');
  });

  it.skipIf(!bin)('another user\'s sessions are never listed: each data folder is its own world', async () => {
    const other = await start(theirs.dir, theirs.env);
    const theirSession = await other.createSession('their private session');
    await ask(other, theirSession.id, 'something only they asked');
    const mineNow = await engine.listSessions();
    expect(mineNow.map((s) => s.id)).not.toContain(theirSession.id);
    expect(mineNow.map((s) => s.title)).not.toContain('their private session');
    const theirsNow = await other.listSessions();
    expect(theirsNow.map((s) => s.id)).toEqual([theirSession.id]);
    for (const s of mineNow) expect(theirsNow.map((t) => t.id)).not.toContain(s.id);
    // Opening a session of the other store by its id finds nothing.
    await expect(engine.getMessages(theirSession.id)).rejects.toThrow();
  });

  it.skipIf(!bin)('another project of the same user is not mixed into this project\'s history', async () => {
    const elsewhere = path.join(path.dirname(mine.dir), 'other-project');
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(path.join(elsewhere, 'opencode.json'), readFileSync(path.join(mine.dir, 'opencode.json')));
    const other = await start(elsewhere, mine.env);
    const there = await other.createSession('in the other project');
    expect((await engine.listSessions()).map((s) => s.id)).not.toContain(there.id);
    const here = await engine.createSession('in this project');
    expect((await other.listSessions()).map((s) => s.id)).not.toContain(here.id);
    expect((await other.listSessions()).map((s) => s.id)).toContain(there.id);

    // "All projects": every folder's sessions of this user's store, each with its folder; never another user's.
    await ask(other, there.id, 'asked in the other project');
    const all = await engine.listAllSessions();
    expect(all.find((s) => s.id === there.id)).toMatchObject({ title: 'in the other project' });
    expect(sameDir(all.find((s) => s.id === there.id)!.directory, elsewhere)).toBe(true);
    expect(sameDir(all.find((s) => s.id === here.id)?.directory, mine.dir)).toBe(true);
    for (const s of all) expect(s.directory).toBeTruthy();
    const theirStore = (await others[0].engine.listAllSessions()).map((s) => s.id);
    for (const s of all) expect(theirStore).not.toContain(s.id);
    // Reading one changes nothing here: it is not in this project's history afterwards either.
    const read = await engine.peekMessages(all.find((s) => s.id === there.id)!);
    expect(said(read, 'user').map((t) => t.replace(/^"|"$/g, ''))).toEqual(['asked in the other project']);
    expect(said(read, 'assistant').join('')).toContain('asked in the other project');
    expect((await engine.listSessions()).map((s) => s.id)).not.toContain(there.id);
  });

  it.skipIf(!bin)('every session of the project is listed, not only the newest ones', async () => {
    const before = (await engine.listSessions()).length;
    const made: string[] = [];
    // More than one page of either API (OpenCode 1 answers 100 by default, OpenCode 2 is asked for 200 at a time).
    for (let i = 0; i < 230; i += 10) {
      made.push(...(await Promise.all(Array.from({ length: 10 }, (_, k) => engine.createSession(`bulk ${i + k}`)))).map((s) => s.id));
    }
    const listed = (await engine.listSessions()).map((s) => s.id);
    expect(listed.length).toBe(before + 230);
    for (const id of made) expect(listed).toContain(id);
    expect(new Set(listed).size).toBe(listed.length);
  }, 180_000);
});

/* ---------------------------------------------------------------- Claude Code */

const claudeBin = await findBin('claude', 'CLAUDE_BIN');

describe.skipIf(!claudeBin)('sessions: Claude Code keeps them, the extension shows the same ones', () => {
  let mock: Mock;
  let ctx: TestContext;
  let engine: ClaudeCodeEngine;
  let project: string;
  let home: string;
  let env: NodeJS.ProcessEnv;
  const made: { engine: ClaudeCodeEngine; ctx: TestContext }[] = [];

  const terminal = async (args: string[], cwd = project, e = env) => {
    const r = await runCapture(claudeBin!, ['-p', '--output-format', 'json', ...args], { cwd, env: shell(cwd, e), timeoutMs: 90_000, input: '' });
    expect(r.code, r.stderr || r.stdout).toBe(0);
    return JSON.parse(r.stdout) as { session_id: string; result: string };
  };
  const engineFor = async (cwd: string, e: NodeJS.ProcessEnv, storage?: TestContext) => {
    const base = storage ?? makeContext();
    const c = Object.assign(base, { cwd: () => cwd, env: e });
    c.settings['claudeCode.path'] = claudeBin;
    c.settings['claudeCode.auth'] = 'apiKey';
    const eng = new ClaudeCodeEngine(c);
    expect((await eng.start()).state).toBe('ready');
    made.push({ engine: eng, ctx: c });
    return eng;
  };
  /** Every conversation file in a user's Claude Code store (the folder names are Claude Code's own spelling of each project). */
  const transcripts = (h = home) => {
    const projects = path.join(claudeHome({ HOME: h }), 'projects');
    try {
      return readdirSync(projects).flatMap((d) => readdirSync(path.join(projects, d)).filter((f) => f.endsWith('.jsonl')));
    } catch {
      return [];
    }
  };

  beforeAll(async () => {
    mock = createMockLlm();
    const port = await mock.listen();
    ctx = makeContext();
    project = path.join(ctx.dir, 'my project');
    home = path.join(ctx.dir, 'home');
    mkdirSync(project, { recursive: true });
    mkdirSync(home, { recursive: true });
    env = cleanEnv({ HOME: home, USERPROFILE: home, ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_API_KEY: 'sk-mock', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1' });
    engine = await engineFor(project, env, ctx);
  }, 120_000);

  afterAll(async () => {
    for (const m of made) await m.engine.dispose().catch(() => undefined);
    await mock?.close();
    for (const m of made) m.ctx.cleanup();
  });

  it('a chat started here is in Claude Code\'s own store, and the terminal continues it', async () => {
    const session = await engine.createSession();
    await ask(engine, session.id, 'started in the extension', { providerId: 'anthropic', modelId: 'default' });
    expect(transcripts()).toHaveLength(1);
    const cliId = transcripts()[0].replace('.jsonl', '');
    // It is listed once: the copy here and the CLI's are the same conversation.
    expect(await titles(engine)).toEqual(['started in the extension']);
    // `claude --resume <id>` in a terminal picks it up, with what was said here in it.
    const out = await terminal(['--resume', cliId, 'continued in the terminal']);
    expect(out.session_id).toBe(cliId);
    const request = mock.log.filter((l) => l.path.endsWith('/messages')).pop()!;
    expect(JSON.stringify(request.body.messages)).toContain('started in the extension');
    // Opening the conversation here again shows the turn made in the terminal.
    const now = await engine.getMessages(session.id);
    expect(said(now, 'user')).toEqual(['started in the extension', 'continued in the terminal']);
    expect(said(now, 'assistant')[1]).toContain('continued in the terminal');
    // Reading it again adds nothing twice.
    expect((await engine.getMessages(session.id)).length).toBe(now.length);
    expect(await titles(engine)).toEqual(['started in the extension']);
  });

  it('a conversation started in the terminal is listed here, opens with its messages and tool calls, and continues', async () => {
    const first = await terminal(['started in the terminal']);
    await terminal(['--resume', first.session_id, 'read the file [[tool:Read]]']);
    const listed = (await engine.listSessions()).find((s) => s.title === 'started in the terminal');
    expect(listed, JSON.stringify(await titles(engine))).toBeTruthy();
    const opened = await engine.getMessages(listed!.id);
    expect(said(opened, 'user')).toEqual(['started in the terminal', 'read the file [[tool:Read]]']);
    expect(said(opened, 'assistant')[0]).toContain('started in the terminal');
    const tool = opened.flatMap((m) => m.parts).find((p): p is ToolPart => p.type === 'tool');
    expect(tool).toMatchObject({ tool: 'Read', status: 'error' });
    expect(tool!.error).toMatch(/file_path/);
    // Nothing Claude Code writes into a conversation by itself is shown as something the user said.
    for (const t of said(opened, 'user')) expect(t).not.toMatch(/system-reminder|<command-name>/);
    // Continue it from here: Claude Code resumes the same conversation.
    const messages = await ask(engine, listed!.id, 'continued in the extension', { providerId: 'anthropic', modelId: 'default' });
    expect(said(messages, 'user')).toEqual(['started in the terminal', 'read the file [[tool:Read]]', 'continued in the extension']);
    const request = mock.log.filter((l) => l.path.endsWith('/messages')).pop()!;
    expect(JSON.stringify(request.body.messages)).toContain('started in the terminal');
    // Still one entry in the history, and the same file in Claude Code's store.
    expect((await titles(engine)).filter((t) => t === 'started in the terminal')).toHaveLength(1);
    expect(transcripts()).toContain(`${first.session_id}.jsonl`);
    // The reply made here is not read back from the transcript as a second copy.
    expect(said(await engine.getMessages(listed!.id), 'user')).toHaveLength(3);
  });

  it('survives a restart of VS Code: the same history, nothing doubled', async () => {
    const again = await engineFor(project, env, Object.assign(makeContext(), { storageDir: ctx.storageDir }));
    expect((await titles(again)).sort()).toEqual((await titles(engine)).sort());
    expect(new Set((await again.listSessions()).map((s) => s.id)).size).toBe((await again.listSessions()).length);
  });

  it('a conversation deleted from the history here stays deleted, and Claude Code keeps its own copy', async () => {
    const out = await terminal(['delete me from the list']);
    const listed = (await engine.listSessions()).find((s) => s.title === 'delete me from the list')!;
    expect(listed).toBeTruthy();
    await engine.deleteSession(listed.id);
    expect(await titles(engine)).not.toContain('delete me from the list');
    // Also for a fresh window.
    const again = await engineFor(project, env, Object.assign(makeContext(), { storageDir: ctx.storageDir }));
    expect(await titles(again)).not.toContain('delete me from the list');
    expect(transcripts()).toContain(`${out.session_id}.jsonl`);
  });

  it('another project\'s conversations are not listed, also when its folder name looks the same to Claude Code', async () => {
    // "my-project" and "my project" share one folder in ~/.claude/projects.
    const twin = path.join(ctx.dir, 'my-project');
    const far = path.join(ctx.dir, 'elsewhere');
    mkdirSync(twin, { recursive: true });
    mkdirSync(far, { recursive: true });
    await terminal(['asked in the twin project'], twin);
    await terminal(['asked somewhere else'], far);
    expect(claudeProjectDir(realpathSync.native(twin))).toBe(claudeProjectDir(realpathSync.native(project)));
    const mine = await titles(engine);
    expect(mine).not.toContain('asked in the twin project');
    expect(mine).not.toContain('asked somewhere else');
    const twinEngine = await engineFor(twin, env);
    expect(await titles(twinEngine)).toEqual(['asked in the twin project']);

    // "All projects": the other folders' conversations, each with its folder, to read without taking them in.
    const all = await engine.listAllSessions();
    const farOne = all.find((s) => s.title === 'asked somewhere else')!;
    expect(farOne.directory && realpathSync.native(farOne.directory)).toBe(realpathSync.native(far));
    expect(all.find((s) => s.title === 'asked in the twin project')?.directory).toBeTruthy();
    expect(all.filter((s) => s.title === 'started in the extension')).toHaveLength(1);
    const read = await engine.peekMessages(farOne);
    expect(said(read, 'user')).toEqual(['asked somewhere else']);
    expect(said(read, 'assistant').join('')).toContain('asked somewhere else');
    expect(await titles(engine)).toEqual(mine);
    // A conversation kept in the extension's own storage for another folder is listed with that folder too.
    const kept = await twinEngine.createSession();
    await ask(twinEngine, kept.id, 'kept for the twin', { providerId: 'anthropic', modelId: 'default' });
    const again = await engine.listAllSessions();
    expect(again.filter((s) => s.title === 'kept for the twin')).toHaveLength(1);
    expect(said(await engine.peekMessages(again.find((s) => s.title === 'kept for the twin')!), 'user')).toEqual(['kept for the twin']);
    expect(await titles(engine)).toEqual(mine);
  });

  it('another user\'s conversations are never listed: a different home is a different store', async () => {
    const theirHome = path.join(ctx.dir, 'their-home');
    mkdirSync(theirHome, { recursive: true });
    const theirEnv = { ...env, HOME: theirHome, USERPROFILE: theirHome };
    // The same project folder, opened by someone else on the machine.
    await terminal(['their private question'], project, theirEnv);
    const theirs = await engineFor(project, theirEnv);
    expect(await titles(theirs)).toEqual(['their private question']);
    expect(await titles(engine)).not.toContain('their private question');
    for (const t of await titles(engine)) expect(await titles(theirs)).not.toContain(t);
    // Not under "All projects" either.
    expect((await engine.listAllSessions()).map((s) => s.title)).not.toContain('their private question');
    expect((await theirs.listAllSessions()).map((s) => s.title)).toEqual(['their private question']);
    // Their store holds only their conversation; mine holds none of theirs.
    expect(transcripts(theirHome)).toHaveLength(1);
    for (const f of transcripts(theirHome)) expect(transcripts()).not.toContain(f);
  });
});

/* ---------------------------------------------------------------------- Codex */

const codexBin = await findBin('codex', 'CODEX_BIN');

describe.skipIf(!codexBin)('sessions: Codex keeps them, the extension shows the same ones', () => {
  let mock: Mock;
  let ctx: TestContext;
  let engine: CodexEngine;
  let project: string;
  let env: NodeJS.ProcessEnv;
  let port: number;
  const made: { engine: CodexEngine; ctx: TestContext }[] = [];
  const CODEX_MODEL = { providerId: 'codex', modelId: 'default' };

  const codexEnv = (name: string) => {
    const dir = path.join(ctx.dir, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'config.toml'), ['model = "mock-small"', 'model_provider = "mock"', '', '[model_providers.mock]', 'name = "Mock"', `base_url = "http://127.0.0.1:${port}/v1"`, 'env_key = "MOCK_KEY"', 'wire_api = "responses"', ''].join('\n'));
    return cleanEnv({ CODEX_HOME: dir, MOCK_KEY: 'sk-mock' });
  };
  const terminal = async (args: string[], cwd = project, e = env) => {
    const r = await runCapture(codexBin!, ['exec', '--skip-git-repo-check', '--json', ...args], { cwd, env: shell(cwd, e), timeoutMs: 90_000, input: '' });
    expect(r.code, r.stderr || r.stdout).toBe(0);
    const started = r.stdout.split('\n').map((l) => { try { return JSON.parse(l) as { type?: string; thread_id?: string }; } catch { return {}; } }).find((l) => l.type === 'thread.started');
    return started?.thread_id ?? '';
  };
  const engineFor = async (cwd: string, e: NodeJS.ProcessEnv, storage?: TestContext) => {
    const base = storage ?? makeContext();
    const c = Object.assign(base, { cwd: () => cwd, env: e });
    c.settings['codex.path'] = codexBin;
    c.settings['codex.sandbox'] = 'read-only';
    const eng = new CodexEngine(c);
    expect((await eng.start()).state).toBe('ready');
    made.push({ engine: eng, ctx: c });
    return eng;
  };
  const rollouts = (e = env): string[] => {
    const walk = (d: string): string[] => {
      try {
        return readdirSync(d, { withFileTypes: true }).flatMap((x) => (x.isDirectory() ? walk(path.join(d, x.name)) : x.name.startsWith('rollout-') ? [x.name] : []));
      } catch {
        return [];
      }
    };
    return walk(path.join(codexHome(e), 'sessions'));
  };

  beforeAll(async () => {
    mock = createMockLlm();
    port = await mock.listen();
    ctx = makeContext();
    project = path.join(ctx.dir, 'project');
    mkdirSync(project, { recursive: true });
    env = codexEnv('codex-home');
    engine = await engineFor(project, env, ctx);
  }, 120_000);

  afterAll(async () => {
    for (const m of made) await m.engine.dispose().catch(() => undefined);
    await mock?.close();
    for (const m of made) m.ctx.cleanup();
  });

  it('a chat started here is in Codex\'s own store, and the terminal continues it', async () => {
    const session = await engine.createSession();
    await ask(engine, session.id, 'started in the extension', CODEX_MODEL);
    expect(rollouts()).toHaveLength(1);
    expect(await titles(engine)).toEqual(['started in the extension']);
    const threadId = /rollout-.*?-([0-9a-f]{8}-[0-9a-f-]{27})\.jsonl$/.exec(rollouts()[0])![1];
    await terminal(['resume', threadId, 'continued in the terminal']);
    const request = mock.log.filter((l) => l.path.endsWith('/responses')).pop()!;
    expect(JSON.stringify(request.body)).toContain('started in the extension');
    const now = await engine.getMessages(session.id);
    expect(said(now, 'user')).toEqual(['started in the extension', 'continued in the terminal']);
    expect(said(now, 'assistant')[1]).toContain('continued in the terminal');
    expect((await engine.getMessages(session.id)).length).toBe(now.length);
    expect(await titles(engine)).toEqual(['started in the extension']);
  });

  it('a conversation started in the terminal is listed here, opens with its messages, and continues', async () => {
    const threadId = await terminal(['started in the terminal']);
    expect(threadId).toBeTruthy();
    const listed = (await engine.listSessions()).find((s) => s.title === 'started in the terminal');
    expect(listed, JSON.stringify(await titles(engine))).toBeTruthy();
    const opened = await engine.getMessages(listed!.id);
    // What Codex adds by itself (environment, instructions) is not shown as something the user said.
    expect(said(opened, 'user')).toEqual(['started in the terminal']);
    expect(said(opened, 'assistant').join('')).toContain('started in the terminal');
    const messages = await ask(engine, listed!.id, 'continued in the extension', CODEX_MODEL);
    expect(said(messages, 'user')).toEqual(['started in the terminal', 'continued in the extension']);
    const request = mock.log.filter((l) => l.path.endsWith('/responses')).pop()!;
    expect(JSON.stringify(request.body)).toContain('started in the terminal');
    expect((await titles(engine)).filter((t) => t === 'started in the terminal')).toHaveLength(1);
    expect(said(await engine.getMessages(listed!.id), 'user')).toHaveLength(2);
  });

  it('survives a restart of VS Code, and a conversation deleted here stays deleted', async () => {
    await terminal(['delete me from the list']);
    const listed = (await engine.listSessions()).find((s) => s.title === 'delete me from the list')!;
    expect(listed).toBeTruthy();
    const files = rollouts().length;
    await engine.deleteSession(listed.id);
    const again = await engineFor(project, env, Object.assign(makeContext(), { storageDir: ctx.storageDir }));
    expect(await titles(again)).not.toContain('delete me from the list');
    expect((await titles(again)).sort()).toEqual((await titles(engine)).sort());
    expect(new Set((await again.listSessions()).map((s) => s.id)).size).toBe((await again.listSessions()).length);
    expect(rollouts()).toHaveLength(files);
  });

  it('another project\'s and another user\'s conversations are never listed', async () => {
    const far = path.join(ctx.dir, 'elsewhere');
    mkdirSync(far, { recursive: true });
    await terminal(['asked somewhere else'], far);
    expect(await titles(engine)).not.toContain('asked somewhere else');
    expect(await titles(await engineFor(far, env))).toEqual(['asked somewhere else']);
    // "All projects": listed with its folder, and readable without becoming part of this project.
    const mineBefore = await titles(engine);
    const all = await engine.listAllSessions();
    const farOne = all.find((s) => s.title === 'asked somewhere else')!;
    expect(farOne.directory && realpathSync.native(farOne.directory)).toBe(realpathSync.native(far));
    expect(all.filter((s) => s.title === 'started in the extension')).toHaveLength(1);
    expect(said(await engine.peekMessages(farOne), 'user')).toEqual(['asked somewhere else']);
    expect(await titles(engine)).toEqual(mineBefore);

    const theirEnv = codexEnv('their-codex-home');
    await terminal(['their private question'], project, theirEnv);
    const theirs = await engineFor(project, theirEnv);
    expect(await titles(theirs)).toEqual(['their private question']);
    expect(await titles(engine)).not.toContain('their private question');
    for (const t of await titles(engine)) expect(await titles(theirs)).not.toContain(t);
    expect((await engine.listAllSessions()).map((s) => s.title)).not.toContain('their private question');
    expect((await theirs.listAllSessions()).map((s) => s.title)).toEqual(['their private question']);
  });
});
