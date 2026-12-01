import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * A throw-away project configured so the real opencode server talks to the mock LLM,
 * with one MCP server, one custom command and `bash` set to ask for permission.
 * XDG dirs are redirected so the developer's own opencode data is never touched.
 */
export function makeOpencodeProject(mockPort: number): { dir: string; env: NodeJS.ProcessEnv; cleanup(): void } {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ochub-oc-'));
  const dir = path.join(root, 'project');
  mkdirSync(path.join(dir, '.opencode', 'command'), { recursive: true });
  writeFileSync(
    path.join(dir, 'opencode.json'),
    JSON.stringify(
      {
        $schema: 'https://opencode.ai/config.json',
        model: 'mock/mock-small',
        small_model: 'mock/mock-small',
        autoupdate: false,
        share: 'disabled',
        permission: { bash: 'ask' },
        provider: {
          mock: {
            npm: '@ai-sdk/openai-compatible',
            name: 'Mock Provider',
            options: { baseURL: `http://127.0.0.1:${mockPort}/v1`, apiKey: 'sk-mock' },
            models: { 'mock-small': { name: 'Mock Small' }, 'mock-large': { name: 'Mock Large', reasoning: true, variants: { low: { reasoningEffort: 'low' }, high: { reasoningEffort: 'high' } } } },
          },
        },
        mcp: { mockmcp: { type: 'local', command: [process.execPath, path.resolve('test/fixtures/mock-mcp.mjs')], enabled: true } },
      },
      null,
      2,
    ),
  );
  writeFileSync(path.join(dir, '.opencode', 'command', 'greet.md'), '---\ndescription: Greet someone\n---\nSay hello to $ARGUMENTS\n');
  writeFileSync(path.join(dir, 'hello.txt'), 'the secret word is pineapple\n');
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir });
  } catch {
    /* git is optional */
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    XDG_DATA_HOME: path.join(root, 'data'),
    XDG_CONFIG_HOME: path.join(root, 'config'),
    XDG_CACHE_HOME: path.join(root, 'cache'),
    XDG_STATE_HOME: path.join(root, 'state'),
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    // The tests bring their own models. Without this the server downloads the public model catalogue
    // while it runs, and stops answering for as long as that host is slow.
    OPENCODE_DISABLE_MODELS_FETCH: '1',
  };
  // Keep provider credentials of the host machine out of the test server.
  for (const k of Object.keys(env)) if (/^(AWS_|ANTHROPIC_|OPENAI_|GITHUB_TOKEN|GH_TOKEN|GOOGLE_|GEMINI_|OPENROUTER_)/.test(k)) delete env[k];
  offline(env);
  return {
    dir,
    env,
    cleanup: () => {
      try {
        // The server may still be flushing files while it shuts down.
        rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch {
        /* best effort: it is a temp directory */
      }
    },
  };
}

/**
 * The same throw-away project in OpenCode 2's configuration format (`providers`, `permissions`,
 * `mcp.servers`, `commands`).
 */
export function makeOpencodeV2Project(mockPort: number): { dir: string; env: NodeJS.ProcessEnv; cleanup(): void } {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ochub-oc2-'));
  const dir = path.join(root, 'project');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, 'opencode.json'),
    JSON.stringify(
      {
        $schema: 'https://opencode.ai/config.json',
        model: 'mock/mock-small',
        update: 'disable',
        share: 'disabled',
        permissions: [{ action: 'shell', resource: '*', effect: 'ask' }],
        providers: {
          mock: {
            name: 'Mock Provider',
            package: '@opencode/ai/providers/openai-compatible',
            settings: { baseURL: `http://127.0.0.1:${mockPort}/v1`, apiKey: 'sk-from-config' },
            models: {
              'mock-small': { name: 'Mock Small' },
              'mock-large': { name: 'Mock Large', variants: [{ id: 'low', body: { reasoning_effort: 'low' } }, { id: 'high', body: { reasoning_effort: 'high' } }] },
            },
          },
        },
        mcp: { servers: { mockmcp: { type: 'local', command: [process.execPath, path.resolve('test/fixtures/mock-mcp.mjs')] } } },
        commands: { greet: { description: 'Greet someone', template: 'Say hello to $ARGUMENTS' } },
      },
      null,
      2,
    ),
  );
  writeFileSync(path.join(dir, 'hello.txt'), 'the secret word is pineapple\nsecond line\nthird line\n');
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir });
  } catch {
    /* git is optional */
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    XDG_DATA_HOME: path.join(root, 'data'),
    XDG_CONFIG_HOME: path.join(root, 'config'),
    XDG_CACHE_HOME: path.join(root, 'cache'),
    XDG_STATE_HOME: path.join(root, 'state'),
  };
  for (const k of Object.keys(env)) if (/^(AWS_|ANTHROPIC_|OPENAI_|GITHUB_TOKEN|GH_TOKEN|COPILOT_|GOOGLE_|GEMINI_|OPENROUTER_|OPENCODE_)/.test(k)) delete env[k];
  offline(env);
  return {
    dir,
    env,
    cleanup: () => {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch {
        /* best effort: it is a temp directory */
      }
    },
  };
}

/**
 * Keeps the opencode under test off the internet: everything but this machine goes to a proxy
 * address nothing listens on, so it fails at once. The tests bring their own model server, and an
 * opencode that can reach the internet stops answering whenever one of the hosts it contacts in
 * the background is slow, which fails whatever test happens to be running.
 */
function offline(env: NodeJS.ProcessEnv): void {
  for (const k of Object.keys(env)) if (/^(https?|all|no)_proxy$/i.test(k)) delete env[k];
  env.HTTP_PROXY = env.HTTPS_PROXY = env.http_proxy = env.https_proxy = 'http://127.0.0.1:9';
  env.NO_PROXY = env.no_proxy = 'localhost,127.0.0.1,::1';
}
