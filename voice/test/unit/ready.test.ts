import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { announceReady } from '../../src/ready';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('OpenHub Voice: telling OpenHub it has started', () => {
  it('starts with VS Code, so an install is seen without a reload and its commands are listed', () => {
    const pkg = JSON.parse(readFileSync(path.join(__dirname, '../../package.json'), 'utf8')) as { activationEvents: string[] };
    expect(pkg.activationEvents).toContain('onStartupFinished');
    // Kept for VS Code versions that start it late: a command still starts it.
    expect(pkg.activationEvents).toContain('onCommand:openhubVoice.status');
  });

  it('sends ready once when OpenHub is there', async () => {
    let sent = 0;
    announceReady({ hasOpenHub: async () => true, send: () => sent++, waits: [5, 5] });
    await wait(40);
    expect(sent).toBe(1);
  });

  it('asks again when OpenHub registers its command later, then sends once', async () => {
    let asked = 0;
    let sent = 0;
    announceReady({ hasOpenHub: async () => ++asked >= 3, send: () => sent++, waits: [5, 5, 5] });
    await wait(80);
    expect(asked).toBe(3);
    expect(sent).toBe(1);
  });

  it('gives up quietly without OpenHub, and stops when told to', async () => {
    let asked = 0;
    let sent = 0;
    announceReady({ hasOpenHub: async () => (asked++, false), send: () => sent++, waits: [5, 5] });
    await wait(60);
    expect(asked).toBe(3);
    expect(sent).toBe(0);

    let later = 0;
    const stop = announceReady({ hasOpenHub: async () => (later++, false), send: () => sent++, waits: [20, 20] });
    await wait(5);
    stop();
    await wait(60);
    expect(later).toBe(1);
    expect(sent).toBe(0);
  });

  it('a failing look for OpenHub counts as not there', async () => {
    let sent = 0;
    announceReady({ hasOpenHub: () => Promise.reject(new Error('gone')), send: () => sent++, waits: [] });
    await wait(20);
    expect(sent).toBe(0);
  });
});
