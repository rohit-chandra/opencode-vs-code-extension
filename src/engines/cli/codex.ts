import { VAULT_SERVER } from '../../shared/vault';
import { ATTRIBUTION_INSTRUCTION, attributionMode } from '../../shared/gitAttribution';
import { signInVars } from '../../core/cleanEnv';
import { configVars } from '../../core/configVars';
import { codexAllSessions, codexSessions, readCodexSession } from './cliHistory';
import type { CliSession, CliTranscript } from '../../core/localEngine';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { EngineAccount, EngineContext, TitleSuggestion } from '../../core/engine';
import { EngineError } from '../../core/engine';
import { LocalEngine } from '../../core/localEngine';
import type { Turn } from '../../core/localEngine';
import { listPrice, listPriceInfo } from '../../core/listPrices';
import type { Pricing } from '../../core/listPrices';
import { estimateCost } from '../../core/usageLedger';
import { findExecutable, runCapture, terminalCommand } from '../../core/process';
import type { StoredSession } from '../../core/localSessions';
import type { AuthMode, AuthStatus, ChatMessage, EngineCapabilities, McpServerInfo, ModelInfo, ModelRef, ProviderInfo } from '../../shared/types';
import { codexEfforts, codexModels } from './modelDiscovery';
import { apiKeySecret, authMode, codexEnv, parseCodexLoginStatus, shellExe } from './auth';
import { CodexStreamTranslator } from './codexStream';
import { StateFile, imageBase64, promptForAgent, runJsonl } from './common';
import { FreshList } from './freshList';
import { codexTotals, codexTurnUsage, repairCodexUsage } from './usageRepair';
import type { CodexTotals } from './usageRepair';

interface CodexState {
  disabledMcp: string[];
}

/**
 * Codex engine: drives the user's own `codex` CLI (`codex exec --json`). By default it uses
 * the ChatGPT account (Plus / Pro / Team plan) the CLI is signed in with; an API key is used
 * only when the user picks API-key mode.
 */
export class CodexEngine extends LocalEngine {
  readonly id = 'codex' as const;
  /** Codex keeps every conversation under `~/.codex/sessions`; the history here and `codex resume` are one. */
  protected override readonly cliRefKey = 'codexThreadId';

  protected override cliSessions(): Promise<CliSession[]> {
    return codexSessions(this.ctx.env ?? process.env, this.ctx.cwd());
  }

  protected override cliAllSessions(): Promise<CliSession[]> {
    return codexAllSessions(this.ctx.env ?? process.env);
  }

  protected override readCliSession(session: CliSession, sessionId: string, from: number): Promise<CliTranscript> {
    return readCodexSession(session.file, sessionId, from);
  }

  readonly capabilities: EngineCapabilities = {
    agents: false,
    fork: false,
    forkAt: false,
    rewind: false,
    checkpointed: false,
    share: false,
    undo: false,
    compact: false,
    images: true,
    mcpToggle: true,
    permissions: false,
    providerAuth: false,
    remoteSessions: false,
    steer: false,
  };

  private exe: string | undefined;
  private version = '0';
  /** The account's models as the CLI reports them; kept fresh in the background (see FreshList). */
  private modelList = new FreshList<{ models: ModelInfo[]; defaultName?: string }>(() => this.fetchAccountModels(), { isEmpty: (v) => v.models.length === 0, onChange: () => this.emit({ type: 'catalog.changed' }) });
  private stateFile: StateFile<CodexState>;

  constructor(ctx: EngineContext) {
    super(ctx, 'codex');
    this.stateFile = new StateFile<CodexState>(path.join(ctx.storageDir, 'codex.json'), { disabledMcp: [] });
  }

  private env(): NodeJS.ProcessEnv {
    return this.ctx.env ?? process.env;
  }

  /** Environment for the CLI: without CODEX_API_KEY in subscription mode, with the stored key in API-key mode. */
  private async runEnv(): Promise<NodeJS.ProcessEnv> {
    const mode = this.account.mode();
    const env = codexEnv(this.env(), mode, mode === 'apiKey' ? await this.ctx.secrets.get(this.account.secretKey) : undefined);
    // Without secrets Codex does not sign in with (see `src/core/cleanEnv.ts`).
    return this.ctx.safety ? this.ctx.safety.env('codex', env, { signIn: { ...(await configVars('codex', env, this.ctx.cwd())), ...signInVars('codex', env, mode) } }) : env;
  }

  readonly account: EngineAccount = {
    accountName: 'ChatGPT',
    modeSetting: 'codex.auth',
    secretKey: apiKeySecret('codex'),
    mode: (): AuthMode => authMode(this.ctx.config<string>('codex.auth', 'subscription')),
    status: async (): Promise<AuthStatus> => {
      const mode = this.account.mode();
      if (mode === 'apiKey') {
        const stored = await this.ctx.secrets.get(this.account.secretKey);
        const env = this.env();
        const key = stored || env.CODEX_API_KEY || env.OPENAI_API_KEY;
        return { engine: 'codex', mode, signedIn: !!key, billing: 'apiKey', label: key ? `API key${stored ? '' : ' (from the environment)'}` : undefined };
      }
      if (!this.exe) return { engine: 'codex', mode, signedIn: undefined };
      const res = await runCapture(this.exe, ['login', 'status'], { env: await this.runEnv(), timeoutMs: 20_000 }).catch(() => undefined);
      return { engine: 'codex', mode, ...(res ? parseCodexLoginStatus(`${res.stdout}\n${res.stderr}`, res.code) : { signedIn: undefined }) };
    },
    loginCommand: (options) => `${shellExe(this.ctx.config<string>('codex.path', ''), terminalCommand('codex', this.exe, this.env()))} login${options?.deviceCode ? ' --device-auth' : ''}`,
    logoutCommand: () => `${shellExe(this.ctx.config<string>('codex.path', ''), terminalCommand('codex', this.exe, this.env()))} logout`,
  };

  protected async checkAvailability(): Promise<{ ok: boolean; detail?: string; version?: string }> {
    this.modelList.invalidate();
    this.exe = await findExecutable('codex', this.ctx.config<string>('codex.path', ''), this.env());
    if (!this.exe) {
      return { ok: false, detail: 'Codex CLI not found. Install it (npm i -g @openai/codex) or set "opencodeHub.codex.path", then sign in with your ChatGPT account.' };
    }
    const v = await runCapture(this.exe, ['--version'], { env: this.env(), timeoutMs: 15_000 });
    const version = v.stdout.trim().split(/\s+/).pop() || undefined;
    this.version = version ?? '0';
    return { ok: true, version };
  }

  /** Forget the cached model list (after signing in, or switching between account and API key). */
  invalidateModels(): void {
    this.modelList.invalidate();
  }

  /** Minimum age of the list before `refreshModels` asks the CLI again. */
  modelRecheckMs = 10_000;

  /** Ask the CLI for the account's models again, in the background (see `Engine.refreshModels`). */
  refreshModels(): void {
    this.modelList.refresh(this.account.mode(), this.modelRecheckMs);
  }

  /** The models the signed-in account (ChatGPT plan or API key) can use, from `codex app-server`. */
  private accountModels(): Promise<{ models: ModelInfo[]; defaultName?: string }> {
    return this.modelList.get(this.account.mode());
  }

  private async fetchAccountModels(): Promise<{ models: ModelInfo[]; defaultName?: string }> {
    const models: ModelInfo[] = [];
    let defaultName: string | undefined;
    if (this.exe) {
      const env = await this.runEnv().catch(() => undefined);
      const list = env ? await codexModels(this.exe, env, this.ctx.cwd(), this.version) : undefined;
      for (const m of list ?? []) {
        const id = m.model ?? m.id;
        if (!id || m.hidden || models.some((x) => x.modelId === id)) continue;
        models.push({ providerId: 'codex', modelId: id, name: m.displayName ?? id, description: m.description, supportsImages: !m.inputModalities || m.inputModalities.includes('image'), supportsTools: true, ...codexEfforts(m), ...priced(listPriceInfo('openai', id)) });
        if (m.isDefault) {
          defaultName = m.displayName ?? id;
          this.defaultModelId = id;
        }
      }
      if (!list) this.ctx.log.warn('Codex did not report its models; set extra ones under "opencodeHub.codex.models".');
    }
    return { models, defaultName };
  }

  /** Model id Codex picks for the plan when none is configured, once it has told us. */
  private defaultModelId: string | undefined;

  /** Codex reports tokens but no cost: estimate it from OpenAI's list price for the model that ran. */
  protected override async listPricing(model: ModelRef): Promise<Pricing | undefined> {
    const id = model.modelId !== 'default' ? model.modelId : ((await this.configuredModel()) ?? this.defaultModelId);
    return id ? listPrice('openai', id) : undefined;
  }

  /** `model = "…"` from config.toml, which Codex uses when no model is given. */
  private async configuredModel(): Promise<string | undefined> {
    const env = this.env();
    const home = env.CODEX_HOME || path.join(env.HOME ?? env.USERPROFILE ?? '', '.codex');
    const toml = await fs.readFile(path.join(home, 'config.toml'), 'utf8').catch(() => '');
    // Only the top-level key: stop at the first [table].
    const top = toml.split(/^\s*\[/m)[0];
    return /^\s*model\s*=\s*["']([^"']+)["']/m.exec(top)?.[1];
  }

  /** Whether config.toml sets `developer_instructions` itself (at the top level). */
  private async ownDeveloperInstructions(): Promise<boolean> {
    const env = this.env();
    const home = env.CODEX_HOME || path.join(env.HOME ?? env.USERPROFILE ?? '', '.codex');
    const toml = await fs.readFile(path.join(home, 'config.toml'), 'utf8').catch(() => '');
    return /^\s*developer_instructions\s*=/m.test(toml.split(/^\s*\[/m)[0]);
  }

  async listProviders(): Promise<ProviderInfo[]> {
    const extra = this.ctx.config<string[]>('codex.models', []);
    const [{ models: found, defaultName }, configured] = await Promise.all([this.accountModels(), this.configuredModel()]);
    const configuredName = configured ? found.find((m) => m.modelId === configured)?.name ?? configured : undefined;
    const current = configuredName ?? defaultName;
    // "Default" runs the configured (or the plan's) model, so it has that model's effort levels.
    const behindDefault = found.find((m) => m.modelId === (configured ?? this.defaultModelId));
    const models: ModelInfo[] = [{ providerId: 'codex', modelId: 'default', name: current ? `Default (${current})` : 'Default (from ~/.codex/config.toml)', description: configured ? 'The model set in ~/.codex/config.toml' : 'The recommended model for your plan', supportsImages: true, supportsTools: true, efforts: behindDefault?.efforts, defaultEffort: behindDefault?.defaultEffort }, ...found];
    for (const id of Array.isArray(extra) ? extra : []) {
      if (typeof id === 'string' && !models.some((m) => m.modelId === id)) models.push({ providerId: 'codex', modelId: id, name: id, supportsImages: true, supportsTools: true });
    }
    return [{ id: 'codex', name: 'Codex', connected: true, models }];
  }

  override async defaultModel(): Promise<ModelRef | undefined> {
    return { providerId: 'codex', modelId: 'default' };
  }

  override async listMcp(): Promise<McpServerInfo[]> {
    if (!this.exe) return [];
    const [res, state] = await Promise.all([runCapture(this.exe, ['mcp', 'list', '--json'], { env: this.env(), cwd: this.ctx.cwd(), timeoutMs: 15_000 }), this.stateFile.read()]);
    let servers: { name: string; enabled?: boolean; transport?: { type?: string }; auth_status?: string }[] = [];
    try {
      const start = res.stdout.indexOf('[');
      servers = start >= 0 ? JSON.parse(res.stdout.slice(start)) : [];
    } catch {
      this.ctx.log.warn('Could not parse `codex mcp list --json` output.');
    }
    return servers
      .map((s) => {
        const enabled = s.enabled !== false && !state.disabledMcp.includes(s.name);
        const status: McpServerInfo['status'] = !enabled ? 'disabled' : s.auth_status === 'not_logged_in' ? 'needs_auth' : 'connected';
        return { name: s.name, enabled, status, transport: s.transport?.type === 'stdio' ? ('stdio' as const) : ('http' as const), source: '~/.codex/config.toml', canToggle: true };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  override async setMcpEnabled(name: string, enabled: boolean): Promise<void> {
    const state = await this.stateFile.read();
    const disabled = new Set(state.disabledMcp);
    if (enabled) disabled.delete(name);
    else disabled.add(name);
    await this.stateFile.update({ disabledMcp: [...disabled] });
    this.emit({ type: 'mcp.changed' });
  }

  /**
   * The thread's token totals before the next turn. Sessions saved by earlier versions hold
   * the running total in every reply; those are rewritten to per-turn amounts first.
   */
  private usageSoFar(session: StoredSession): CodexTotals | undefined {
    if (!session.meta.usagePerTurn) {
      // The reply being written has no usage yet, so it is not touched.
      const reached = repairCodexUsage(session.messages);
      session.meta.usagePerTurn = true;
      if (reached && !session.meta.codexUsageTotal) session.meta.codexUsageTotal = reached;
    }
    const kept = session.meta.codexUsageTotal as CodexTotals | undefined;
    return kept && typeof kept.input === 'number' ? kept : undefined;
  }

  /** Opening a session saved by an earlier version puts its replies' usage right (see `usageRepair.ts`). */
  override async getMessages(sessionId: string): Promise<ChatMessage[]> {
    const session = await this.load(sessionId);
    if (!session) return [];
    if (!session.meta.usagePerTurn && !this.isRunning(sessionId) && session.messages.some((m) => m.usage)) {
      this.usageSoFar(session);
      await this.store.persist(sessionId).catch(() => undefined);
    }
    return session.messages;
  }

  /**
   * A name for a session: one `codex exec --ephemeral` run of its own with the session's model.
   * `--ephemeral` writes no session file, so the run is in neither this history nor Codex's own.
   * It runs outside the project (in the extension's storage folder) with a read-only sandbox and
   * every MCP server off: Codex cannot be started without its tools, so it gets nothing to use them on.
   */
  async suggestTitle(_sessionId: string, request: { model?: ModelRef; text: string }, signal?: AbortSignal): Promise<TitleSuggestion | undefined> {
    if (!this.exe) return undefined;
    const args = ['exec', '--json', '--skip-git-repo-check', '--ephemeral', '-c', 'sandbox_mode=read-only'];
    if (request.model && request.model.modelId !== 'default') args.push('-m', request.model.modelId);
    for (const s of await this.listMcp().catch(() => [])) {
      if (/^[A-Za-z0-9_-]+$/.test(s.name)) args.push('-c', `mcp_servers.${s.name}.enabled=false`);
    }
    args.push('-');
    const cwd = path.join(this.ctx.storageDir, 'tmp');
    await fs.mkdir(cwd, { recursive: true });
    let text = '';
    let failed: string | undefined;
    let usage: TitleSuggestion['usage'];
    const { code, stderr } = await runJsonl({
      file: this.exe,
      args,
      cwd,
      env: await this.runEnv(),
      stdin: request.text,
      signal: signal ?? new AbortController().signal,
      onEvent: (ev) => {
        const item = ev.item as { type?: string; text?: string } | undefined;
        if (ev.type === 'item.completed' && item?.type === 'agent_message' && typeof item.text === 'string') text = item.text;
        else if (ev.type === 'turn.completed' && ev.usage) usage = codexTurnUsage(codexTotals(ev.usage as Parameters<typeof codexTotals>[0]), undefined);
        else if (ev.type === 'turn.failed') failed = (ev.error as { message?: string } | undefined)?.message ?? 'Codex turn failed';
      },
    });
    if (signal?.aborted) return undefined;
    if (failed || (!text && code !== 0)) throw new EngineError(failed ?? `codex exited with code ${code ?? '?'}${stderr.trim() ? `: ${stderr.trim().slice(-300)}` : ''}`);
    if (usage && request.model && this.ctx.config<boolean>('usage.estimateCost', true)) {
      const cost = estimateCost(usage, await Promise.resolve(this.listPricing(request.model)).catch(() => undefined));
      if (cost > 0) usage = { ...usage, cost };
    }
    return { text, usage };
  }

  protected async runTurn(turn: Turn): Promise<void> {
    if (!this.exe) throw new EngineError('Codex CLI not found.');
    const { session, input, assistant, signal } = turn;
    const threadId = session.meta.codexThreadId as string | undefined;
    const args = threadId ? ['exec', 'resume', threadId] : ['exec'];
    args.push('--json', '--skip-git-repo-check');
    // No quotes: Codex takes a value that is not valid TOML as a literal string, and bare
    // words survive every shell (the CLI is a .cmd shim on Windows).
    const sandbox = this.ctx.config<string>('codex.sandbox', 'workspace-write');
    args.push('-c', `sandbox_mode=${['read-only', 'workspace-write', 'danger-full-access'].includes(sandbox) ? sandbox : 'workspace-write'}`);
    if (input.model && input.model.modelId !== 'default') args.push('-m', input.model.modelId);
    // A bare word, like the sandbox mode above. The levels come from Codex's own model list.
    if (input.effort && /^[A-Za-z0-9_-]+$/.test(input.effort)) args.push('-c', `model_reasoning_effort=${input.effort}`);
    const state = await this.stateFile.read();
    // Explicit overrides both ways, so a server disabled in config.toml can be switched on from the UI.
    for (const s of await this.listMcp().catch(() => [])) {
      if (/^[A-Za-z0-9_-]+$/.test(s.name)) args.push('-c', `mcp_servers.${s.name}.enabled=${!state.disabledMcp.includes(s.name) && s.enabled}`);
    }
    args.push(...vaultArgs(this.ctx.vaultServer?.('codex')));
    // No AI attribution (`opencodeHub.git.aiAttribution` off): one instruction line. Codex has no
    // setting of its own for it (0.179 refuses `commit_attribution`), and `-c developer_instructions`
    // would replace the user's own, so it is left out when config.toml sets them. No quotes, as
    // above: a value that is not TOML is taken as the literal text.
    if (attributionMode(this.ctx.config<string>('git.aiAttribution', 'off')) === 'off' && !(await this.ownDeveloperInstructions())) args.push('-c', `developer_instructions=${ATTRIBUTION_INSTRUCTION}`);

    const env = await this.runEnv();
    const { text, images } = promptForAgent(input);
    const temp: string[] = [];
    for (const a of images) {
      if (a.path) {
        args.push('-i', a.path);
        continue;
      }
      const img = await imageBase64(a);
      if (!img) continue;
      const dir = path.join(this.ctx.storageDir, 'tmp');
      await fs.mkdir(dir, { recursive: true });
      const file = path.join(dir, `${a.id}.${img.mime.split('/')[1] ?? 'png'}`);
      await fs.writeFile(file, Buffer.from(img.data, 'base64'));
      temp.push(file);
      args.push('-i', file);
    }
    args.push('-'); // prompt comes from stdin, which avoids shell quoting on every platform

    // Codex reports a resumed thread's tokens from its first turn on; what the thread had
    // reached is kept with the session, so each reply is given only its own.
    const translator = new CodexStreamTranslator(assistant, threadId ? this.usageSoFar(session) : undefined);
    try {
      const { code, stderr } = await runJsonl({
        file: this.exe,
        args,
        cwd: this.cwdOf(session) ?? this.ctx.storageDir,
        env,
        stdin: text,
        signal,
        onEvent: (ev) => {
          translator.handle(ev);
          if (translator.threadId) session.meta.codexThreadId = translator.threadId;
        },
        onText: (line) => this.ctx.log.debug(`[codex] ${line}`),
      });
      if (signal.aborted) return;
      if (translator.threadId) session.meta.codexThreadId = translator.threadId;
      if (translator.totals) {
        session.meta.codexUsageTotal = translator.totals;
        session.meta.usagePerTurn = true;
      }
      // Codex has just talked to OpenAI and knows the account's plan now: check the model list again.
      this.modelList.refresh(this.account.mode(), 20_000);
      if (translator.error) throw new Error(translator.error);
      if (!translator.finished) {
        throw new Error(`Codex exited (code ${code ?? '?'}) before finishing.${stderr.trim() ? ' ' + stderr.trim().slice(-500) : ''}${/login|auth|401/i.test(stderr) ? ' Use /login to sign in with your ChatGPT account.' : ''}`);
      }
    } finally {
      await Promise.all(temp.map((f) => fs.rm(f, { force: true }).catch(() => undefined)));
    }
  }
}

const PLAN_NOTE = 'With a ChatGPT plan Codex is not billed per token: this is what the same tokens cost through the API.';
function priced<T extends object>(info: T): T | (T & { pricingNote: string }) {
  return 'pricing' in info ? { ...info, pricingNote: PLAN_NOTE } : info;
}

/**
 * Saved secrets: OpenHub's tool server as `-c mcp_servers.openhub_vault.*` overrides, as TOML
 * values (JSON strings are valid TOML strings). Nothing when no secret is saved. Its tools are
 * pre-approved (`default_tools_approval_mode=approve`): `codex exec` cannot ask, and OpenHub asks
 * the user itself (first read of a site, every change).
 */
export function vaultArgs(vault: { command: string; args: string[]; env: Record<string, string> } | undefined): string[] {
  if (!vault) return [];
  const str = (v: string) => JSON.stringify(v);
  const env = Object.entries(vault.env)
    .map(([k, v]) => `${k}=${str(v)}`)
    .join(',');
  return ['-c', `mcp_servers.${VAULT_SERVER}.command=${str(vault.command)}`, '-c', `mcp_servers.${VAULT_SERVER}.args=[${vault.args.map(str).join(',')}]`, '-c', `mcp_servers.${VAULT_SERVER}.env={${env}}`, '-c', `mcp_servers.${VAULT_SERVER}.enabled=true`, '-c', `mcp_servers.${VAULT_SERVER}.default_tools_approval_mode=approve`];
}
