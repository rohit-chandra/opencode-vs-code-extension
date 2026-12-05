import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { OpencodeEngine } from '../../src/engines/opencode/engine';
import type { OpencodeConnection } from '../../src/engines/opencode/client';
import { ChatController } from '../../src/ui/controller';
import { UsageLedger } from '../../src/core/usageLedger';
import type { Engine } from '../../src/core/engine';
import type { EngineId } from '../../src/shared/types';
import { findBin, makeContext, MemoryStore, sleep } from '../helpers/context';
import type { TestContext } from '../helpers/context';
import { FakeHost } from '../helpers/fakeHost';
import { startFaultProxy } from '../helpers/faultProxy';
import type { Fault } from '../helpers/faultProxy';
import { makeOpencodeProject, makeOpencodeV2Project } from '../helpers/opencodeProject';

/**
 * The model list right after a start, when the server is slow, busy or not there yet: it has to
 * arrive by itself, without a reload of the window, on both opencode APIs.
 *
 * The server is the real one. What goes wrong is injected between it and the extension: a
 * proxy that fails or empties the catalogue requests, and a launcher that starts the CLI late.
 */
const bins = { v1: await findBin('opencode', 'OPENCODE_BIN'), v2: await findBin('opencode2', 'OPENCODE2_BIN') };
/** The requests that list the models: OpenCode 1 asks `/config/providers` (and `/api/model` for integrations), OpenCode 2 `/api/model`. */
const LISTS_MODELS = /^\/(config\/providers|api\/model)$/;
const hasMock = (s: { providers: { id: string; models: unknown[] }[] }) => s.providers.some((p) => p.id === 'mock' && p.models.length === 2);

for (const api of ['v1', 'v2'] as const) {
  const bin = bins[api];
  describe.skipIf(!bin)(`model list after a start (${api === 'v1' ? 'OpenCode 1' : 'OpenCode 2'}, real server)`, () => {
    let project: ReturnType<typeof makeOpencodeProject>;
    let ownerCtx: TestContext;
    let owner: OpencodeEngine;
    let proxy: Awaited<ReturnType<typeof startFaultProxy>>;
    const cleanups: (() => Promise<void> | void)[] = [];

    /** A chat in a new window (nothing saved, nothing in memory) attached to the server through the proxy. */
    const attach = async () => {
      const conn = (owner as unknown as { server: { connection: OpencodeConnection } }).server.connection;
      const ctx = makeContext({ cwd: project.dir, env: project.env, settings: { 'opencode.serverUrl': proxy.url, 'opencode.serverPassword': conn.password } });
      const engine = new OpencodeEngine(ctx);
      const host = new FakeHost(ctx);
      const controller = new ChatController(new Map<EngineId, Engine>([['opencode', engine]]), new UsageLedger(new MemoryStore()), host);
      cleanups.push(async () => {
        controller.dispose();
        await engine.dispose();
        ctx.cleanup();
      });
      await controller.handleMessage({ type: 'ready' });
      return { ctx, engine, host, controller };
    };
    const savedLists = (ctx: TestContext) => {
      const dir = path.join(ctx.storageDir, 'catalog');
      return existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith('.json')).map((n) => JSON.parse(readFileSync(path.join(dir, n), 'utf8')) as { snapshot: { providers: { id: string; models: unknown[] }[] } }) : [];
    };

    beforeAll(async () => {
      project = api === 'v1' ? makeOpencodeProject(9) : makeOpencodeV2Project(9);
      ownerCtx = makeContext({ cwd: project.dir, env: project.env, settings: { 'opencode.path': bin } });
      owner = new OpencodeEngine(ownerCtx);
      const status = await owner.start();
      expect(status.detail ?? '').toBe('');
      proxy = await startFaultProxy((owner as unknown as { server: { connection: OpencodeConnection } }).server.connection.baseUrl);
    });

    afterAll(async () => {
      for (const c of cleanups.reverse()) await c();
      await proxy?.close();
      await owner?.dispose();
      await sleep(300);
      project?.cleanup();
      ownerCtx?.cleanup();
    });

    it('asks again when the first request for the models fails, and shows them without a reload', async () => {
      let failures = 0;
      let broken = true;
      proxy.fault = (method, pathname): Fault | undefined => (broken && method === 'GET' && pathname === (api === 'v1' ? '/config/providers' : '/api/model') ? (failures++, { status: 503, body: 'still starting' }) : undefined);
      const { ctx, host, controller } = await attach();
      controller.catalogRetryScale = 0.2;
      await controller.activate();
      // The start is over and the list is not there: the picker says it is loading, not that there are no models.
      expect(failures).toBeGreaterThan(0);
      expect(host.view!.loading).toBe(false);
      expect(host.view!.providers).toEqual([]);
      expect(host.view!.modelList).toEqual({ state: 'loading' });
      // An empty list is not saved as what the engine offers.
      await controller.flush();
      expect(savedLists(ctx)).toEqual([]);
      // It is asked again, with a wait in between, for as long as that takes.
      const before = failures;
      await host.until(() => failures >= before + 2, 15_000, 'two more tries');
      expect(host.view!.modelList).toEqual({ state: 'loading' });
      broken = false;
      const v = await host.until(hasMock, 15_000, 'the models after the failed requests');
      await host.until((s) => s.modelList.state === 'ready', 5000, 'the list to be marked as there');
      expect(v.model).toEqual({ providerId: 'mock', modelId: 'mock-small' });
      expect(host.view!.notice?.text ?? '').not.toMatch(/^Connected:/);
      await controller.flush();
      expect(savedLists(ctx).some((f) => hasMock(f.snapshot))).toBe(true);
    });

    it('asks again when the server answers before it has any models', async () => {
      let empty = true;
      proxy.fault = (method, pathname): Fault | undefined => (empty && method === 'GET' && LISTS_MODELS.test(pathname) ? { json: pathname === '/config/providers' ? { providers: [], default: {} } : { data: [] } } : undefined);
      const { host, controller } = await attach();
      controller.catalogRetryScale = 0.2;
      await controller.activate();
      expect(host.view!.providers.flatMap((p) => p.models)).toEqual([]);
      expect(host.view!.modelList).toEqual({ state: 'checking' });
      empty = false;
      await host.until(hasMock, 15_000, 'the models once the server has them');
      await host.until((s) => s.modelList.state === 'ready', 5000, 'the list to be marked as there');
    });

    it('says why when the models cannot be loaded at all, and "Try again" loads them', async () => {
      let broken = true;
      proxy.fault = (method, pathname): Fault | undefined => (broken && method === 'GET' && LISTS_MODELS.test(pathname) ? { status: 503, body: 'still starting' } : undefined);
      const { host, controller } = await attach();
      controller.catalogRetryScale = 0.002;
      await controller.activate();
      const failed = await host.until((s) => s.modelList.state === 'failed', 20_000, 'giving up');
      expect(failed.providers).toEqual([]);
      expect((failed.modelList as { detail: string }).detail).toMatch(/failed \(503\): still starting/);
      // Opening the picker asks again by itself…
      const asked = proxy.requests.filter((r) => LISTS_MODELS.test(r.split(' ')[1])).length;
      await controller.handleMessage({ type: 'modelsShown' });
      await host.until(() => proxy.requests.filter((r) => LISTS_MODELS.test(r.split(' ')[1])).length > asked, 5000, 'another request when the picker opens');
      await host.until((s) => s.modelList.state === 'failed', 20_000, 'giving up again');
      // …and so does the button, once the server answers.
      broken = false;
      await controller.handleMessage({ type: 'retryModels' });
      expect(hasMock(host.view!)).toBe(true);
      expect(host.view!.modelList).toEqual({ state: 'ready' });
    });

    it('keeps the list from last time on screen when the fresh one cannot be fetched', async () => {
      proxy.fault = undefined;
      const first = await attach();
      await first.controller.activate();
      expect(hasMock(first.host.view!)).toBe(true);
      await first.controller.flush();
      // The next window, same storage: the server does not answer the catalogue requests in time.
      let broken = true;
      proxy.fault = (method, pathname): Fault | undefined => (broken && method === 'GET' && LISTS_MODELS.test(pathname) ? { status: 503 } : undefined);
      const engine = new OpencodeEngine(first.ctx);
      const host = new FakeHost(first.ctx);
      const controller = new ChatController(new Map<EngineId, Engine>([['opencode', engine]]), new UsageLedger(new MemoryStore()), host);
      cleanups.push(async () => {
        controller.dispose();
        await engine.dispose();
      });
      controller.catalogRetryScale = 0.2;
      await controller.handleMessage({ type: 'ready' });
      await controller.activate();
      expect(hasMock(host.view!)).toBe(true);
      expect(host.view!.model).toEqual({ providerId: 'mock', modelId: 'mock-small' });
      expect(host.view!.modelList).toEqual({ state: 'ready' });
      broken = false;
    });
  });

  describe.skipIf(!bin)(`a slow first start (${api === 'v1' ? 'OpenCode 1' : 'OpenCode 2'}, real CLI started late)`, () => {
    let project: ReturnType<typeof makeOpencodeProject>;
    let ctx: TestContext;
    let dir: string;
    let engine: OpencodeEngine;
    let controller: ChatController;
    let host: FakeHost;
    const DELAY_MS = 2500;

    beforeAll(() => {
      project = api === 'v1' ? makeOpencodeProject(9) : makeOpencodeV2Project(9);
      // A launcher that takes its time before it runs the real CLI, as a cold first start does.
      dir = mkdtempSync(path.join(os.tmpdir(), 'ochub-slow-'));
      const script = path.join(dir, 'slow.mjs');
      writeFileSync(
        script,
        `import { spawn } from 'node:child_process';
const [bin, ...args] = process.argv.slice(2);
let child;
const timer = setTimeout(() => {
  child = spawn(bin, args, { stdio: 'inherit', shell: process.platform === 'win32' && /\\.(cmd|bat)$/i.test(bin) });
  child.on('exit', (code) => process.exit(code ?? 1));
}, Number(process.env.OCHUB_TEST_START_DELAY ?? 0));
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => { clearTimeout(timer); child ? child.kill(signal) : process.exit(1); });
`,
      );
      let launcher: string;
      if (process.platform === 'win32') {
        launcher = path.join(dir, 'opencode.cmd');
        writeFileSync(launcher, `@"${process.execPath}" "${script}" "${bin}" %*\r\n`);
      } else {
        launcher = path.join(dir, 'opencode');
        writeFileSync(launcher, `#!/bin/sh\nexec "${process.execPath}" "${script}" "${bin}" "$@"\n`);
        chmodSync(launcher, 0o755);
      }
      ctx = makeContext({ cwd: project.dir, env: { ...project.env, OCHUB_TEST_START_DELAY: String(DELAY_MS) }, settings: { 'opencode.path': launcher } });
      engine = new OpencodeEngine(ctx);
      host = new FakeHost(ctx);
      controller = new ChatController(new Map<EngineId, Engine>([['opencode', engine]]), new UsageLedger(new MemoryStore()), host);
    });

    afterAll(async () => {
      controller?.dispose();
      await engine?.dispose();
      await sleep(300);
      project?.cleanup();
      ctx?.cleanup();
      rmSync(dir, { recursive: true, force: true });
    });

    it('says that the start is slow, and when it ran out of time "Try again" brings the models without a reload', async () => {
      await controller.handleMessage({ type: 'ready' });
      // Too little time for this start: the engine gives up.
      engine.slowStartAfterMs = 300;
      engine.startTimeoutMs = 1200;
      const activating = controller.activate();
      const slow = await host.until((s) => /taking longer than usual to start/.test(s.engines[0].detail ?? ''), 10_000, 'the slow start to be mentioned');
      expect(slow.engines[0].state).toBe('starting');
      expect(slow.modelList).toEqual({ state: 'loading' });
      await activating;
      expect(host.view!.engines[0].state).toBe('unavailable');
      expect(host.view!.engines[0].detail).toMatch(/^opencode serve did not start within 1s\./);
      expect(host.view!.modelList.state).toBe('failed');
      expect(host.view!.loading).toBe(false);

      // With the time a cold start needs, the same button gets the list.
      engine.startTimeoutMs = undefined;
      await controller.handleMessage({ type: 'retryModels' });
      expect(host.view!.engines[0].state).toBe('ready');
      expect(hasMock(host.view!)).toBe(true);
      expect(host.view!.modelList).toEqual({ state: 'ready' });
      expect(host.view!.model).toEqual({ providerId: 'mock', modelId: 'mock-small' });
    });
  });
}
