import { ATTRIBUTION_INSTRUCTION, attributionMode } from '../../shared/gitAttribution';
import { blockedMessage } from '../../shared/protectedFiles';
import type * as vscode from 'vscode';
import type { EngineContext, TitleSuggestion } from '../../core/engine';
import { attachmentsAsText, resolveAttachment } from '../../core/attachments';
import { LocalEngine } from '../../core/localEngine';
import type { Turn } from '../../core/localEngine';
import type { McpManager, McpTool } from '../../mcp/manager';
import { ASK_USER_TOOL } from '../../shared/questions';
import type { EngineCapabilities, McpServerInfo, ModelRef, PromptInput, ProviderInfo } from '../../shared/types';
import { DEFAULT_SYSTEM_PROMPT } from '../direct/engine';
import { callCost, copilotModelDetails, readUsagePart } from './copilot';
import type { ReportedUsage } from './copilot';
import type { ToolSpec, WireBlock, WireMessage } from '../direct/wire';

/** The slice of the `vscode` module this engine uses; injected so the engine can be tested without VS Code. */
export type LmApi = Pick<typeof vscode, 'lm' | 'LanguageModelChatMessage' | 'LanguageModelTextPart' | 'LanguageModelToolCallPart' | 'LanguageModelToolResultPart' | 'CancellationTokenSource'>;

const MAX_TOOL_ROUNDS = 30;

/**
 * VS Code Language Model engine: uses the models VS Code exposes through `vscode.lm` —
 * GitHub Copilot with the user's subscription, plus models contributed by other extensions.
 * VS Code asks the user for consent the first time an extension uses a model.
 */
export class VscodeLmEngine extends LocalEngine {
  readonly id = 'vscode-lm' as const;
  readonly capabilities: EngineCapabilities = {
    agents: false,
    fork: true,
    forkAt: true,
    rewind: false,
    checkpointed: false,
    share: false,
    undo: false,
    compact: false,
    images: false,
    mcpToggle: true,
    permissions: true,
    providerAuth: false,
    remoteSessions: false,
    steer: true,
  };

  private allowed = new Set<string>();
  /** Models that failed when offered the question tool, in this window. */
  private noTools = new Set<string>();

  constructor(ctx: EngineContext, private readonly vs: LmApi, private readonly mcp: McpManager) {
    super(ctx, 'vscode-lm');
    mcp.onDidChange(() => this.emit({ type: 'mcp.changed' }));
    vs.lm.onDidChangeChatModels?.(() => {
      if (this.state.state !== 'ready') this.state = { engine: 'vscode-lm', state: 'idle' };
      this.emit({ type: 'catalog.changed' });
    });
  }

  private async models(): Promise<vscode.LanguageModelChat[]> {
    if (!this.vs.lm?.selectChatModels) return [];
    return [...(await this.vs.lm.selectChatModels({}))];
  }

  protected async checkAvailability(): Promise<{ ok: boolean; detail?: string }> {
    const models = await this.models();
    if (models.length === 0) {
      return { ok: false, detail: 'No VS Code language models found. Install and sign in to GitHub Copilot Chat (or another extension that provides chat models), then restart this engine.' };
    }
    return { ok: true };
  }

  async listProviders(): Promise<ProviderInfo[]> {
    const byVendor = new Map<string, ProviderInfo>();
    for (const m of await this.models()) {
      const p = byVendor.get(m.vendor) ?? { id: m.vendor, name: m.vendor === 'copilot' ? 'GitHub Copilot' : m.vendor, connected: true, models: [], signIn: 'Your VS Code sign-in' };
      if (!p.models.some((x) => x.modelId === m.id)) p.models.push({ providerId: m.vendor, modelId: m.id, name: m.name || m.id, contextWindow: m.maxInputTokens, supportsTools: true, ...copilotModelDetails(m) });
      byVendor.set(m.vendor, p);
    }
    return [...byVendor.values()];
  }

  override async listMcp(): Promise<McpServerInfo[]> {
    void this.mcp.sync();
    return this.mcp.list();
  }

  override async setMcpEnabled(name: string, enabled: boolean): Promise<void> {
    await this.mcp.setEnabled(name, enabled);
  }

  private toLmMessages(system: string, wire: WireMessage[]): vscode.LanguageModelChatMessage[] {
    const { LanguageModelChatMessage: Msg, LanguageModelTextPart: Text, LanguageModelToolCallPart: Call, LanguageModelToolResultPart: Result } = this.vs;
    // The LM API has no system role; the convention is to send instructions as the first user message.
    const out: vscode.LanguageModelChatMessage[] = [Msg.User(system)];
    for (const m of wire) {
      const parts: (vscode.LanguageModelTextPart | vscode.LanguageModelToolCallPart | vscode.LanguageModelToolResultPart)[] = [];
      for (const b of m.blocks) {
        if (b.type === 'text' && b.text) parts.push(new Text(b.text));
        else if (b.type === 'tool_call') parts.push(new Call(b.id, b.name, safeObject(b.args)));
        else if (b.type === 'tool_result') parts.push(new Result(b.id, [new Text(b.text)]));
      }
      if (parts.length === 0) continue;
      out.push(m.role === 'assistant' ? Msg.Assistant(parts as (vscode.LanguageModelTextPart | vscode.LanguageModelToolCallPart)[]) : Msg.User(parts as (vscode.LanguageModelTextPart | vscode.LanguageModelToolResultPart)[]));
    }
    return out;
  }

  /**
   * A name for a session: one request to the session's model with nothing but the title request
   * in it and no tools. Nothing of it is kept; the session's transcript is neither read nor written.
   */
  async suggestTitle(_sessionId: string, request: { model?: ModelRef; text: string; maxTokens?: number }, signal?: AbortSignal): Promise<TitleSuggestion | undefined> {
    if (!request.model) return undefined;
    const [model] = await this.vs.lm.selectChatModels({ vendor: request.model.providerId, id: request.model.modelId });
    if (!model) return undefined;
    const cts = new this.vs.CancellationTokenSource();
    const onAbort = () => cts.cancel();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      if (signal?.aborted) return undefined;
      const response = await model.sendRequest([this.vs.LanguageModelChatMessage.User(request.text)], { justification: request.maxTokens ? 'OpenHub asks the model you selected a side question about this chat.' : 'OpenHub asks the model you selected for a short name for this chat session.' }, cts.token);
      let text = '';
      let reported: ReportedUsage | undefined;
      for await (const part of response.stream) {
        if (part instanceof this.vs.LanguageModelTextPart) text += part.value;
        else if (!(part instanceof this.vs.LanguageModelToolCallPart)) reported = readUsagePart(part) ?? reported;
      }
      if (signal?.aborted) return undefined;
      // Only what the response itself reports is counted: a request this small is not worth an estimate.
      const pricing = this.ctx.config<boolean>('usage.estimateCost', true) ? copilotModelDetails(model).pricing : undefined;
      return { text, usage: reported ? { ...reported.usage, cost: callCost(reported.usage, pricing, reported.credits) } : undefined };
    } finally {
      signal?.removeEventListener('abort', onAbort);
      cts.dispose();
    }
  }

  protected async runTurn(turn: Turn): Promise<void> {
    const { session, input, assistant, signal } = turn;
    if (!input.model) throw new Error('Pick a model first (/model).');
    const [model] = await this.vs.lm.selectChatModels({ vendor: input.model.providerId, id: input.model.modelId });
    if (!model) throw new Error(`Model ${input.model.providerId}/${input.model.modelId} is no longer available.`);

    const wire = ((session.meta.wire as WireMessage[] | undefined) ??= []);
    const resolved = await Promise.all(input.attachments.map(resolveAttachment));
    const text = [input.text, attachmentsAsText(resolved)].filter(Boolean).join('\n\n');
    if (resolved.some((r) => r.image)) assistant.notice('warn', 'Images are not supported by this engine and were skipped.');
    wire.push({ role: 'user', blocks: [{ type: 'text', text }] });

    // Installed skills (listed before the tools, so the `skill` tool is offered when there are some).
    const skills = await this.ctx.skillsPrompt?.(this.cwdOf(turn.session)).catch(() => undefined);
    const mcpTools = await this.mcp.tools().catch(() => [] as McpTool[]);
    const byName = new Map(mcpTools.map((t) => [t.name, t]));
    // The model may ask clarifying questions through a tool of ours, unless it turned out not to take tools.
    const modelKey = `${input.model.providerId}/${input.model.modelId}`;
    let askUser = this.offersAskUser() && !this.noTools.has(modelKey);
    const offered = (): ToolSpec[] => (askUser ? [...mcpTools, ASK_USER_TOOL] : mcpTools);
    const cwd = this.cwdOf(turn.session);
    const system = [DEFAULT_SYSTEM_PROMPT, cwd ? `Workspace folder: ${cwd}` : '', attributionMode(this.ctx.config<string>('git.aiAttribution', 'off')) === 'off' ? ATTRIBUTION_INSTRUCTION : '', skills ?? '', this.ctx.config<string>('systemPrompt', '')].filter(Boolean).join('\n\n');

    const cts = new this.vs.CancellationTokenSource();
    const onAbort = () => cts.cancel();
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
        const messages = this.toLmMessages(system, wire);
        let replyText = '';
        let reported: ReportedUsage | undefined;
        const calls: { id: string; name: string; input: object }[] = [];
        for (;;) {
          let received = false;
          try {
            const tools = offered();
            const response = await model.sendRequest(
              messages,
              {
                justification: 'OpenHub sends your chat messages to the model you selected.',
                tools: tools.length ? tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) : undefined,
              },
              cts.token,
            );
            for await (const part of response.stream) {
              received = true;
              if (part instanceof this.vs.LanguageModelTextPart) {
                replyText += part.value;
                assistant.text(part.value);
              } else if (part instanceof this.vs.LanguageModelToolCallPart) {
                calls.push({ id: part.callId, name: part.name, input: part.input });
              } else {
                reported = readUsagePart(part) ?? reported;
              }
            }
            break;
          } catch (err) {
            // A model that takes no tools fails the request when our question tool is the only one
            // offered: send it again without, and remember that for the model.
            // Consent, quota and "model gone" are about the account, not the tools: those go to the user as they are.
            const code = (err as { code?: string } | null)?.code;
            if (signal.aborted || received || !askUser || mcpTools.length > 0 || code === 'NoPermissions' || code === 'Blocked' || code === 'NotFound') throw err;
            askUser = false;
            this.noTools.add(modelKey);
            this.ctx.log.info(`${modelKey} failed with the question tool offered; trying again without tools (${err instanceof Error ? err.message : String(err)})`);
          }
        }
        const pricing = this.ctx.config<boolean>('usage.estimateCost', true) ? copilotModelDetails(model).pricing : undefined;
        if (reported) {
          // Copilot ends a response with the tokens its provider counted and, when its server says, what the request was billed.
          const { usage, credits } = reported as ReportedUsage;
          this.ctx.log.info(`[vscode-lm] ${modelKey}: usage reported with the response (${usage.input} in, ${usage.cacheRead} cached, ${usage.cacheWrite} cache write, ${usage.output + usage.reasoning} out)${credits !== undefined ? `, billed ${credits} credits` : pricing ? ', priced from the model\'s prices' : ', no price known'}`);
          assistant.addUsage({ ...usage, cost: callCost(usage, pricing, credits) });
          assistant.modelCall(usage.input + usage.cacheRead + usage.cacheWrite + usage.output + usage.reasoning);
        } else {
          // No usage in the response (an older VS Code, or another extension's model): count with the
          // model's own tokenizer. That sees neither the prompt cache nor thinking, so it is an estimate.
          this.ctx.log.info(`[vscode-lm] ${modelKey}: no usage in the response; tokens are estimated with the model's tokenizer`);
          const promptText = wire.map((m) => m.blocks.map((b) => ('text' in b ? b.text : 'args' in b ? b.args : '')).join('\n')).join('\n');
          const outText = [replyText, ...calls.map((c) => JSON.stringify(c.input ?? {}))].filter(Boolean).join('\n');
          const [inTok, outTok] = await Promise.all([model.countTokens(system + '\n' + promptText, cts.token).then(Number, () => 0), model.countTokens(outText || ' ', cts.token).then(Number, () => 0)]);
          const usage = { input: inTok, output: outTok, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
          assistant.addUsage({ ...usage, cost: callCost(usage, pricing), estimated: true });
          assistant.modelCall(inTok + outTok);
        }

        const reply: WireBlock[] = [];
        if (replyText) reply.push({ type: 'text', text: replyText });
        for (const c of calls) reply.push({ type: 'tool_call', id: c.id, name: c.name, args: JSON.stringify(c.input ?? {}) });
        if (reply.length) wire.push({ role: 'assistant', blocks: reply });
        if (calls.length === 0) {
          // The user handed the agent a message while it was answering: answer that too, in this turn.
          if (!this.hasSteering(session.info.id)) return;
          wire.push({ role: 'user', blocks: await steerText(this.landSteering(turn)) });
          assistant.breakText();
          continue;
        }

        const results: WireBlock[] = [];
        for (const call of calls) {
          const tool = byName.get(call.name);
          const asking = askUser && call.name === ASK_USER_TOOL.name;
          const label = asking ? 'Question' : tool ? `${tool.server} › ${tool.tool}` : call.name;
          assistant.tool(call.id, { tool: label, status: 'pending', input: call.input });
          const done = (out: string, isError: boolean) => {
            assistant.tool(call.id, isError ? { status: 'error', error: out } : { status: 'completed', output: out });
            results.push({ type: 'tool_result', id: call.id, name: call.name, text: out, isError });
          };
          if (asking) {
            assistant.tool(call.id, { status: 'running' });
            const answered = await this.runAskUser(session.info.id, call.input, signal);
            if (signal.aborted) return;
            done(answered.text, answered.isError);
            continue;
          }
          if (!tool) {
            done(`Unknown tool "${call.name}".`, true);
            continue;
          }
          // Protected files (`.env`, keys): refused before anyone is asked, unless the user allowed one read.
          const blocked = this.ctx.safety?.blockedArg(session.info.id, call.input, this.cwdOf(session));
          if (blocked) {
            done(blockedMessage(blocked.path), true);
            continue;
          }
          // A dangerous command is asked about even after "Always allow" for its tool.
          const dangerous = !!this.ctx.safety?.requestDanger({ kind: 'mcp' }, call.input, this.cwdOf(session));
          if ((!tool.builtin && !this.allowed.has(tool.name)) || dangerous) {
            const answer = await this.askPermission(session.info.id, { kind: 'mcp', title: `Allow ${label}?`, detail: JSON.stringify(call.input, null, 2), callId: call.id }, signal);
            if (signal.aborted) return;
            if (answer === 'reject') {
              done('The user declined this tool call.', true);
              continue;
            }
            if (answer === 'always' && !dangerous) this.allowed.add(tool.name);
          }
          assistant.tool(call.id, { status: 'running' });
          try {
            const r = await this.mcp.call(tool, call.input, signal, (form) => this.askForm(session.info.id, form, signal), call.id, { engine: 'vscode-lm', sessionId: session.info.id });
            done(r.text, r.isError);
          } catch (err) {
            if (signal.aborted) return;
            done(err instanceof Error ? err.message : String(err), true);
          }
        }
        // A message the user handed over while the tools ran goes with their results.
        const steered = this.hasSteering(session.info.id) ? await steerText(this.landSteering(turn)) : [];
        wire.push({ role: 'user', blocks: [...results, ...steered] });
        assistant.breakText();
      }
      assistant.notice('warn', `Stopped after ${MAX_TOOL_ROUNDS} tool rounds.`);
    } catch (err) {
      const code = (err as { code?: string } | undefined)?.code;
      if (code === 'NoPermissions') throw new Error('VS Code has not been given permission to use this model. Send the message again and accept the consent prompt.', { cause: err });
      if (code === 'Blocked') throw new Error('The request was blocked (quota or content filter).', { cause: err });
      throw err;
    } finally {
      signal.removeEventListener('abort', onAbort);
      cts.dispose();
    }
  }
}

function safeObject(json: string): object {
  try {
    const v = JSON.parse(json || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

/** What the model is given for messages the user handed over while it worked ("Steer now"). Text only: this engine takes no images. */
async function steerText(inputs: PromptInput[]): Promise<WireBlock[]> {
  const out: WireBlock[] = [];
  for (const input of inputs) {
    const resolved = await Promise.all(input.attachments.map(resolveAttachment));
    const text = [input.text, attachmentsAsText(resolved)].filter(Boolean).join('\n\n');
    out.push({ type: 'text', text: `The user sent a new message while you were working:\n${text}` });
  }
  return out;
}
