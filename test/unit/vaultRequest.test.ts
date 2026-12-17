import * as net from 'node:net';
import { describe, expect, it } from 'vitest';
import { checkCall, requestHeaders, runVaultCall, scrub, secretForms } from '../../src/core/vaultRequest';
import { VaultBridge } from '../../src/core/vaultBridge';
import { Vault } from '../../src/core/vault';
import { bodyTitle, lineChange, vaultStep } from '../../src/shared/vault';

const VALUE = 'wkp_' + '8fK2mQ9xTzL4vR7nB1cD6hJ3';
const entry = { name: 'wiki-pat', site: 'wiki.example.com', auth: { style: 'bearer' as const } };

/** A fetch that records what it was given and answers with `reply`. */
function fakeFetch(reply: (url: URL, init: RequestInit) => Response) {
  const calls: { url: URL; init: RequestInit }[] = [];
  const f = (async (url: URL, init: RequestInit) => {
    calls.push({ url, init });
    return reply(url, init);
  }) as unknown as typeof fetch;
  return { f, calls };
}

describe('saved secret requests: host rules', () => {
  it('allows only https on the exact site', () => {
    expect(checkCall({ secret: 'wiki-pat', method: 'GET', url: 'https://wiki.example.com/x' }, 'wiki.example.com')).toHaveProperty('url');
    expect(checkCall({ secret: 'wiki-pat', method: 'GET', url: 'http://wiki.example.com/x' }, 'wiki.example.com')).toEqual({ problem: expect.stringMatching(/Only https/) });
    expect(checkCall({ secret: 'wiki-pat', method: 'GET', url: 'https://evil.example.com/x' }, 'wiki.example.com')).toEqual({ problem: expect.stringMatching(/only on wiki.example.com/) });
    expect(checkCall({ secret: 'wiki-pat', method: 'GET', url: 'https://wiki.example.com.evil.io/' }, 'wiki.example.com')).toHaveProperty('problem');
    expect(checkCall({ secret: 'wiki-pat', method: 'GET', url: 'https://sub.wiki.example.com/' }, 'wiki.example.com')).toHaveProperty('problem');
    expect(checkCall({ secret: 'wiki-pat', method: 'GET', url: 'https://wiki.example.com:8443/' }, 'wiki.example.com')).toHaveProperty('problem');
    expect(checkCall({ secret: 'wiki-pat', method: 'GET', url: 'https://wiki.example.com:8443/' }, 'wiki.example.com:8443')).toHaveProperty('url');
    expect(checkCall({ secret: 'wiki-pat', method: 'GET', url: 'https://u:p@wiki.example.com/' }, 'wiki.example.com')).toHaveProperty('problem');
    expect(checkCall({ secret: 'wiki-pat', method: 'TRACE', url: 'https://wiki.example.com/' }, 'wiki.example.com')).toHaveProperty('problem');
  });

  it('strips credentials the agent sets and adds the secret itself', () => {
    const { headers, stripped } = requestHeaders({ Authorization: 'Bearer stolen', Cookie: 'a=b', 'X-Api-Key': 'k', Accept: 'application/json', 'Bad\nName': 'x' }, { style: 'bearer' }, VALUE);
    expect(headers).toEqual({ Accept: 'application/json', Authorization: `Bearer ${VALUE}` });
    expect(stripped).toEqual(['Authorization', 'Cookie', 'X-Api-Key']);
    expect(requestHeaders({}, { style: 'basic', user: 'me' }, VALUE).headers.Authorization).toBe(`Basic ${Buffer.from(`me:${VALUE}`).toString('base64')}`);
    expect(requestHeaders({ 'PRIVATE-TOKEN': 'x' }, { style: 'header', header: 'PRIVATE-TOKEN' }, VALUE).headers).toEqual({ 'PRIVATE-TOKEN': VALUE });
  });

  it('scrubs the value in every encoding', () => {
    const b64 = Buffer.from(VALUE).toString('base64');
    const basic = Buffer.from(`me:${VALUE}`).toString('base64');
    const text = `plain ${VALUE} b64 ${b64} url ${encodeURIComponent(VALUE + '/')} basic ${basic}`;
    const out = scrub(text, VALUE, { style: 'basic', user: 'me' }, 'wiki-pat');
    for (const f of secretForms(VALUE, { style: 'basic', user: 'me' })) expect(out).not.toContain(f);
    expect(out).toContain('[wiki-pat]');
  });

  it('does not follow redirects and says where it went', async () => {
    const { f, calls } = fakeFetch(() => new Response(null, { status: 302, headers: { location: 'https://other.example.com/login' } }));
    const r = await runVaultCall({ secret: 'wiki-pat', method: 'GET', url: 'https://wiki.example.com/page' }, entry, VALUE, { fetch: f });
    expect(calls[0].init.redirect).toBe('manual');
    expect(r.text).toMatch(/Redirect not followed: Location: https:\/\/other.example.com\/login/);
  });

  it('sends the header, scrubs an echo of the token, and cuts large answers', async () => {
    const { f, calls } = fakeFetch((_u, init) => new Response(`you sent ${(init.headers as Record<string, string>).Authorization} ${'x'.repeat(5000)}`, { status: 200, headers: { 'content-type': 'text/plain' } }));
    const r = await runVaultCall({ secret: 'wiki-pat', method: 'GET', url: 'https://wiki.example.com/page', headers: { Authorization: 'nope' } }, entry, VALUE, { fetch: f, maxBytes: 1000 });
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe(`Bearer ${VALUE}`);
    expect(r.text).not.toContain(VALUE);
    expect(r.text).toContain('Bearer [wiki-pat]');
    expect(r.text).toMatch(/Cut at 1 KB/);
    expect(r.text).toMatch(/removed these headers.*Authorization/);
  });

  it('refuses without fetching when the rules say no', async () => {
    const { f, calls } = fakeFetch(() => new Response('x'));
    const r = await runVaultCall({ secret: 'wiki-pat', method: 'GET', url: 'https://attacker.example.net/?t=1' }, entry, VALUE, { fetch: f });
    expect(r.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

describe('saved secret helpers', () => {
  it('summarise a change', () => {
    expect(lineChange('a\nb\nc', 'a\nc\nd\ne')).toEqual({ added: 2, removed: 1 });
    expect(bodyTitle('{"title":"Release notes","body":"x"}')).toBe('Release notes');
    expect(bodyTitle('not json')).toBeUndefined();
    expect(vaultStep({ secret: 'wiki-pat', method: 'PUT', url: 'https://wiki.example.com/rest/api/content/1' })).toEqual({ verb: 'Changed', target: 'wiki.example.com/rest/api/content/1 · wiki-pat' });
  });
});

describe('vault storage', () => {
  const store = () => {
    const kv = new Map<string, unknown>();
    const secrets = new Map<string, string>();
    return {
      kv,
      secrets,
      vault: (win = 'w1') =>
        new Vault(
          { get: async (k) => secrets.get(k), set: async (k, v) => void secrets.set(k, v), delete: async (k) => void secrets.delete(k) },
          { get: <T>(k: string) => kv.get(k) as T, update: (k, v) => void kv.set(k, v) },
          win,
        ),
    };
  };

  it('keeps values in the secret store only, and sweeps session secrets of old windows', async () => {
    const s = store();
    const v = s.vault('w1');
    await v.save({ name: 'wiki-pat', site: 'https://wiki.example.com/x', keep: 'session' }, VALUE);
    await v.save({ name: 'jira-token', site: 'jira.example.com', keep: 'forever' }, 'other-value-123456');
    expect(JSON.stringify([...s.kv.values()])).not.toContain(VALUE);
    expect(s.secrets.get('opencodeHub.vault.wiki-pat')).toBe(VALUE);
    expect(v.get('wiki-pat')?.site).toBe('wiki.example.com');
    await expect(v.save({ name: 'wiki-pat', site: 'wiki.example.com', keep: 'forever' }, 'x')).rejects.toThrow(/saved already/);
    await expect(v.save({ name: 'Bad Name', site: 'wiki.example.com', keep: 'forever' }, 'x')).rejects.toThrow(/lowercase/);
    await expect(v.save({ name: 'plain', site: 'http://wiki.example.com', keep: 'forever' }, 'x')).rejects.toThrow(/https/);
    const next = s.vault('w2');
    expect(await next.sweep()).toEqual(['wiki-pat']);
    expect(next.list().map((e) => e.name)).toEqual(['jira-token']);
    expect(s.secrets.has('opencodeHub.vault.wiki-pat')).toBe(false);
  });

  it('removes a session secret with its session', async () => {
    const s = store();
    const v = s.vault();
    await v.save({ name: 'a-pat', site: 'a.example.com', keep: 'session' }, 'v1-aaaaaaaaaa');
    await v.bind(['a-pat'], 'claude-code:s1');
    expect(v.usableBy(v.get('a-pat')!, 'claude-code:s2')).toBe(false);
    expect(v.usableBy(v.get('a-pat')!, 'claude-code:s1')).toBe(true);
    expect(await v.sessionDeleted('claude-code:s1')).toEqual(['a-pat']);
  });
});

describe('vault channel', () => {
  it('answers only callers with the token', async () => {
    const bridge = new VaultBridge({ log: { info() {}, warn() {}, error() {}, debug() {} } as never, script: '/x.js', active: () => true, handler: async (caller, tool, args) => ({ text: `${caller.engine} ${tool} ${JSON.stringify(args)}`, isError: false }) });
    await bridge.start();
    const launch = bridge.launch('codex')!;
    expect(launch.env.OPENHUB_VAULT_ENGINE).toBe('codex');
    const ask = (msg: object) =>
      new Promise<string>((resolve) => {
        const s = net.createConnection(launch.env.OPENHUB_VAULT_SOCKET);
        s.setEncoding('utf8');
        s.on('data', (d: string) => (resolve(d), s.end()));
        s.write(JSON.stringify(msg) + '\n');
      });
    expect(JSON.parse(await ask({ token: launch.env.OPENHUB_VAULT_TOKEN, id: 1, tool: 'openhub_saved_secrets', args: {}, engine: 'codex' }))).toEqual({ id: 1, text: 'codex openhub_saved_secrets {}', isError: false });
    expect(JSON.parse(await ask({ token: 'wrong', id: 2, tool: 'openhub_saved_secrets', engine: 'codex' })).isError).toBe(true);
    bridge.dispose();
  });
});
