import { describe, expect, it } from 'vitest';
import { EMPTY_RETRY_MS, FAILED_RETRY_MS, modelListNote, retryDelay } from '../../src/shared/modelList';
import type { EngineStatus } from '../../src/shared/types';

describe('model list: when to ask again', () => {
  it('waits longer after every failed try, and gives up after about a minute', () => {
    const waits = [0, 1, 2, 3, 4, 5].map((n) => retryDelay('failed', n)!);
    expect(waits).toEqual([...FAILED_RETRY_MS]);
    for (let i = 1; i < waits.length; i++) expect(waits[i]).toBeGreaterThan(waits[i - 1]);
    expect(waits[0]).toBeLessThanOrEqual(1000);
    expect(waits.reduce((a, b) => a + b, 0)).toBe(60_000);
    expect(retryDelay('failed', waits.length)).toBeUndefined();
  });

  it('checks an empty list a few more times, for a shorter while', () => {
    expect([0, 1, 2].map((n) => retryDelay('empty', n))).toEqual([...EMPTY_RETRY_MS]);
    expect(retryDelay('empty', EMPTY_RETRY_MS.length)).toBeUndefined();
    expect(EMPTY_RETRY_MS.reduce((a, b) => a + b, 0)).toBeLessThan(FAILED_RETRY_MS.reduce((a, b) => a + b, 0));
  });
});

describe('model list: what the picker says when it has nothing to show', () => {
  const engine = (state: EngineStatus['state'], detail?: string): EngineStatus => ({ engine: 'opencode', state, detail });

  it('names the engine that is starting, in its own words when the start is slow', () => {
    expect(modelListNote({ state: 'loading' }, engine('starting', 'Starting opencode…'), 'opencode', true)).toEqual({ text: 'Starting opencode… Its models show up here as soon as it is running.', retry: false, busy: true });
    expect(modelListNote({ state: 'loading' }, engine('starting'), 'opencode', true).text).toBe('Starting opencode… Its models show up here as soon as it is running.');
    expect(modelListNote({ state: 'loading' }, engine('starting', 'opencode is taking longer than usual to start. Still waiting for it…'), 'opencode', true).text).toBe('opencode is taking longer than usual to start. Still waiting for it… Its models show up here as soon as it is running.');
  });

  it('says the list is loading, or being checked again, once the engine runs', () => {
    expect(modelListNote({ state: 'loading' }, engine('ready'), 'opencode', false)).toEqual({ text: 'Loading the models of opencode… They show up here by themselves.', retry: false, busy: true });
    // The chat as a whole is still loading (sessions, MCP): the same.
    expect(modelListNote({ state: 'ready' }, engine('ready'), 'opencode', true).busy).toBe(true);
    const checking = modelListNote({ state: 'checking' }, engine('ready'), 'opencode', false);
    expect(checking.text).toMatch(/^opencode has listed no models yet\. Checking again…/);
    expect(checking.text).toMatch(/connect one/);
    expect(checking).toMatchObject({ retry: false, busy: true });
  });

  it('gives the reason and offers to try again when the list could not be loaded or the engine did not start', () => {
    expect(modelListNote({ state: 'failed', detail: 'opencode server unreachable (GET config/providers): timeout' }, engine('ready'), 'opencode', false)).toEqual({ text: 'Could not load the models of opencode. opencode server unreachable (GET config/providers): timeout', retry: true, busy: false });
    expect(modelListNote({ state: 'failed', detail: 'x' }, engine('unavailable', 'opencode serve did not start within 120s.'), 'opencode', false)).toEqual({ text: 'opencode did not start, so its models cannot be listed. opencode serve did not start within 120s.', retry: true, busy: false });
    expect(modelListNote({ state: 'ready' }, engine('unavailable'), 'opencode', false).text).toBe('opencode did not start, so its models cannot be listed.');
  });

  it('says there are no models only when that is what the engine answered', () => {
    expect(modelListNote({ state: 'ready' }, engine('ready'), 'opencode', false)).toEqual({ text: 'No models yet. Connect a provider to see its models here.', retry: false, busy: false });
    expect(modelListNote({ state: 'ready' }, undefined, 'opencode', false).retry).toBe(false);
  });
});
