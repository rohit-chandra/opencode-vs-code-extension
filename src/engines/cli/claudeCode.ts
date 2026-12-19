import { ATTRIBUTION_INSTRUCTION, attributionMode } from '../../shared/gitAttribution';
import { VAULT_LIST_TOOL, VAULT_SERVER, VAULT_TOOL } from '../../shared/vault';
import { claudeAllSessions, claudeSessions, readClaudeSession } from './cliHistory';
import type { CliSession, CliTranscript } from '../../core/localEngine';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AsideAnswer, EngineAccount, EngineContext, TitleSuggestion } from '../../core/engine';
import { EngineError } from '../../core/engine';
import { LocalEngine } from '../../core/localEngine';
import type { ForkCut, Turn } from '../../core/localEngine';
import { listPriceInfo, listedModels } from '../../core/listPrices';
import { findExecutable, runCapture, terminalCommand } from '../../core/process';
import type { StoredSession } from '../../core/localSessions';
import type { AuthMode, AuthStatus, ChatMessage, EngineCapabilities, EngineStatus, McpServerInfo, ModelInfo, ModelRef, PermissionReply, PromptInput, ProviderInfo, RewindResult, SessionInfo, SlashCommand } from '../../shared/types';
import { FreshList } from './freshList';
import { claudeInitInfo, claudeModelInfo, claudeVersions } from './modelDiscovery';
import type { ClaudeVersion } from './modelDiscovery';
import { signInVars } from '../../core/cleanEnv';
import { configVars } from '../../core/configVars';
import { claudeDenyRules } from '../../shared/protectedFiles';
import { createHash } from 'node:crypto';
import { apiKeySecret, authMode, claudeEnv, parseClaudeAuthStatus, shellExe } from './auth';
import { APPROVER_SERVER, APPROVER_TOOL, ClaudeApprover } from './claudeApprover';
import type { ApproverHandle, TurnCallbacks } from './claudeApprover';
import { formRequest } from '../../shared/elicitation';
import { ClaudeProcessPool, launchKey, restartReason } from './claudeProcess';
import type { ClaudeProcess, LaunchSpec } from './claudeProcess';
import { ClaudeStreamTranslator } from './claudeStream';
import { ClaudeBackground } from './claudeBackground';
import type { BackgroundState } from '../../shared/turnStatus';
import { StateFile, imageBase64, promptForAgent, readJsonFile, runJsonl } from './common';
import { repairClaudeCosts } from './usageRepair';

interface ClaudeState {
  slashCommands: string[];
  disabledMcp: string[];
  mcpStatus: Record<string, string>;
}

type McpDefs = Record<string, { command?: string; args?: string[]; url?: string; type?: string; [k: string]: unknown }>;

/** The model families Claude Code always has an alias for (it resolves each to the newest version it knows). */
const FAMILY_ALIASES = ['fable', 'opus', 'sonnet', 'haiku'];

/**
 * Models Claude Code accepts with `--model` but leaves out of the list it reports for some
 * accounts. They are offered after the account's own list, so every Claude model can be
 * picked; one that the plan does not include answers with Anthropic's own message.
 *
 * Each is offered by its full id and real name ("Opus 5.5", `claude-opus-5-5`) from the
 * catalogue that ships with the extension, newest version first: the name then says which version
 * runs, and it runs that version whatever an older CLI takes a bare `opus` to mean. A family
 * the catalogue does not have yet keeps its alias.
 */
export function moreModels(listed: ModelInfo[], reported: boolean, catalogue: ClaudeVersion[] = claudeVersions(listedModels('anthropic'))): ModelInfo[] {
  const has = (id: string) => listed.some((m) => m.modelId === id || m.resolvedId === id);
  const cap = (id: string) => id.charAt(0).toUpperCase() + id.slice(1);
  const base = { providerId: 'claude-code', supportsImages: true, supportsTools: true };
  const missing = reported ? 'Not in the list Claude Code reports for your account. It may need a higher plan or usage credits' : undefined;
  const newest: ModelInfo[] = [];
  const earlier: (ModelInfo & { at: [number, number, number] })[] = [];
  const families = [...new Set([...FAMILY_ALIASES, ...catalogue.map((v) => v.family)])];
  for (const family of families) {
    const versions = catalogue.filter((v) => v.family === family);
    if (versions.length === 0) {
      // No version of this family is known here: its alias, which the CLI resolves itself.
      if (!has(family)) newest.push({ ...base, modelId: family, name: `${cap(family)} (newest your Claude Code knows)`, description: missing });
      continue;
    }
    versions.forEach((v, i) => {
      if (has(v.id)) return;
      // The account's own entry for the family (`opus`) already runs its newest version.
      if (i === 0 && listed.some((m) => m.modelId === family && !m.resolvedId)) return;
      if (i === 0) newest.push({ ...base, modelId: v.id, name: v.name, description: missing ?? `Newest ${cap(family)}` });
      else earlier.push({ ...base, modelId: v.id, name: v.name, description: `Earlier ${cap(family)} version${reported ? '. Not every plan includes it' : ''}`, at: [v.major, v.minor, families.indexOf(family)] });
    });
  }
  const plan: ModelInfo[] = has('opusplan') ? [] : [{ ...base, modelId: 'opusplan', name: 'Opus Plan Mode', description: 'Opus while planning, Sonnet for the rest' }];
  // Earlier versions: the newest of them first, whatever its family (people look for the newer model).
  earlier.sort((a, b) => b.at[0] - a.at[0] || b.at[1] - a.at[1] || a.at[2] - b.at[2]);
  return [...newest, ...plan, ...earlier.map(({ at: _at, ...m }) => m)];
}

/**
 * Claude Code engine: drives the user's own `claude` CLI in print mode with stream-json.
 * By default it uses the Claude account (Pro / Max subscription) the CLI is signed in with;
 * an API key is used only when the user picks API-key mode.
 */
/** The id a process is kept under while it waits for the first message of a conversation that does not exist yet. */
const SPARE = '(next new conversation)';

export class ClaudeCodeEngine extends LocalEngine {
  readonly id = 'claude-code' as const;
  private readonly caps: EngineCapabilities = {
    agents: false,
    fork: true,
    forkAt: true,
    rewind: true,
    checkpointed: true,
    share: false,
    undo: false,
    compact: true,
    images: true,
    mcpToggle: true,
    // Asked through the --permission-prompt-tool bridge (see claudeApprover.ts).
    permissions: true,
    providerAuth: false,
    remoteSessions: false,
    steer: false,
  };
  /**
   * With a process kept open per session (the default), a message written to it while Claude
   * works is read after the current tool call, in the same turn ("Steer now"). A process per
   * message has its stdin closed by then.
   */
  private readonly capsKept: EngineCapabilities = { ...this.caps, steer: true };
  get capabilities(): EngineCapabilities {
    return this.keepsProcess() ? this.capsKept : this.caps;
  }

  /** Claude Code keeps every conversation in `~/.claude/projects`; the history here and `claude --resume` are one. */
  protected override readonly cliRefKey = 'claudeSessionId';

  protected override cliSessions(): Promise<CliSession[]> {
    return claudeSessions(this.ctx.env ?? process.env, this.ctx.cwd());
  }

  protected override cliAllSessions(): Promise<CliSession[]> {
    return claudeAllSessions(this.ctx.env ?? process.env);
  }

  protected override readCliSession(session: CliSession, sessionId: string, from: number): Promise<CliTranscript> {
    return readClaudeSession(session.file, sessionId, from);
  }

  private exe: string | undefined;
  private stateFile: StateFile<ClaudeState>;
  private approver: ClaudeApprover;
  /** The account's models as the CLI reports them; kept fresh in the background (see FreshList). */
  private models = new FreshList<ModelInfo[]>(() => this.fetchAccountModels(), { isEmpty: (m) => m.length === 0, onChange: () => this.emit({ type: 'catalog.changed' }) });
  /** Tools the user chose "Always allow" for, per session (until VS Code restarts). */
  private alwaysAllowed = new Map<string, Set<string>>();

  constructor(ctx: EngineContext) {
    super(ctx, 'claude-code');
    this.stateFile = new StateFile<ClaudeState>(path.join(ctx.storageDir, 'claude-code.json'), { slashCommands: [], disabledMcp: [], mcpStatus: {} });
    this.approver = new ClaudeApprover(ctx.storageDir);
  }

  override async dispose(): Promise<void> {
    // Replies in flight end with their process; none is left behind.
    this.closing = true;
    await super.dispose();
    await this.procs.stopAll(true);
    this.approver.dispose();
  }

  private env(): NodeJS.ProcessEnv {
    return this.ctx.env ?? process.env;
  }

  /** Environment for the CLI: without API-key variables in subscription mode, with the stored key in API-key mode. */
  private async runEnv(): Promise<NodeJS.ProcessEnv> {
    const mode = this.account.mode();
    const env = claudeEnv(this.env(), mode, mode === 'apiKey' ? await this.ctx.secrets.get(this.account.secretKey) : undefined);
    // Without secrets Claude Code does not sign in with (see `src/core/cleanEnv.ts`).
    return this.ctx.safety ? this.ctx.safety.env('claude-code', env, { signIn: { ...(await configVars('claude-code', env, this.ctx.cwd())), ...signInVars('claude-code', env, mode) } }) : env;
  }

  /**
   * Settings OpenHub adds to the user's own with `--settings` (a file in OpenHub's storage; the
   * user's settings files are never written): the deny rules for protected files, so its Read,
   * Grep, Glob and editing tools refuse them, and, with `opencodeHub.git.aiAttribution` off, no
   * attribution on commits and pull requests (`attribution`, and `includeCoAuthoredBy` for older
   * CLIs), plus the instruction line that says so.
   */
  private async settingsArgs(): Promise<string[]> {
    const patterns = this.ctx.safety?.activePatterns() ?? [];
    const noAttribution = attributionMode(this.ctx.config<string>('git.aiAttribution', 'off')) === 'off';
    const settings: Record<string, unknown> = {};
    if (patterns.length) settings.permissions = { deny: claudeDenyRules(patterns) };
    if (noAttribution) Object.assign(settings, { attribution: { commit: '', pr: '' }, includeCoAuthoredBy: false });
    const args: string[] = [];
    if (Object.keys(settings).length) {
      const body = JSON.stringify(settings);
      const file = path.join(this.ctx.storageDir, `claude-settings-${createHash('sha256').update(body).digest('hex').slice(0, 12)}.json`);
      await fs.mkdir(this.ctx.storageDir, { recursive: true });
      if ((await fs.readFile(file, 'utf8').catch(() => '')) !== body) await fs.writeFile(file, body, 'utf8');
      args.push('--settings', file);
    }
    if (noAttribution) args.push('--append-system-prompt', ATTRIBUTION_INSTRUCTION);
    return args;
  }

  readonly account: EngineAccount = {
    accountName: 'Claude',
    modeSetting: 'claudeCode.auth',
    secretKey: apiKeySecret('claude-code'),
    mode: (): AuthMode => authMode(this.ctx.config<string>('claudeCode.auth', 'subscription')),
    status: async (): Promise<AuthStatus> => {
      const mode = this.account.mode();
      if (mode === 'apiKey') {
        const stored = await this.ctx.secrets.get(this.account.secretKey);
        const key = stored || this.env().ANTHROPIC_API_KEY;
        return { engine: 'claude-code', mode, signedIn: !!key, billing: 'apiKey', label: key ? `API key${stored ? '' : ' (ANTHROPIC_API_KEY)'}` : undefined };
      }
      if (!this.exe) return { engine: 'claude-code', mode, signedIn: undefined };
      const res = await runCapture(this.exe, ['auth', 'status', '--json'], { env: await this.runEnv(), timeoutMs: 20_000 }).catch(() => undefined);
      return { engine: 'claude-code', mode, ...(res ? parseClaudeAuthStatus(res.stdout) : { signedIn: undefined }) };
    },
    loginCommand: () => `${shellExe(this.ctx.config<string>('claudeCode.path', ''), terminalCommand('claude', this.exe, this.env()))} auth login --claudeai`,
    logoutCommand: () => `${shellExe(this.ctx.config<string>('claudeCode.path', ''), terminalCommand('claude', this.exe, this.env()))} auth logout`,
  };

  protected async checkAvailability(): Promise<{ ok: boolean; detail?: string; version?: string }> {
    this.models.invalidate();
    this.exe = await findExecutable('claude', this.ctx.config<string>('claudeCode.path', ''), this.env());
    if (!this.exe) {
      return { ok: false, detail: 'Claude Code CLI not found. Install it (npm i -g @anthropic-ai/claude-code) or set "opencodeHub.claudeCode.path", then sign in with your Claude account.' };
    }
    const v = await runCapture(this.exe, ['--version'], { env: this.env(), timeoutMs: 15_000 });
    return { ok: true, version: v.stdout.trim().split(/\s+/)[0] || undefined };
  }

  /** Forget the cached model list (after signing in, or switching between account and API key). */
  invalidateModels(): void {
    this.models.invalidate();
  }

  /** Minimum age of the list before `refreshModels` asks the CLI again. */
  modelRecheckMs = 10_000;

  /** Ask the CLI for the account's models again, in the background (see `Engine.refreshModels`). */
  refreshModels(): void {
    this.models.refresh(this.account.mode(), this.modelRecheckMs);
  }

  /** The models the signed-in account can use, with their real names (e.g. "Opus 5.5"), as the CLI reports them. */
  private accountModels(): Promise<ModelInfo[]> {
    return this.models.get(this.account.mode());
  }

  private async fetchAccountModels(): Promise<ModelInfo[]> {
    if (!this.exe) return [];
    const env = await this.runEnv().catch(() => undefined);
    const info = env ? await claudeInitInfo(this.exe, env, this.ctx.cwd()) : undefined;
    const models: ModelInfo[] = [];
    for (const m of (info?.models ?? []).map(claudeModelInfo)) if (!models.some((x) => x.modelId === m.modelId)) models.push(m);
    if (info?.commands.length) {
      const state = await this.stateFile.read();
      if (state.slashCommands.length === 0) {
        await this.stateFile.update({ slashCommands: info.commands });
        this.emit({ type: 'catalog.changed' });
      }
    }
    if (models.length) this.ctx.log.info(`Claude Code reports ${models.length} models for this account: ${models.map((m) => m.modelId).join(', ')}`);
    else this.ctx.log.warn('Claude Code did not report its models; showing the standard aliases.');
    return models;
  }

  async listProviders(): Promise<ProviderInfo[]> {
    const extra = this.ctx.config<string[]>('claudeCode.models', []);
    let models = [...(await this.accountModels())];
    const reported = models.length > 0;
    if (!reported) models = [{ providerId: 'claude-code', modelId: 'default', name: 'Default (from Claude Code settings)', supportsImages: true, supportsTools: true }];
    // Models the CLI did not list run through the same CLI, so they take the same effort levels.
    const efforts = models.find((m) => m.modelId === 'default')?.efforts ?? models.find((m) => m.efforts)?.efforts;
    const listed = models.length;
    // Models the user added by name come right after the account's own, ahead of the catalogue's.
    for (const id of Array.isArray(extra) ? extra : []) {
      if (typeof id === 'string' && id.trim() && !models.some((m) => m.modelId === id.trim() || m.resolvedId === id.trim())) models.push({ providerId: 'claude-code', modelId: id.trim(), name: claudeVersions([id.trim()])[0]?.name ?? id.trim(), description: 'Added by you', supportsImages: true, supportsTools: true });
    }
    models.push(...moreModels(models, reported));
    if (efforts) for (const m of models.slice(listed)) m.efforts = efforts;
    // API list prices, for reference: Claude Code reports each reply's cost itself.
    for (const m of models) {
      const info = listPriceInfo('anthropic', m.resolvedId ?? m.modelId);
      if ('pricing' in info) Object.assign(m, info, { pricingNote: 'With a Claude plan you are not billed per token: this is what the same tokens cost through the API.' });
    }
    return [{ id: 'claude-code', name: 'Claude Code', connected: true, models }];
  }


  override async defaultModel(): Promise<ModelRef | undefined> {
    return { providerId: 'claude-code', modelId: 'default' };
  }

  override async listCommands(): Promise<SlashCommand[]> {
    const { slashCommands } = await this.stateFile.read();
    return slashCommands.map((name) => ({ name, description: 'Claude Code command', source: 'engine' as const }));
  }

  async compactSession(sessionId: string, model?: ModelRef): Promise<void> {
    await this.sendPrompt(sessionId, { text: '/compact', attachments: [], model });
  }

  protected override forkMeta(meta: Record<string, unknown>, fork: ForkCut): Record<string, unknown> {
    const old = checkpointsOf(meta);
    const checkpoints: Record<string, Checkpoint> = {};
    for (const [from, to] of fork.ids) if (old[from]) checkpoints[to] = old[from];
    meta = { ...meta, checkpoints };
    if (fork.before) {
      const at = old[fork.before];
      if (!at) throw new EngineError('Claude Code has no restore point for that message, so the session cannot be forked from it. Messages sent before this version of the extension have none.');
      // Nothing came before the first message: the fork is a new conversation.
      if (!at.resumeAt) return { ...meta, claudeSessionId: undefined, forkPending: undefined, resumeAt: undefined, lastAssistantUuid: undefined, claudeCostTotal: 0 };
      return { ...meta, forkPending: true, resumeAt: at.resumeAt, lastAssistantUuid: at.resumeAt };
    }
    // Continue from the same Claude Code conversation, but under a new session id.
    return { ...meta, forkPending: true };
  }

  /* ------------------------------------------------------------------- mcp */

  private async mcpDefinitions(): Promise<{ defs: McpDefs; sources: Record<string, string> }> {
    const env = this.env();
    const home = env.HOME ?? env.USERPROFILE ?? os.homedir();
    const userFile = env.CLAUDE_CONFIG_DIR ? path.join(env.CLAUDE_CONFIG_DIR, '.claude.json') : path.join(home, '.claude.json');
    const cwd = this.ctx.cwd();
    const user = await readJsonFile<{ mcpServers?: McpDefs; projects?: Record<string, { mcpServers?: McpDefs }> }>(userFile);
    const project = cwd ? await readJsonFile<{ mcpServers?: McpDefs }>(path.join(cwd, '.mcp.json')) : undefined;
    const defs: McpDefs = {};
    const sources: Record<string, string> = {};
    const add = (m: McpDefs | undefined, source: string) => {
      for (const [name, def] of Object.entries(m ?? {})) {
        defs[name] = def;
        sources[name] = source;
      }
    };
    add(user?.mcpServers, '~/.claude.json');
    // Claude Code stores project keys with forward slashes on every platform.
    if (cwd) add((user?.projects?.[cwd] ?? user?.projects?.[cwd.replace(/\\/g, '/')])?.mcpServers, '~/.claude.json (project)');
    add(project?.mcpServers, '.mcp.json');
    return { defs, sources };
  }

  override async listMcp(): Promise<McpServerInfo[]> {
    const [{ defs, sources }, state] = await Promise.all([this.mcpDefinitions(), this.stateFile.read()]);
    return Object.entries(defs)
      .map(([name, def]) => {
        const enabled = !state.disabledMcp.includes(name);
        const last = state.mcpStatus[name];
        const status: McpServerInfo['status'] = !enabled ? 'disabled' : last === 'failed' ? 'failed' : last === 'needs-auth' ? 'needs_auth' : 'connected';
        return { name, enabled, status, transport: def.url ? ('http' as const) : ('stdio' as const), source: sources[name], canToggle: true, error: last === 'failed' ? 'Failed to connect in the last run' : undefined };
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

  /** Opening a session saved by an earlier version puts its replies' cost right (see `usageRepair.ts`). */
  override async getMessages(sessionId: string): Promise<ChatMessage[]> {
    const session = await this.load(sessionId);
    if (!session) return [];
    if (!session.meta.costPerTurn && !this.isRunning(sessionId) && session.messages.some((m) => m.usage)) {
      costSoFar(session);
      await this.store.persist(sessionId).catch(() => undefined);
    }
    return session.messages;
  }

  /* ----------------------------------------------------------- checkpoints */

  /**
   * Claude Code keeps a restore point per prompt, named by the id it gives the prompt. That id
   * is kept with the session, next to the id of the reply before it (where a fork from this
   * message has to end).
   */
  private noteCheckpoint(turn: Turn, ev: Record<string, unknown>, resumeAt: string | undefined): void {
    if (ev.parent_tool_use_id || typeof ev.uuid !== 'string') return;
    const { session, user } = turn;
    if (ev.type === 'assistant') {
      session.meta.lastAssistantUuid = ev.uuid;
    } else if (ev.type === 'user' && ev.isReplay === true && !user.checkpoint) {
      session.meta.checkpoints = { ...checkpointsOf(session.meta), [user.id]: { uuid: ev.uuid, ...(resumeAt ? { resumeAt } : {}) } };
      user.checkpoint = true;
      this.emit({ type: 'message.updated', message: structuredClone(user) });
    }
  }

  async rewindFiles(sessionId: string, messageId: string): Promise<RewindResult> {
    if (!this.exe) throw new EngineError('Claude Code CLI not found.');
    const session = await this.store.get(sessionId);
    if (!session) throw new EngineError('Session not found');
    if (this.isRunning(sessionId)) throw new EngineError('Claude is still working in this session. Stop it, or wait for the reply, before rewinding.');
    const at = checkpointsOf(session.meta)[messageId];
    const claudeSession = session.meta.claudeSessionId;
    if (!at || typeof claudeSession !== 'string') throw new EngineError('Claude Code has no restore point for that message.');
    // The rewind runs in a process of its own: the one kept for this session leaves first, so two never write one conversation.
    await this.procs.stop(sessionId);
    const res = await runCapture(this.exe, ['-p', '--resume', claudeSession, '--rewind-files', at.uuid], {
      env: checkpointEnv(await this.runEnv()),
      cwd: this.cwdOf(session) ?? this.ctx.storageDir,
      timeoutMs: 120_000,
    });
    const said = `${res.stdout}\n${res.stderr}`.trim();
    if (res.code !== 0 || !/Files rewound/i.test(said)) {
      if (/No file checkpoint found/i.test(said)) throw new EngineError('Claude Code has no restore point for that message. It keeps them for about 30 days, and only for files it changed with its own editing tools.');
      throw new EngineError(`Claude Code could not rewind the files.${said ? ' ' + said.slice(-400) : ''}`);
    }
    const skipped = /skipped \d+ files?/i.exec(said)?.[0];
    return skipped ? { note: `Claude Code ${skipped} (links are left alone).` } : {};
  }

  /* ----------------------------------------------------------------- title */

  /**
   * A name for a session: one `claude -p` run of its own with the session's model, apart from the
   * conversation and its process. `--no-session-persistence` keeps it out of `~/.claude/projects`
   * (so out of this history and the terminal's), and `--safe-mode` with no tools, no MCP servers
   * and no commands makes it start at once and run none of the user's hooks. A CLI too old to
   * know these flags fails the run, and the session is named after the user's own words.
   */
  async suggestTitle(_sessionId: string, request: { model?: ModelRef; text: string; system?: string }, signal?: AbortSignal): Promise<TitleSuggestion | undefined> {
    if (!this.exe) return undefined;
    // Plain words only: the CLI is a .cmd shim on some Windows installs, where arguments pass through cmd.exe.
    const args = ['-p', '--output-format', 'json', '--no-session-persistence', '--safe-mode', '--strict-mcp-config', '--disable-slash-commands', '--tools', '', '--system-prompt', request.system ?? TITLE_SYSTEM_PROMPT];
    if (request.model && request.model.modelId !== 'default') args.push('--model', request.model.modelId);
    const res = await runCapture(this.exe, args, { env: await this.runEnv(), cwd: this.ctx.cwd() ?? this.ctx.storageDir, input: request.text, timeoutMs: 60_000, stop: signal });
    if (signal?.aborted) return undefined;
    const start = res.stdout.indexOf('{');
    let out: ClaudeResult | undefined;
    try {
      out = start >= 0 ? (JSON.parse(res.stdout.slice(start)) as ClaudeResult) : undefined;
    } catch {
      out = undefined;
    }
    if (res.code !== 0 || !out || out.is_error || typeof out.result !== 'string') {
      const said = (typeof out?.result === 'string' && out.result) || res.stderr.trim() || res.stdout.trim();
      throw new EngineError(`claude exited with code ${res.code ?? '?'}${said ? `: ${said.slice(-300)}` : ''}`);
    }
    const u = out.usage;
    const usage = u ? { input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, reasoning: 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0, cost: typeof out.total_cost_usd === 'number' && out.total_cost_usd > 0 ? out.total_cost_usd : 0 } : undefined;
    const ran = out.modelUsage && typeof out.modelUsage === 'object' ? Object.keys(out.modelUsage)[0] : undefined;
    return { text: out.result, usage: usage && usage.input + usage.output + usage.cacheRead + usage.cacheWrite > 0 ? usage : undefined, model: ran ? { providerId: 'claude-code', modelId: ran } : undefined };
  }

  /**
   * A side question, answered from the conversation as it stands: a `claude -p` run of its own
   * that resumes the session as a fork (`--fork-session`) and saves nothing
   * (`--no-session-persistence`), so the conversation and `~/.claude/projects` are left as they
   * are. Plan mode keeps it from changing anything; the earlier messages are read from the
   * CLI's prompt cache where it still holds them. Undefined when the session has no Claude
   * conversation yet: the chat then sends a copy of the messages instead.
   */
  async askAside(sessionId: string, request: { model?: ModelRef; text: string }, signal?: AbortSignal): Promise<AsideAnswer | undefined> {
    if (!this.exe) return undefined;
    const session = await this.store.get(sessionId);
    const resume = session?.meta.claudeSessionId;
    if (typeof resume !== 'string' || !resume) return undefined;
    const args = ['-p', '--output-format', 'json', '--resume', resume, '--fork-session', '--no-session-persistence', '--permission-mode', 'plan', '--disable-slash-commands'];
    if (request.model && request.model.modelId !== 'default') args.push('--model', request.model.modelId);
    const res = await runCapture(this.exe, args, { env: await this.runEnv(), cwd: this.cwdOf(session) ?? this.ctx.storageDir, input: request.text, timeoutMs: 5 * 60_000, stop: signal });
    if (signal?.aborted) return undefined;
    const start = res.stdout.indexOf('{');
    let out: ClaudeResult | undefined;
    try {
      out = start >= 0 ? (JSON.parse(res.stdout.slice(start)) as ClaudeResult) : undefined;
    } catch {
      out = undefined;
    }
    if (res.code !== 0 || !out || out.is_error || typeof out.result !== 'string') {
      const said = (typeof out?.result === 'string' && out.result) || res.stderr.trim() || res.stdout.trim();
      throw new EngineError(`claude exited with code ${res.code ?? '?'}${said ? `: ${said.slice(-300)}` : ''}`);
    }
    const u = out.usage;
    const usage = u ? { input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, reasoning: 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0, cost: typeof out.total_cost_usd === 'number' && out.total_cost_usd > 0 ? out.total_cost_usd : 0 } : undefined;
    const ran = out.modelUsage && typeof out.modelUsage === 'object' ? Object.keys(out.modelUsage)[0] : undefined;
    return { text: out.result, branched: true, usage: usage && usage.input + usage.output + usage.cacheRead + usage.cacheWrite > 0 ? usage : undefined, model: ran ? { providerId: 'claude-code', modelId: ran } : undefined };
  }

  /* ------------------------------------------------------------------ turn */

  /** What a `claude` process for this message is started with, apart from which conversation it continues. */
  private async launchSpec(input: Pick<PromptInput, 'model' | 'effort'>, cwd: string | undefined = this.ctx.cwd()): Promise<{ spec: LaunchSpec; servers: McpDefs; strict: boolean; mode: string }> {
    // `--replay-user-messages` makes the CLI report the id it gave the prompt, which is the
    // restore point for "Rewind code to here".
    const args = ['-p', '--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose', '--include-partial-messages', '--replay-user-messages'];
    const mode = this.ctx.config<string>('claudeCode.permissionMode', 'acceptEdits');
    if (mode && mode !== 'default') args.push('--permission-mode', mode);
    if (input.model && input.model.modelId !== 'default') args.push('--model', input.model.modelId);
    if (input.effort && /^[A-Za-z0-9_-]+$/.test(input.effort)) args.push('--effort', input.effort);
    const env = checkpointEnv(await this.runEnv());
    // A prompt waits for the user; don't let Claude Code time it out.
    env.MCP_TOOL_TIMEOUT ??= String(24 * 3600_000);
    const state = await this.stateFile.read();
    const servers: McpDefs = {};
    const strict = state.disabledMcp.length > 0;
    const { defs } = await this.mcpDefinitions();
    if (strict) Object.assign(servers, Object.fromEntries(Object.entries(defs).filter(([name]) => !state.disabledMcp.includes(name))));
    if (strict) args.push('--strict-mcp-config');
    args.push(...(await this.settingsArgs()));
    args.push('--permission-prompt-tool', APPROVER_TOOL);
    // Saved secrets: OpenHub's own tool server, added only while a secret is saved. OpenHub asks
    // the user itself (first read, every change), so Claude Code does not ask a second time.
    const vault = this.ctx.vaultServer?.('claude-code');
    if (vault) {
      servers[VAULT_SERVER] = { type: 'stdio', command: vault.command, args: vault.args, env: vault.env };
      args.push('--allowedTools', `mcp__${VAULT_SERVER}__${VAULT_TOOL}`, `mcp__${VAULT_SERVER}__${VAULT_LIST_TOOL}`);
    }
    // `defs` is what the CLI reads itself when nothing is switched off: a server added or changed there counts too.
    return { spec: { exe: this.exe!, args, cwd: cwd ?? this.ctx.storageDir, env, mcp: { strict, servers: strict ? servers : { ...defs, ...(vault ? { [VAULT_SERVER]: servers[VAULT_SERVER] } : {}) } } }, servers, strict, mode };
  }

  /** The arguments that pick the conversation: none for a new one, `--resume` (and the fork's) otherwise. */
  private resumeArgs(session: StoredSession): string[] {
    const resume = session.meta.claudeSessionId as string | undefined;
    if (!resume) return [];
    const args = ['--resume', resume];
    if (session.meta.forkPending) {
      args.push('--fork-session');
      // A fork from a message: the new conversation ends at the reply before that message.
      if (typeof session.meta.resumeAt === 'string') args.push('--resume-session-at', session.meta.resumeAt);
    }
    return args;
  }

  /** "Steer now": the message goes straight to the process that is answering; it is placed when the CLI repeats it. */
  protected override async onSteer(sessionId: string, input: PromptInput & { id: string }): Promise<boolean> {
    const proc = this.procs.get(sessionId);
    if (!proc) return false;
    return proc.inject(await userLine(input));
  }

  /** Whether one `claude` process is kept open per session (the setting; on unless switched off). */
  private keepsProcess(): boolean {
    return this.ctx.config<boolean>('claudeCode.keepProcess', true) !== false;
  }

  protected async runTurn(turn: Turn): Promise<void> {
    if (!this.exe) throw new EngineError('Claude Code CLI not found.');
    if (this.keepsProcess() && !this.closing) return this.runTurnKept(turn);
    // Switched off while a process was kept for this session: two must never write one conversation.
    await this.procs.stop(turn.session.info.id);
    return this.runTurnOnce(turn);
  }

  /** One process for this message: started, given the message, and gone when the reply is over. */
  private async runTurnOnce(turn: Turn): Promise<void> {
    const { session, input, assistant, signal } = turn;
    const { spec, servers, mode } = await this.launchSpec(turn.input, this.cwdOf(turn.session));
    const args = [...spec.args, ...this.resumeArgs(session)];
    const resume = session.meta.claudeSessionId as string | undefined;
    const resumeAt = typeof session.meta.lastAssistantUuid === 'string' ? session.meta.lastAssistantUuid : undefined;
    // Tool approvals and questions: Claude Code asks our bridge, which shows the request in the chat
    // (or approves it straight away in Auto mode). With permissions bypassed nothing needs approval,
    // but Claude's questions still come through the bridge, so it is opened either way.
    const sid = session.info.id;
    const approver = await this.approver.open(this.alwaysFor(sid), this.asking(sid, mode, signal, this.cwdOf(session)));
    servers[APPROVER_SERVER] = approver.server as McpDefs[string];
    const mcpFile = path.join(this.ctx.storageDir, `claude-mcp-${session.info.id}.json`);
    await fs.mkdir(this.ctx.storageDir, { recursive: true });
    await fs.writeFile(mcpFile, JSON.stringify({ mcpServers: servers }), 'utf8');
    args.push('--mcp-config', mcpFile);

    // Claude Code reports a resumed conversation's cost from its first turn on; what it had
    // reached is kept with the session, so each reply is charged only its own part.
    const translator = new ClaudeStreamTranslator(assistant, resume ? costSoFar(session) : 0);
    const started = Date.now();
    let readyMs: number | undefined;
    // This process takes no requests once its message is written, so its tasks are listed but cannot be stopped one by one or asked for output.
    this.backgrounds.set(sid, { tracker: new ClaudeBackground() });
    try {
      const { code, stderr } = await runJsonl({
        file: spec.exe,
        args,
        cwd: spec.cwd,
        env: spec.env,
        stdin: (await userLine(input)) + '\n',
        signal,
        onEvent: (ev) => {
          if (readyMs === undefined && isReady(ev)) this.starts.set(sid, { fresh: true, readyMs: (readyMs = Date.now() - started) });
          this.onTurnEvent(turn, translator, ev, resumeAt);
        },
        onText: (line) => this.ctx.log.debug(`[claude] ${line}`),
      });
      if (signal.aborted) return;
      await this.afterTurn(turn, translator, `Claude Code exited (code ${code ?? '?'}) before finishing.`, stderr);
    } finally {
      this.endBackground(sid);
      approver.close();
      await fs.rm(mcpFile, { force: true }).catch(() => undefined);
    }
  }

  /**
   * The same reply in a process that stays open for the session (see `claudeProcess.ts`): the
   * first message starts it, later ones are written to it, and it is started again (resuming
   * the conversation) only when something it was started with has changed.
   */
  private async runTurnKept(turn: Turn): Promise<void> {
    const { session, input, assistant, signal } = turn;
    const sid = session.info.id;
    const { spec, servers, mode } = await this.launchSpec(turn.input, this.cwdOf(turn.session));
    const line = await userLine(input);
    // A process that is being started ahead for this message: wait for it instead of starting a second.
    await this.preparing.get(sid);
    await this.preparing.get(SPARE);
    let proc = this.procs.get(sid);
    // A new conversation takes the process that was started while its first message was written.
    let ahead = !!proc && proc.turns === 0;
    if (!proc && !session.meta.claudeSessionId && this.procs.get(SPARE)?.key === launchKey(spec) && this.procs.adopt(SPARE, sid)) {
      proc = this.procs.get(sid)!;
      const bridge = this.bridges.get(SPARE)!;
      this.bridges.delete(SPARE);
      this.bridges.set(sid, bridge);
      // What the user always allows in this conversation is collected in the set the process already has.
      this.alwaysAllowed.set(sid, this.alwaysAllowed.get(SPARE) ?? new Set());
      this.alwaysAllowed.delete(SPARE);
      ahead = true;
    }
    // A spare that was started for other settings (the model was changed since) is of no use to anyone.
    else if (!proc && !session.meta.claudeSessionId && this.procs.get(SPARE)) await this.procs.stop(SPARE);
    // A reply that was stopped a moment ago may still be winding down in it.
    await proc?.settled();
    const why = proc ? restartReason({ key: proc.key, alive: proc.alive, cliSessionId: proc.cliSessionId }, { key: launchKey(spec), cliSessionId: session.meta.claudeSessionId as string | undefined, forkPending: !!session.meta.forkPending }) : undefined;
    if (proc && why) {
      this.ctx.log.info(`Claude Code: starting a new process for this session because ${why}.`);
      await this.procs.stop(sid);
      proc = undefined;
    }
    if (signal.aborted) return;
    const resume = session.meta.claudeSessionId as string | undefined;
    const fresh = !proc;
    const started = Date.now();
    if (!proc) proc = await this.startProcess(sid, spec, servers, this.resumeArgs(session));
    const bridge = this.bridges.get(sid);
    if (!bridge || bridge.proc !== proc) throw new Error('Claude Code ended before the message could be handed over. Send it again.');
    // What the conversation had cost before this reply. A process that is kept open counts on
    // from its own last result; a new one that resumes counts from the conversation's first turn.
    const before = resume ? costSoFar(session) : 0;
    if (!fresh && proc.lastCost !== undefined) session.meta.claudeCostTotal = proc.lastCost;
    const translator = new ClaudeStreamTranslator(assistant, !fresh && proc.lastCost !== undefined ? proc.lastCost : before);
    // A CLI that says `init` once per process rather than once per reply: what it said then still holds.
    if (!fresh && proc.lastInit) translator.handle(proc.lastInit);
    const resumeAt = typeof session.meta.lastAssistantUuid === 'string' ? session.meta.lastAssistantUuid : undefined;
    bridge.approver.use(this.asking(sid, mode, signal, this.cwdOf(session)));
    this.procs.wake(sid);
    let readyMs: number | undefined;
    this.backgrounds.set(sid, { tracker: new ClaudeBackground(), proc });
    try {
      const outcome = await proc.turn(line, signal, (ev) => {
        if (readyMs === undefined && isReady(ev)) this.starts.set(sid, { fresh, ahead, readyMs: (readyMs = Date.now() - started) });
        this.onTurnEvent(turn, translator, ev, resumeAt);
      }, this.eliciting(sid, signal));
      if (signal.aborted) {
        // The CLI goes on writing the stopped reply to its file for a moment. That is ours, not a
        // turn made elsewhere: once it is done, the file counts as read up to there.
        this.windingDown.add(sid);
        void proc
          .settled()
          .then(() => this.markCliRead(session))
          .then(() => this.store.persist(sid))
          .catch(() => undefined)
          .finally(() => this.windingDown.delete(sid));
        return;
      }
      await this.afterTurn(turn, translator, outcome.exited ? `Claude Code exited (code ${outcome.code ?? '?'}) before finishing.` : 'Claude Code stopped answering before finishing.', outcome.stderr);
    } finally {
      this.endBackground(sid);
      bridge.approver.release();
      this.procs.rest(sid);
    }
  }

  /** Start the process kept under `sid`, with its approval bridge and its MCP file. */
  private async startProcess(sid: string, spec: LaunchSpec, servers: McpDefs, resume: string[]): Promise<ClaudeProcess> {
    const approver = await this.approver.open(this.alwaysFor(sid));
    // A file per process: the one of the process before is removed when that has gone, which may be later than this.
    const mcpFile = path.join(this.ctx.storageDir, `claude-mcp-${sid}-${++this.launches}.json`);
    await fs.mkdir(this.ctx.storageDir, { recursive: true });
    await fs.writeFile(mcpFile, JSON.stringify({ mcpServers: { ...servers, [APPROVER_SERVER]: approver.server } }), 'utf8');
    const mine: { proc?: ClaudeProcess } = {};
    const proc = await this.procs.start(sid, {
      spec,
      resumes: resume[0] === '--resume' && !resume.includes('--fork-session') ? resume[1] : undefined,
      args: [...spec.args, ...resume, '--mcp-config', mcpFile],
      onText: (text) => this.ctx.log.debug(`[claude] ${text}`),
      onExit: () => {
        approver.close();
        for (const [id, b] of [...this.bridges]) if (mine.proc && b.proc === mine.proc) this.bridges.delete(id);
        void fs.rm(mcpFile, { force: true }).catch(() => undefined);
      },
    });
    mine.proc = proc;
    this.bridges.set(sid, { proc, approver });
    return proc;
  }

  /**
   * The user is writing a message: start the process it will go to, so the CLI and its MCP
   * servers are up by the time it is sent. Nothing is sent to the model. For a conversation
   * that does not exist yet the process is kept as a spare and taken over by the first message.
   */
  async prepare(sessionId: string | undefined, input: Pick<PromptInput, 'model' | 'effort'>): Promise<void> {
    if (!this.exe || this.closing || !this.keepsProcess()) return;
    const id = sessionId ?? SPARE;
    if (this.preparing.has(id) || this.isRunning(id)) return;
    const work = (async () => {
      try {
        const session = sessionId ? await this.store.get(sessionId) : undefined;
        if (sessionId && (!session || session.meta.forkPending)) return;
        const { spec, servers } = await this.launchSpec(input, this.cwdOf(session));
        const kept = this.procs.get(id);
        if (kept?.alive && kept.key === launchKey(spec)) return;
        // Not for a reply that is winding down, and never under a reply that has begun meanwhile.
        if (kept?.busy || this.windingDown.has(id) || this.closing) return;
        const proc = await this.startProcess(id, spec, servers, session ? this.resumeArgs(session) : []);
        this.ctx.log.info(`Claude Code: started the process for ${sessionId ? 'this conversation' : 'a new conversation'} while the message is being written.`);
        // Not used after all (the message was never sent): it stops like any idle process.
        if (!proc.busy) this.procs.rest(id);
      } catch (err) {
        this.ctx.log.debug(`Claude Code: could not start a process ahead of the message: ${String(err)}`);
      }
    })();
    this.preparing.set(id, work);
    try {
      await work;
    } finally {
      this.preparing.delete(id);
    }
  }

  private alwaysFor(sid: string): Set<string> {
    const always = this.alwaysAllowed.get(sid) ?? new Set<string>();
    this.alwaysAllowed.set(sid, always);
    return always;
  }

  /** How one reply answers the CLI's approval requests and questions. */
  private asking(sid: string, mode: string, signal: AbortSignal, dir?: string): TurnCallbacks {
    return {
      ask: (req) => (mode === 'bypassPermissions' ? Promise.resolve<PermissionReply>('once') : this.askPermission(sid, req, signal)),
      // A dangerous command is asked about even after "Always allow" for its tool.
      dangerous: (tool, input) => tool === 'Bash' && !!this.ctx.safety?.requestDanger({ kind: 'bash' }, input, dir),
      questions: (questions) => this.askQuestions(sid, questions, signal),
      plan: (plan) => this.askPlan(sid, plan, signal),
      // Started in plan mode by the setting: an approved plan goes on with file edits allowed,
      // the setting's default, as Claude Code's own "Yes, and auto-accept edits" does.
      buildMode: mode === 'plan' ? 'acceptEdits' : undefined,
    };
  }

  /** An MCP server asks for input while Claude Code runs its tool (a `control_request` of subtype `elicitation`). */
  private eliciting(sid: string, signal: AbortSignal): (request: Record<string, unknown>) => Promise<Record<string, unknown> | undefined> {
    return async (request) => {
      const server = typeof request.mcp_server_name === 'string' ? request.mcp_server_name : 'An MCP server';
      if (request.mode !== undefined && request.mode !== 'form') return { action: 'decline' };
      const form = formRequest(server, request, typeof request.tool_use_id === 'string' ? request.tool_use_id : undefined);
      if (!form) {
        this.ctx.log.info(`Claude Code: ${server} asked for input in a form the chat cannot draw; declined.`);
        return { action: 'decline' };
      }
      const reply = await this.askForm(sid, form, signal);
      return reply.action === 'accept' ? { action: 'accept', content: reply.content ?? {} } : { action: reply.action };
    };
  }

  /* ------------------------------------------------------ background tasks */

  /** What the running reply of each session has left in the background, and the process to ask about it (a kept one). */
  private backgrounds = new Map<string, { tracker: ClaudeBackground; proc?: ClaudeProcess; poll?: ReturnType<typeof setInterval>; polling?: boolean }>();
  /** How often a background command is asked what it has printed (the tests shorten it). */
  outputPollMs = 4000;

  /** What the session's open reply has running in the background (see `Engine.background`). */
  background(sessionId: string): BackgroundState {
    const bg = this.backgrounds.get(sessionId);
    return bg ? bg.tracker.state(!!bg.proc?.alive) : { tasks: [] };
  }

  /** Stop one background command or Monitor with the CLI's own `stop_task` request; the reply and its other tasks go on. */
  async stopBackgroundTask(sessionId: string, taskId: string): Promise<boolean> {
    const bg = this.backgrounds.get(sessionId);
    if (!bg?.proc?.alive || !bg.tracker.get(taskId)) return false;
    return (await bg.proc.request({ subtype: 'stop_task', task_id: taskId })) !== undefined;
  }

  /** The end of what a background task has printed (the CLI keeps the last 8 KiB), for a task without an output file. */
  async backgroundOutput(sessionId: string, taskId: string): Promise<string | undefined> {
    const bg = this.backgrounds.get(sessionId);
    if (!bg?.proc?.alive) return bg?.tracker.get(taskId)?.output;
    const answer = await bg.proc.request({ subtype: 'get_task_output', task_id: taskId });
    return typeof answer?.output === 'string' ? answer.output : bg.tracker.get(taskId)?.output;
  }

  private noteBackground(sessionId: string, ev: Record<string, unknown>): void {
    const bg = this.backgrounds.get(sessionId);
    if (!bg || !bg.tracker.feed(ev, Date.now())) return;
    this.emitBackground(sessionId);
    this.watchOutput(sessionId);
  }

  private emitBackground(sessionId: string): void {
    const state = this.background(sessionId);
    this.emit({ type: 'background.changed', sessionId, tasks: state.tasks, ...(state.replyEndedAt !== undefined ? { replyEndedAt: state.replyEndedAt } : {}) });
  }

  /** While commands run in the background of a kept process, ask it now and then what they have printed. */
  private watchOutput(sessionId: string): void {
    const bg = this.backgrounds.get(sessionId);
    if (!bg) return;
    const wanted = !!bg.proc && bg.tracker.printing().length > 0;
    if (!wanted) {
      if (bg.poll) clearInterval(bg.poll);
      bg.poll = undefined;
      return;
    }
    if (bg.poll) return;
    bg.poll = setInterval(() => void this.readOutput(sessionId), this.outputPollMs);
    bg.poll.unref?.();
    void this.readOutput(sessionId);
  }

  private async readOutput(sessionId: string): Promise<void> {
    const bg = this.backgrounds.get(sessionId);
    if (!bg?.proc?.alive || bg.polling) return;
    bg.polling = true;
    try {
      let changed = false;
      for (const task of bg.tracker.printing()) {
        const answer = await bg.proc.request({ subtype: 'get_task_output', task_id: task.id });
        if (this.backgrounds.get(sessionId) !== bg) return;
        if (typeof answer?.output !== 'string') continue;
        const tail = outputTail(answer.output);
        if (bg.tracker.setOutput(task.id, tail.text, tail.cut || answer.truncated === true, Date.now())) changed = true;
      }
      if (changed) this.emitBackground(sessionId);
    } finally {
      bg.polling = false;
    }
  }

  /** The reply is over (or was stopped, which ends its tasks with the process): nothing is in the background any more. */
  private endBackground(sessionId: string): void {
    const bg = this.backgrounds.get(sessionId);
    if (!bg) return;
    if (bg.poll) clearInterval(bg.poll);
    this.backgrounds.delete(sessionId);
    if (bg.tracker.state(false).tasks.length) this.emit({ type: 'background.changed', sessionId, tasks: [] });
  }

  private onTurnEvent(turn: Turn, translator: ClaudeStreamTranslator, ev: Record<string, unknown>, resumeAt: string | undefined): void {
    const { session } = turn;
    this.noteBackground(session.info.id, ev);
    // The CLI repeats a message it was handed during the reply (`--replay-user-messages`) at the
    // moment it reads it: that is where it goes in the conversation.
    if (ev.type === 'user' && ev.isReplay === true && !ev.parent_tool_use_id && turn.user.checkpoint && this.hasSteering(session.info.id)) {
      this.landSteering(turn, 1);
      const steered = session.messages[session.messages.length - 2];
      if (steered?.role === 'user' && typeof ev.uuid === 'string') {
        const at = typeof session.meta.lastAssistantUuid === 'string' ? session.meta.lastAssistantUuid : undefined;
        session.meta.checkpoints = { ...checkpointsOf(session.meta), [steered.id]: { uuid: ev.uuid, ...(at ? { resumeAt: at } : {}) } };
        steered.checkpoint = true;
        this.emit({ type: 'message.updated', message: structuredClone(steered) });
      }
      return;
    }
    // A next prompt the CLI suggests itself (`prompt_suggestion`, when the user's Claude Code has
    // prompt suggestions on): kept for the chat's "Suggested next" card.
    if (ev.type === 'prompt_suggestion' && !ev.parent_tool_use_id) {
      const text = typeof ev.suggestion === 'string' ? ev.suggestion : typeof ev.prompt === 'string' ? ev.prompt : undefined;
      if (text?.trim()) this.suggestions.set(session.info.id, { text: text.trim(), at: Date.now() });
      return;
    }
    translator.handle(ev);
    this.noteCheckpoint(turn, ev, resumeAt);
    // Keep the CLI's session id from the first event, so --resume works even if VS Code closes mid-reply.
    if (translator.init.sessionId && session.meta.claudeSessionId !== translator.init.sessionId) {
      session.meta.claudeSessionId = translator.init.sessionId;
      delete session.meta.forkPending;
      delete session.meta.resumeAt;
    }
  }

  /** What every finished reply leaves behind, and the error of one that did not finish. */
  private async afterTurn(turn: Turn, translator: ClaudeStreamTranslator, unfinished: string, stderr: string): Promise<void> {
    const { session } = turn;
    if (translator.init.sessionId) {
      session.meta.claudeSessionId = translator.init.sessionId;
      delete session.meta.forkPending;
      delete session.meta.resumeAt;
    }
    if (translator.costTotal !== undefined) {
      session.meta.claudeCostTotal = translator.costTotal;
      session.meta.costPerTurn = true;
    }
    // The model that actually answered (`claude-opus-5-5`), not the alias that was asked for
    // (`opus`, `default`): the reply's footer and the usage panel then name the real version.
    if (translator.init.model && turn.assistant.message.model) {
      turn.assistant.message.model = { providerId: 'claude-code', modelId: translator.init.model };
    }
    const patch: Partial<ClaudeState> = {};
    if (translator.init.slashCommands?.length) patch.slashCommands = translator.init.slashCommands;
    if (translator.init.mcpServers) patch.mcpStatus = Object.fromEntries(translator.init.mcpServers.map((s) => [s.name, s.status]));
    if (Object.keys(patch).length) {
      await this.stateFile.update(patch);
      this.emit({ type: 'catalog.changed' });
      this.emit({ type: 'mcp.changed' });
    }
    // The CLI has just talked to Anthropic and knows the account's plan now: check the model list again.
    this.models.refresh(this.account.mode(), 20_000);
    if (translator.error) throw new Error(translator.error);
    if (!translator.finished) {
      throw new Error(`${unfinished}${stderr.trim() ? ' ' + stderr.trim().slice(-500) : ''}${/login|auth|credential|api key/i.test(stderr) ? ' Use /login to sign in with your Claude account.' : ''}`);
    }
  }

  /* -------------------------------------------------------- kept processes */

  private procs = new ClaudeProcessPool((m) => this.ctx.log.info(m));
  /** The approval bridge of each kept process: it lives as long as the process, and each reply plugs into it. */
  private bridges = new Map<string, { proc: ClaudeProcess; approver: ApproverHandle }>();
  /** How the latest reply of each session started, for the timing line in the log. */
  private starts = new Map<string, { fresh: boolean; ahead?: boolean; readyMs: number }>();
  /** Starts made ahead of a message that are still under way, by session (or the spare). */
  private preparing = new Map<string, Promise<void>>();
  private closing = false;
  private launches = 0;

  /** Process ids of the `claude` processes kept open, by session (for diagnostics and tests). */
  keptProcesses(): Map<string, number> {
    return this.procs.pids();
  }

  /** How long kept processes may idle and how many are kept (the tests shorten both). */
  setKeptLimits(limits: { idleMs?: number; max?: number }): void {
    if (limits.idleMs !== undefined) this.procs.idleMs = limits.idleMs;
    if (limits.max !== undefined) this.procs.max = limits.max;
  }

  /** The CLI's own suggestion of a next prompt, per session, with when it came. */
  private suggestions = new Map<string, { text: string; at: number }>();

  takeSuggestion(sessionId: string): string | undefined {
    const s = this.suggestions.get(sessionId);
    this.suggestions.delete(sessionId);
    // Only one written at the end of the turn that just ended.
    return s && Date.now() - s.at < 2 * 60_000 ? s.text : undefined;
  }

  turnNote(sessionId: string): string | undefined {
    const s = this.starts.get(sessionId);
    if (!s) return undefined;
    return s.fresh ? `new process; CLI ready after ${s.readyMs} ms` : `${s.ahead ? 'process started while you wrote' : 'process reused'}; CLI ready after ${s.readyMs} ms`;
  }

  private windingDown = new Set<string>();

  protected override cliWriting(sessionId: string): boolean {
    return this.windingDown.has(sessionId) || !!this.procs.get(sessionId)?.busy;
  }

  /** The CLI's own files gained turns made elsewhere (a terminal): a kept process does not know them. */
  protected override cliAdvanced(sessionId: string): void {
    if (this.procs.get(sessionId)) this.ctx.log.info('Claude Code: this conversation was continued outside the chat; the next message starts a new process that reads it again.');
    void this.procs.stop(sessionId);
  }

  override async deleteSession(sessionId: string): Promise<void> {
    await super.deleteSession(sessionId);
    this.starts.delete(sessionId);
    await this.procs.stop(sessionId, true);
  }

  /** A fork is read from the conversation's file: the process that writes it finishes first. */
  override async forkSession(sessionId: string, messageId?: string): Promise<SessionInfo> {
    if (!this.isRunning(sessionId)) await this.procs.stop(sessionId);
    return super.forkSession(sessionId, messageId);
  }

  override async restart(): Promise<EngineStatus> {
    await this.procs.stopAll();
    return super.restart();
  }
}

/**
 * The CLI is ready to answer: its `init` event, which it sends once its MCP servers are
 * connected (or, from a CLI that sends `init` only once per process, the first sign of the reply).
 */
function isReady(ev: Record<string, unknown>): boolean {
  return (ev.type === 'system' && ev.subtype === 'init') || ev.type === 'stream_event' || ev.type === 'assistant' || ev.type === 'result';
}

interface Checkpoint {
  /** Claude Code's id of the prompt: the restore point. */
  uuid: string;
  /** Claude Code's id of the reply before the prompt; absent for a conversation's first prompt. */
  resumeAt?: string;
}

function checkpointsOf(meta: Record<string, unknown>): Record<string, Checkpoint> {
  const c = meta.checkpoints;
  return c && typeof c === 'object' ? (c as Record<string, Checkpoint>) : {};
}

/** `claude -p` records restore points only when asked to (the interactive CLI always does). */
function checkpointEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING: 'true' };
}

/**
 * What a Claude Code conversation had cost before the turn that is starting. Sessions from
 * before this was tracked have no total; there the last reply's cost is it, because every
 * reply used to be stored with the conversation's running total.
 */
function costSoFar(session: StoredSession): number {
  if (!session.meta.costPerTurn) {
    // The reply being written has no usage yet, so it is not touched.
    const reached = repairClaudeCosts(session.messages);
    session.meta.costPerTurn = true;
    if (typeof session.meta.claudeCostTotal !== 'number') session.meta.claudeCostTotal = reached;
  }
  const kept = session.meta.claudeCostTotal;
  return typeof kept === 'number' && kept >= 0 ? kept : 0;
}

/** One stream-json user message with text and image blocks. */
async function userLine(input: PromptInput): Promise<string> {
  const { text, images } = promptForAgent(input, { readsPdf: true });
  const content: unknown[] = [];
  if (text) content.push({ type: 'text', text });
  for (const a of images) {
    const img = await imageBase64(a);
    if (img) content.push({ type: 'image', source: { type: 'base64', media_type: img.mime, data: img.data } });
  }
  return JSON.stringify({ type: 'user', message: { role: 'user', content } });
}

/** What `claude -p --output-format json` prints when it is done. */
interface ClaudeResult {
  result?: unknown;
  is_error?: boolean;
  total_cost_usd?: number;
  usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
  modelUsage?: Record<string, unknown>;
}

/** The system prompt of a title request, in place of Claude Code's own. The request text carries the full instruction. */
const TITLE_SYSTEM_PROMPT = 'You name conversations. Reply with a short title on one line and nothing else.';

/** How much of a background task's output travels to the chat: its last lines. */
const OUTPUT_LINES = 40;
const OUTPUT_CHARS = 4000;

function outputTail(output: string): { text: string; cut: boolean } {
  const lines = output.replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n');
  let text = lines.slice(-OUTPUT_LINES).join('\n');
  let cut = lines.length > OUTPUT_LINES;
  if (text.length > OUTPUT_CHARS) {
    text = text.slice(-OUTPUT_CHARS);
    cut = true;
  }
  return { text, cut };
}
