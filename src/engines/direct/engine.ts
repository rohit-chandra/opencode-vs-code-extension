import { ATTRIBUTION_INSTRUCTION, attributionMode } from '../../shared/gitAttribution';
import { hostOfUrl, isLocalHost } from '../../shared/secretScan';
import { blockedMessage } from '../../shared/protectedFiles';
import { promises as fs } from 'node:fs';
import type { EngineContext, TitleSuggestion } from '../../core/engine';
import { attachmentsAsText, resolveAttachment } from '../../core/attachments';
import { catalogProviderFor, listPrice, listPriceInfo } from '../../core/listPrices';
import type { Pricing } from '../../core/listPrices';
import { LocalEngine } from '../../core/localEngine';
import type { Turn } from '../../core/localEngine';
import { estimateCost } from '../../core/usageLedger';
import type { McpManager, McpTool } from '../../mcp/manager';
import { toEffortLevels } from '../../shared/effort';
import { ASK_USER_TOOL } from '../../shared/questions';
import { totalTokens } from '../../shared/types';
import type { Attachment, EffortLevel, EngineCapabilities, McpServerInfo, ModelInfo, ModelRef, PromptInput, ProviderInfo } from '../../shared/types';
import { dropOldestTurns, isContextOverflow, startForBudget } from './context';
import { resolveProvider, secretKeyFor } from './presets';
import type { ProviderConfig } from './presets';
import { fetchModelIds, streamAnthropic, streamOpenAi } from './wire';
import type { StreamResult, ToolSpec, WireBlock, WireMessage } from './wire';

const MAX_TOOL_ROUNDS = 30;

/**
 * Effort levels offered for a provider. A BYOK endpoint does not say which models think, so
 * every model gets the levels its API takes; a model that rejects the setting is sent again
 * without it (see `runTurn`). OpenAI-compatible: `reasoning_effort`. Anthropic: `output_config.effort`.
 */
const OPENAI_EFFORTS = toEffortLevels(['low', 'medium', 'high'])!;
const ANTHROPIC_EFFORTS = toEffortLevels(['low', 'medium', 'high', 'xhigh', 'max'])!;
function effortsFor(type: string): EffortLevel[] {
  return type === 'anthropic' ? ANTHROPIC_EFFORTS : OPENAI_EFFORTS;
}

/** The provider refused the request itself (as opposed to the key, the rate or the server). */
function isRejectedRequest(err: unknown): boolean {
  return /\((400|422)\)/.test(err instanceof Error ? err.message : String(err ?? ''));
}
const MODEL_CACHE_MS = 10 * 60_000;

export const DEFAULT_SYSTEM_PROMPT =
  'You are a coding assistant running inside the user\'s editor (VS Code). Be concise and precise. ' +
  'Format answers in Markdown and put code in fenced blocks with a language tag. ' +
  'Files the user attached appear inside <attachment name="..."> blocks. ' +
  'If tools are available, use them when they help; otherwise answer from the provided context and say when you are unsure.';

/**
 * Direct BYOK engine: calls OpenAI-compatible or Anthropic APIs with the user's own keys.
 * No opencode required. Tools come from MCP servers configured in the extension settings.
 */
export class DirectEngine extends LocalEngine {
  readonly id = 'direct' as const;
  readonly capabilities: EngineCapabilities = {
    agents: false,
    fork: true,
    forkAt: true,
    rewind: false,
    checkpointed: false,
    share: false,
    undo: false,
    compact: false,
    images: true,
    mcpToggle: true,
    permissions: true,
    providerAuth: false,
    remoteSessions: false,
    steer: true,
  };

  private modelCache = new Map<string, { at: number; models: ModelInfo[]; error?: string }>();
  /** Tools the user allowed "always" during this window. */
  private allowed = new Set<string>();
  /** `provider/model` pairs that refused an effort level, or tool definitions, in this window. */
  private noEffort = new Set<string>();
  private noTools = new Set<string>();

  constructor(ctx: EngineContext, private readonly mcp: McpManager) {
    super(ctx, 'direct');
    mcp.onDidChange(() => this.emit({ type: 'mcp.changed' }));
  }

  private providers(): ReturnType<typeof resolveProvider>[] {
    const raw = this.ctx.config<ProviderConfig[]>('providers', []);
    const seen = new Set<string>();
    return (Array.isArray(raw) ? raw : [])
      .filter((p) => p && typeof p.id === 'string' && p.id && !seen.has(p.id) && seen.add(p.id))
      .map((p) => resolveProvider({ ...p, type: p.type === 'anthropic' ? 'anthropic' : 'openai-compatible' }))
      .filter((p) => p.baseUrl);
  }

  private async apiKey(p: ReturnType<typeof resolveProvider>): Promise<string | undefined> {
    const env = this.ctx.env ?? process.env;
    return (await this.ctx.secrets.get(secretKeyFor(p.id))) || p.envKeys.map((k) => env[k]).find(Boolean) || undefined;
  }

  protected async checkAvailability(): Promise<{ ok: boolean; detail?: string }> {
    const providers = this.providers();
    if (providers.length === 0) {
      return { ok: false, detail: 'No BYOK provider configured yet. Run "OpenHub: Manage BYOK Providers & API Keys…" (or /providers) to add OpenAI, Anthropic, OpenRouter, Hugging Face, Ollama or any OpenAI-compatible endpoint.' };
    }
    return { ok: true };
  }

  invalidateModels(): void {
    this.modelCache.clear();
    this.noEffort.clear();
    this.noTools.clear();
    this.state = { engine: 'direct', state: 'idle' };
  }

  /** A provider's own list of models (`GET /models`), as the picker shows it. */
  private async fetchModels(p: ReturnType<typeof resolveProvider>, key: string | undefined): Promise<ModelInfo[]> {
    const efforts = effortsFor(p.type);
    const ids = await fetchModelIds(p.type, p.baseUrl, key, p.headers);
    return ids.map((m) => ({ providerId: p.id, modelId: m.id, name: m.name ?? m.id, ...this.priceInfo(p, m.id), supportsTools: true, efforts })).sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Minimum age of a provider's list before `refreshModels` asks the provider again. */
  modelRecheckMs = 10_000;

  /**
   * Ask each provider for its models again, in the background (see `Engine.refreshModels`):
   * a provider adds and retires models without telling anyone. A provider that cannot be
   * reached keeps the list it had.
   */
  refreshModels(): void {
    void (async () => {
      let changed = false;
      await Promise.all(
        this.providers().map(async (p) => {
          // A list written in the settings is the user's; there is nothing to ask.
          if ((p.models ?? []).length > 0) return;
          const cached = this.modelCache.get(p.id);
          // Never listed (listProviders does that), or listed a moment ago.
          if (!cached || Date.now() - cached.at < this.modelRecheckMs) return;
          const key = await this.apiKey(p);
          if (!p.keyless && !key) return;
          try {
            const models = await this.fetchModels(p, key);
            if (models.map((m) => m.modelId).join('\n') !== cached.models.map((m) => m.modelId).join('\n')) changed = true;
            this.modelCache.set(p.id, { at: Date.now(), models });
          } catch (err) {
            this.ctx.log.debug(`Could not refresh the models of ${p.id}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }),
      );
      if (changed) this.emit({ type: 'catalog.changed' });
    })();
  }

  async listProviders(): Promise<ProviderInfo[]> {
    return Promise.all(
      this.providers().map(async (p) => {
        const key = await this.apiKey(p);
        const connected = p.keyless || !!key;
        const efforts = effortsFor(p.type);
        let models: ModelInfo[] = (p.models ?? []).map((id) => ({ providerId: p.id, modelId: id, name: id, ...this.priceInfo(p, id), supportsTools: true, efforts }));
        if (models.length === 0 && connected) {
          const cached = this.modelCache.get(p.id);
          if (cached && Date.now() - cached.at < MODEL_CACHE_MS) {
            models = cached.models;
          } else {
            try {
              models = await this.fetchModels(p, key);
              this.modelCache.set(p.id, { at: Date.now(), models });
            } catch (err) {
              this.ctx.log.warn(`Could not list models for ${p.id}: ${err instanceof Error ? err.message : String(err)}`);
              this.modelCache.set(p.id, { at: Date.now() - MODEL_CACHE_MS + 30_000, models: [] });
            }
          }
        }
        return { id: p.id, name: p.name, connected, models, signIn: p.keyless ? 'No key needed' : 'API key', ...(isLocalHost(hostOfUrl(p.baseUrl)) ? { local: true } : {}) };
      }),
    );
  }

  override async listMcp(): Promise<McpServerInfo[]> {
    void this.mcp.sync();
    return this.mcp.list();
  }

  override async setMcpEnabled(name: string, enabled: boolean): Promise<void> {
    await this.mcp.setEnabled(name, enabled);
  }

  /** The same prices as `listPricing`, with where they are from, for the model details. */
  private priceInfo(p: ReturnType<typeof resolveProvider>, modelId: string): Pick<ModelInfo, 'pricing' | 'pricingSource'> {
    if (p.keyless) return {};
    const own = p.pricing?.[modelId];
    return own ? { pricing: own, pricingSource: 'From your settings (opencodeHub.providers)' } : listPriceInfo(catalogProviderFor(p.baseUrl), modelId);
  }

  /** Prices set in settings win; otherwise the list price of a known provider. Local servers cost nothing. */
  protected override listPricing(model: ModelRef): Pricing | undefined {
    const p = this.providers().find((x) => x.id === model.providerId);
    if (!p || p.keyless) return undefined;
    return p.pricing?.[model.modelId] ?? listPrice(catalogProviderFor(p.baseUrl), model.modelId);
  }

  /**
   * A name for a session: one request to the session's model with nothing but the title request
   * in it. No tools, no effort level, and nothing of it is kept: the session's own transcript
   * (`meta.wire`) is neither read nor written.
   */
  async suggestTitle(_sessionId: string, request: { model?: ModelRef; text: string; maxTokens?: number }, signal?: AbortSignal): Promise<TitleSuggestion | undefined> {
    const model = request.model;
    if (!model) return undefined;
    const provider = this.providers().find((p) => p.id === model.providerId);
    if (!provider) return undefined;
    const apiKey = await this.apiKey(provider);
    if (!apiKey && !provider.keyless) return undefined;
    const stream = provider.type === 'anthropic' ? streamAnthropic : streamOpenAi;
    const result = await stream(
      // The request text carries its own instruction, so there is no system prompt. A name needs few tokens.
      { baseUrl: provider.baseUrl, apiKey, headers: provider.headers, model: model.modelId, messages: [{ role: 'user', blocks: [{ type: 'text', text: request.text }] }], maxTokens: request.maxTokens ?? 256, signal },
      { onText: () => undefined, onReasoning: () => undefined },
    );
    const usage = result.usage;
    if (totalTokens(usage) === 0) return { text: result.text };
    // Priced the way a reply is: the provider's own figure, the prices in settings, then the list price.
    let cost = usage.cost || estimateCost(usage, provider.pricing?.[model.modelId]);
    if (!cost && this.ctx.config<boolean>('usage.estimateCost', true)) cost = estimateCost(usage, this.listPricing(model));
    return { text: result.text, usage: { ...usage, cost } };
  }

  protected async runTurn(turn: Turn): Promise<void> {
    const { session, input, assistant, signal } = turn;
    if (!input.model) throw new Error('Pick a model first (/model).');
    const provider = this.providers().find((p) => p.id === input.model!.providerId);
    if (!provider) throw new Error(`Provider "${input.model.providerId}" is not configured. Use /providers to add it.`);
    const apiKey = await this.apiKey(provider);
    if (!apiKey && !provider.keyless) throw new Error(`No API key stored for ${provider.name}. Use /providers to add one.`);

    const wire = ((session.meta.wire as WireMessage[] | undefined) ??= []);
    // Anthropic's models read a PDF themselves: it goes whole, the rest as text.
    const documents = provider.type === 'anthropic' ? await pdfDocuments(input.attachments) : [];
    const sentWhole = new Set(documents.map((d) => d.id));
    const resolved = await Promise.all(input.attachments.filter((a) => !sentWhole.has(a.id)).map(resolveAttachment));
    const blocks: WireBlock[] = [];
    const text = [input.text, attachmentsAsText(resolved)].filter(Boolean).join('\n\n');
    if (text) blocks.push({ type: 'text', text });
    for (const d of documents) blocks.push(d.block);
    for (const r of resolved) if (r.image) blocks.push({ type: 'image', mime: r.image.mime, data: r.image.data });
    wire.push({ role: 'user', blocks });

    // Installed skills (listed before the tools, so the `skill` tool is offered when there are some).
    const skills = await this.ctx.skillsPrompt?.(this.cwdOf(turn.session)).catch(() => undefined);
    const mcpTools = await this.mcp.tools().catch(() => [] as McpTool[]);
    const byName = new Map(mcpTools.map((t) => [t.name, t]));
    const modelKey = `${provider.id}/${input.model.modelId}`;
    // The model may ask clarifying questions through a tool of ours, unless it turned out not to take tools.
    let askUser = this.offersAskUser() && !this.noTools.has(modelKey);
    const offered = (): ToolSpec[] => (askUser ? [...mcpTools, ASK_USER_TOOL] : mcpTools);
    let effort = input.effort && !this.noEffort.has(modelKey) ? input.effort : undefined;
    const cwd = this.cwdOf(turn.session);
    const system = [DEFAULT_SYSTEM_PROMPT, cwd ? `Workspace folder: ${cwd}` : '', attributionMode(this.ctx.config<string>('git.aiAttribution', 'off')) === 'off' ? ATTRIBUTION_INSTRUCTION : '', skills ?? '', this.ctx.config<string>('systemPrompt', '')].filter(Boolean).join('\n\n');
    const stream = provider.type === 'anthropic' ? streamAnthropic : streamOpenAi;
    const pricing = provider.pricing?.[input.model.modelId];

    // Where sending starts. Older turns stay in the saved conversation and on screen; they are
    // only left out of the request once the model's context window is full.
    let start = Math.min(Math.max(0, Number(session.meta.wireStart) || 0), wire.length - 1);
    let told = false;
    const leftOut = (next: number) => {
      start = next;
      session.meta.wireStart = next;
      if (!told) assistant.notice('info', 'This conversation no longer fits in the model\'s context window, so the oldest messages were left out of the request. Start a new session (/new) for a fresh context.');
      told = true;
    };
    const budget = Math.floor(this.ctx.config<number>('direct.maxContextTokens', 0));
    if (budget > 0) {
      const fit = startForBudget(wire, budget, start);
      if (fit > start) leftOut(fit);
    }

    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      let result: StreamResult;
      for (;;) {
        try {
          result = await stream(
            { baseUrl: provider.baseUrl, apiKey, headers: provider.headers, model: input.model.modelId, system, messages: start ? wire.slice(start) : wire, tools: offered().length ? offered() : undefined, effort, signal },
            { onText: (d) => assistant.text(d), onReasoning: (d) => assistant.reasoning(d) },
          );
          break;
        } catch (err) {
          if (signal.aborted) throw err;
          const message = err instanceof Error ? err.message : String(err);
          if (!isContextOverflow(err)) {
            // Not every model takes tools or an effort level, and a BYOK endpoint does not say which
            // do. Send the request again without the part it refused, and remember that for the model.
            if (askUser && mcpTools.length === 0 && isRejectedRequest(err) && /tool|function/i.test(message)) {
              askUser = false;
              this.noTools.add(modelKey);
              this.ctx.log.info(`Direct BYOK: ${modelKey} does not take tools, so it cannot ask questions through the chat (${message})`);
              continue;
            }
            if (effort && isRejectedRequest(err)) {
              this.ctx.log.info(`Direct BYOK: ${modelKey} refused effort "${effort}" (${message})`);
              assistant.notice('info', `${input.model.modelId} did not accept the "${effort}" effort level, so this reply uses the model's default.`);
              this.noEffort.add(modelKey);
              effort = undefined;
              continue;
            }
            throw err;
          }
          const next = dropOldestTurns(wire, start);
          if (next === start) throw new Error(`${err instanceof Error ? err.message : String(err)} Your last message (with its attachments and tool results) is larger than the model's context window on its own. Attach less, or pick a model with a larger window.`, { cause: err });
          this.ctx.log.info(`Direct BYOK: context window full for ${input.model.modelId}, leaving out messages before #${next}`);
          leftOut(next);
        }
      }
      const usage = result.usage;
      assistant.addUsage({ ...usage, cost: usage.cost || estimateCost(usage, pricing) });
      assistant.modelCall(totalTokens(usage));

      const reply: WireBlock[] = [];
      if (result.text) reply.push({ type: 'text', text: result.text });
      for (const c of result.toolCalls) reply.push({ type: 'tool_call', id: c.id, name: c.name, args: c.args });
      if (reply.length) wire.push({ role: 'assistant', blocks: reply });
      if (result.toolCalls.length === 0) {
        // The user handed the agent a message while it was answering: answer that too, in this turn.
        if (!this.hasSteering(session.info.id)) return;
        wire.push({ role: 'user', blocks: await steerBlocks(this.landSteering(turn)) });
        assistant.breakText();
        continue;
      }

      const results: WireBlock[] = [];
      for (const call of result.toolCalls) {
        const tool = byName.get(call.name);
        const asking = askUser && call.name === ASK_USER_TOOL.name;
        const label = asking ? 'Question' : tool ? `${tool.server} › ${tool.tool}` : call.name;
        let args: unknown = {};
        try {
          args = call.args ? JSON.parse(call.args) : {};
        } catch {
          /* handled below */
        }
        assistant.tool(call.id, { tool: label, status: 'pending', input: args });
        const done = (textOut: string, isError: boolean) => {
          assistant.tool(call.id, isError ? { status: 'error', error: textOut } : { status: 'completed', output: textOut });
          results.push({ type: 'tool_result', id: call.id, name: call.name, text: textOut, isError });
        };
        if (asking) {
          assistant.tool(call.id, { status: 'running' });
          const answer = await this.runAskUser(session.info.id, args, signal);
          if (signal.aborted) return;
          done(answer.text, answer.isError);
          continue;
        }
        if (!tool) {
          done(`Unknown tool "${call.name}".`, true);
          continue;
        }
        // Protected files (`.env`, keys): refused before anyone is asked, unless the user allowed one read.
        const blocked = this.ctx.safety?.blockedArg(session.info.id, args, this.cwdOf(session));
        if (blocked) {
          done(blockedMessage(blocked.path), true);
          continue;
        }
        // A dangerous command is asked about even after "Always allow" for its tool.
        const dangerous = !!this.ctx.safety?.requestDanger({ kind: 'mcp' }, args, this.cwdOf(session));
        if ((!tool.builtin && !this.allowed.has(tool.name)) || dangerous) {
          const reply = await this.askPermission(session.info.id, { kind: 'mcp', title: `Allow ${label}?`, detail: JSON.stringify(args, null, 2), callId: call.id }, signal);
          if (signal.aborted) return;
          if (reply === 'reject') {
            done('The user declined this tool call.', true);
            continue;
          }
          if (reply === 'always' && !dangerous) this.allowed.add(tool.name);
        }
        assistant.tool(call.id, { status: 'running' });
        try {
          const r = await this.mcp.call(tool, args, signal, (form) => this.askForm(session.info.id, form, signal), call.id, { engine: 'direct', sessionId: session.info.id });
          done(r.text, r.isError);
        } catch (err) {
          if (signal.aborted) return;
          done(err instanceof Error ? err.message : String(err), true);
        }
      }
      // A message the user handed over while the tools ran goes with their results, like Claude Code does.
      const steered = this.hasSteering(session.info.id) ? await steerBlocks(this.landSteering(turn)) : [];
      wire.push({ role: 'user', blocks: [...results, ...steered] });
      assistant.breakText();
    }
    assistant.notice('warn', `Stopped after ${MAX_TOOL_ROUNDS} tool rounds.`);
  }
}

/** Largest PDF sent whole; a larger one goes as its text. */
const MAX_PDF_BYTES = 10 * 1024 * 1024;

/** PDFs added from the + menu (they carry their text too), read to send whole. */
async function pdfDocuments(attachments: Attachment[]): Promise<{ id: string; block: WireBlock }[]> {
  const out: { id: string; block: WireBlock }[] = [];
  for (const a of attachments) {
    if (a.mime !== 'application/pdf' || !a.path || a.text === undefined) continue;
    try {
      const st = await fs.stat(a.path);
      if (st.size > MAX_PDF_BYTES) continue;
      out.push({ id: a.id, block: { type: 'document', mime: 'application/pdf', data: (await fs.readFile(a.path)).toString('base64'), name: a.name, text: a.text } });
    } catch {
      /* unreadable now: its text goes instead */
    }
  }
  return out;
}

/** What the model is given for messages the user handed over while it worked ("Steer now"). */
async function steerBlocks(inputs: PromptInput[]): Promise<WireBlock[]> {
  const blocks: WireBlock[] = [];
  for (const input of inputs) {
    const resolved = await Promise.all(input.attachments.map(resolveAttachment));
    const text = [input.text, attachmentsAsText(resolved)].filter(Boolean).join('\n\n');
    blocks.push({ type: 'text', text: `The user sent a new message while you were working:\n${text}` });
    for (const r of resolved) if (r.image) blocks.push({ type: 'image', mime: r.image.mime, data: r.image.data });
  }
  return blocks;
}
