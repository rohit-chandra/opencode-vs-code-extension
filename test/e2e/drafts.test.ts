import { mkdtempSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Engine } from '../../src/core/engine';
import { UsageLedger } from '../../src/core/usageLedger';
import { DirectEngine } from '../../src/engines/direct/engine';
import { McpManager } from '../../src/mcp/manager';
import type { HostToWebview } from '../../src/shared/protocol';
import type { EngineId } from '../../src/shared/types';
import { ChatController } from '../../src/ui/controller';
import { MemoryStore, makeContext } from '../helpers/context';
import { FakeHost } from '../helpers/fakeHost';

/** Unsent drafts survive the view (or VS Code) reloading: the host keeps them per engine and session. */
describe('drafts of the message box (ChatController)', () => {
  function setup(state?: MemoryStore) {
    const cwd = mkdtempSync(path.join(os.tmpdir(), 'oh-drafts-'));
    const ctx = makeContext({ cwd, settings: { defaultEngine: 'direct' } });
    const mcp = new McpManager({ log: ctx.log, cwd: ctx.cwd, readConfig: () => ({}), writeEnabled: async () => undefined });
    const host = new FakeHost(ctx);
    if (state) host.state = state;
    const controller = new ChatController(new Map<EngineId, Engine>([['direct', new DirectEngine(ctx, mcp)]]), new UsageLedger(new MemoryStore()), host);
    return { host, controller };
  }
  const drafts = (posted: HostToWebview[]) => posted.filter((m): m is Extract<HostToWebview, { type: 'draft' }> => m.type === 'draft');

  it('keeps a draft across a new controller (a reload) and forgets it once sent or cleared', async () => {
    const a = setup();
    await a.controller.handleMessage({ type: 'draftSave', key: 'direct:s1', text: 'half a thought' });
    await a.controller.handleMessage({ type: 'draftSave', key: 'direct:new', text: 'another' });

    const b = setup(a.host.state);
    await b.controller.handleMessage({ type: 'draftLoad', key: 'direct:s1' });
    await b.controller.handleMessage({ type: 'draftLoad', key: 'direct:s2' });
    expect(drafts(b.host.posted)).toEqual([
      { type: 'draft', key: 'direct:s1', text: 'half a thought' },
      { type: 'draft', key: 'direct:s2', text: '' },
    ]);

    await b.controller.handleMessage({ type: 'draftSave', key: 'direct:s1', text: '' });
    await b.controller.handleMessage({ type: 'draftLoad', key: 'direct:s1' });
    expect(drafts(b.host.posted).at(-1)).toEqual({ type: 'draft', key: 'direct:s1', text: '' });
    await b.controller.handleMessage({ type: 'draftLoad', key: 'direct:new' });
    expect(drafts(b.host.posted).at(-1)?.text).toBe('another');
  });

  it('keeps the newest 30 drafts and cuts a very long one', async () => {
    const a = setup();
    for (let i = 0; i < 35; i++) {
      await a.controller.handleMessage({ type: 'draftSave', key: `direct:s${i}`, text: `draft ${i}` });
      await new Promise((r) => setTimeout(r, 2));
    }
    await a.controller.handleMessage({ type: 'draftSave', key: 'direct:long', text: 'x'.repeat(25_000) });
    const kept = a.host.state.get<Record<string, { text: string }>>('drafts') ?? {};
    expect(Object.keys(kept)).toHaveLength(30);
    expect(kept['direct:s0']).toBeUndefined();
    expect(kept['direct:long'].text).toHaveLength(20_000);
  });
});
