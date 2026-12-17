import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { Engine } from '../../src/core/engine';
import { Worktrees } from '../../src/core/worktrees';
import { ClaudeCodeEngine } from '../../src/engines/cli/claudeCode';
import { OpencodeEngine } from '../../src/engines/opencode/engine';
import type { ModelRef, ToolPart } from '../../src/shared/types';
import type { WorktreeInfo } from '../../src/shared/worktree';
import { findBin, makeContext, record } from '../helpers/context';
import type { TestContext } from '../helpers/context';
import { makeOpencodeProject } from '../helpers/opencodeProject';
// @ts-expect-error plain ESM fixture without types
import { createMockLlm } from '../fixtures/mock-llm.mjs';

/**
 * A worktree session's agent works in the worktree: each engine is given the folder with the
 * session (`createSession(…, { directory })`), and a shell command the agent runs there says so.
 * Real CLIs against the mock model.
 */
type Mock = { listen(): Promise<number>; close(): Promise<void> };

const claudeBin = await findBin('claude', 'CLAUDE_BIN');
const opencodeBin = await findBin('opencode', 'OPENCODE_BIN');
const opencode2Bin = await findBin('opencode2', 'OPENCODE2_BIN');

function commitAll(dir: string): void {
  const git = (...a: string[]) => execFileSync('git', a, { cwd: dir });
  git('add', '-A');
  git('-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qm', 'first', '--allow-empty');
}

async function makeWorktree(ctx: TestContext, cwd: string, title: string): Promise<WorktreeInfo> {
  return new Worktrees({ log: ctx.log }).add({ cwd, title, fallback: 'x', engine: 'opencode', sessionId: '' });
}

/** A folder as `pwd` printed it, in the platform's own spelling: Git Bash on Windows says /c/Users/… for C:\\Users\\…. */
const nativeDir = (printed: string): string => {
  const msys = process.platform === 'win32' && /^\/([a-z])(\/.*)?$/i.exec(printed.trim());
  const p = msys ? `${msys[1].toUpperCase()}:${(msys[2] ?? '/').replace(/\//g, '\\')}` : printed.trim();
  return realpathSync.native(p);
};

/** Run `pwd` as the agent, approve it, and return what it printed. */
async function pwdIn(engine: Engine, sessionId: string, model: ModelRef, tool: string): Promise<string> {
  const rec = record(engine);
  const approve = engine.onEvent((e) => {
    if (e.type === 'permission.asked' && e.request.sessionId === sessionId) void engine.replyPermission?.(sessionId, e.request.id, 'once');
  });
  try {
    await engine.sendPrompt(sessionId, { text: `where [[tool!:${tool} {"command":"pwd","description":"print the folder"}]]`, attachments: [], model });
    await rec.waitIdle(sessionId, 120_000);
  } finally {
    approve.dispose();
  }
  const calls = (await engine.getMessages(sessionId)).flatMap((m) => m.parts).filter((p): p is ToolPart => p.type === 'tool');
  return calls.map((c) => c.output ?? c.error ?? '').join('\n');
}

describe.skipIf(!claudeBin)('worktree sessions: Claude Code', () => {
  let mock: Mock;
  let ctx: TestContext;
  let engine: ClaudeCodeEngine | undefined;
  afterAll(async () => {
    await engine?.dispose();
    await mock?.close();
    ctx?.cleanup();
  });

  it('runs the agent in the worktree', async () => {
    mock = createMockLlm();
    const port = await mock.listen();
    const base = makeContext();
    const project = path.join(base.dir, 'project');
    const home = path.join(base.dir, 'home');
    mkdirSync(project, { recursive: true });
    mkdirSync(home, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: project });
    execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: project });
    writeFileSync(path.join(project, 'a.txt'), 'a\n');
    commitAll(project);
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const k of Object.keys(env)) if (/^(CLAUDE|ANTHROPIC_|OPENAI_|CODEX_)/.test(k)) delete env[k];
    ctx = Object.assign(base, { cwd: () => project, env: { ...env, HOME: home, USERPROFILE: home, ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_API_KEY: 'sk-mock', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1' } });
    ctx.settings['claudeCode.path'] = claudeBin;
    ctx.settings['claudeCode.auth'] = 'apiKey';
    engine = new ClaudeCodeEngine(ctx);
    expect((await engine.start()).state).toBe('ready');
    const wt = await makeWorktree(ctx, project, 'claude here');
    const session = await engine.createSession(undefined, { directory: wt.path });
    const out = await pwdIn(engine, session.id, { providerId: 'claude-code', modelId: 'sonnet' }, 'Bash');
    expect(nativeDir(out)).toBe(realpathSync.native(wt.path));
  }, 180_000);
});

for (const [name, bin] of [
  ['OpenCode 1', opencodeBin],
  ['OpenCode 2', opencode2Bin],
] as const) {
  describe.skipIf(!bin)(`worktree sessions: ${name}`, () => {
    let mock: Mock;
    let engine: OpencodeEngine | undefined;
    let cleanup: (() => void) | undefined;
    afterAll(async () => {
      await engine?.dispose();
      await mock?.close();
      cleanup?.();
    });

    it('creates the session in the worktree, lists it and runs its tools there', async () => {
      mock = createMockLlm();
      const port = await mock.listen();
      const project = makeOpencodeProject(port);
      cleanup = project.cleanup;
      commitAll(project.dir);
      const ctx = makeContext({ cwd: project.dir, env: project.env, settings: { 'opencode.path': bin } });
      engine = new OpencodeEngine(ctx);
      expect((await engine.start()).state).toBe('ready');
      const wt = await makeWorktree(ctx, project.dir, `${name} here`);
      engine.useDirectories([wt.path]);
      const session = await engine.createSession(undefined, { directory: wt.path });
      expect((await engine.listSessions()).map((s) => s.id)).toContain(session.id);
      const out = await pwdIn(engine, session.id, { providerId: 'mock', modelId: 'mock-small' }, name === 'OpenCode 2' ? 'shell' : 'bash');
      expect(nativeDir(out.trim().split('\n').at(-1)!)).toBe(realpathSync.native(wt.path));
    }, 180_000);
  });
}
