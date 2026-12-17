import { describe, expect, it } from 'vitest';
import { vaultArgs } from '../../src/engines/cli/codex';
import { withVaultServer } from '../../src/engines/opencode/server';
import { isLocalProvider } from '../../src/engines/opencode/mapping';
import { stepKind, stepPhrase, stepTarget } from '../../src/shared/steps';

const launch = { command: 'C:\\Program Files\\Code\\Code.exe', args: ['C:\\ext\\dist\\vaultServer.js'], env: { ELECTRON_RUN_AS_NODE: '1', OPENHUB_VAULT_SOCKET: '\\\\.\\pipe\\openhub-vault-1', OPENHUB_VAULT_TOKEN: 'vabc', OPENHUB_VAULT_ENGINE: 'codex' } };

describe('starting the saved-secrets tool server', () => {
  it('Codex: TOML overrides, pre-approved, nothing without a saved secret', () => {
    expect(vaultArgs(undefined)).toEqual([]);
    const args = vaultArgs(launch);
    expect(args).toContain('mcp_servers.openhub_vault.command="C:\\\\Program Files\\\\Code\\\\Code.exe"');
    expect(args).toContain('mcp_servers.openhub_vault.args=["C:\\\\ext\\\\dist\\\\vaultServer.js"]');
    expect(args.find((a) => a.startsWith('mcp_servers.openhub_vault.env='))).toContain('ELECTRON_RUN_AS_NODE="1"');
    expect(args).toContain('mcp_servers.openhub_vault.default_tools_approval_mode=approve');
  });

  it("opencode: added to the user's own OPENCODE_CONFIG_CONTENT, which is kept", () => {
    const merged = JSON.parse(withVaultServer(JSON.stringify({ model: 'x/y', mcp: { mine: { type: 'local', command: ['a'] } } }), launch)!);
    expect(merged.model).toBe('x/y');
    expect(Object.keys(merged.mcp)).toEqual(['mine', 'openhub_vault']);
    expect(merged.mcp.openhub_vault).toEqual({ type: 'local', command: [launch.command, ...launch.args], environment: launch.env, enabled: true });
    expect(withVaultServer('not json', launch)).toBeUndefined();
    expect(JSON.parse(withVaultServer(undefined, launch)!).mcp.openhub_vault.enabled).toBe(true);
  });

  it('knows local providers, and draws the tool as a web step', () => {
    expect(isLocalProvider({ id: 'ollama' })).toBe(true);
    expect(isLocalProvider({ id: 'mine', options: { baseURL: 'http://127.0.0.1:1234/v1' } })).toBe(true);
    expect(isLocalProvider({ id: 'anthropic' })).toBe(false);
    for (const tool of ['mcp__openhub_vault__openhub_request', 'openhub_vault_openhub_request', 'openhub_vault__openhub_request']) expect(stepKind(tool)).toBe('web');
    expect(stepPhrase('web', 'openhub_vault_openhub_request', 'done')).toBe('Used a saved secret');
    expect(stepTarget({ title: '', input: { secret: 'wiki-pat', method: 'GET', url: 'https://wiki.example.com/x' } }, 'web').text).toBe('wiki.example.com/x · wiki-pat');
  });
});
