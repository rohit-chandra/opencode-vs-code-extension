import { useEffect } from 'preact/hooks';
import { RULES_LINE } from '../../../src/shared/commandGuard';
import type { CommandDanger } from '../../../src/shared/commandGuard';
import { blockedFile, blockedVerb } from '../../../src/shared/guard';
import type { GuardAction, GuardStop } from '../../../src/shared/guard';
import { DEFAULT_PROTECTED } from '../../../src/shared/protectedFiles';
import type { ViewState } from '../../../src/shared/protocol';
import { ENGINE_LABELS } from '../../../src/shared/types';
import type { EngineId, PermissionRequest, ToolPart } from '../../../src/shared/types';
import { IconClose, IconInfo, IconShield, IconStop, IconWarn } from '../icons';
import { send, store } from '../store';
import { useStore } from '../hooks';
import { Sheet } from './Panels';
import '../styles/guard.css';

const act = (guard: GuardAction) => send({ type: 'guard', guard });

/** A sentence with one part in bold (the command guard's reasons). */
function Emphasized({ text, emphasis }: { text: string; emphasis?: string }) {
  const at = emphasis ? text.indexOf(emphasis) : -1;
  if (!emphasis || at < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <b>{emphasis}</b>
      {text.slice(at + emphasis.length)}
    </>
  );
}

/* ------------------------------------------------------------- environment */

/** "Started Claude Code without 3 secrets": at the top of the chat once per engine start. */
export function EnvNoticeCard() {
  const s = useStore();
  const notice = s.guard.notices[s.engine];
  if (!notice) return null;
  const engine = ENGINE_LABELS[notice.engine];
  const close = (
    <button type="button" class="icon-btn guard-close" aria-label="Dismiss" title="Dismiss (Options › Environment… shows it again)" onClick={() => act({ action: 'dismissNotice', engine: notice.engine })}>
      <IconClose size={11} />
    </button>
  );
  if (notice.external) {
    return (
      <section class="guard-card env-notice warn" aria-label="Environment">
        <div class="guard-head">
          <IconWarn size={14} />
          <span class="guard-title">{engine}'s environment was not cleaned</span>
          {close}
        </div>
        <p class="guard-text">OpenHub didn't start this opencode server, so it can't remove variables from it. Start it without tokens you don't want the agent to read, or clear "opencodeHub.opencode.serverUrl" to let OpenHub start one.</p>
      </section>
    );
  }
  const n = notice.removed.length;
  return (
    <section class="guard-card env-notice ok" aria-label="Environment">
      <div class="guard-head">
        <IconShield size={14} />
        <span class="guard-title">
          Started {engine} without {n} {n === 1 ? 'secret' : 'secrets'}
        </span>
        {close}
      </div>
      <p class="guard-text">These variables were in your environment. The agent can't read them unless you allow them.</p>
      <ul class="env-list">
        {notice.removed.map((v) => (
          <li key={v.name}>
            <code>{v.name}</code>
            <span class="env-kind">{v.kind}</span>
            <button type="button" class="link-btn env-allow" title={`Start ${engine} with ${v.name} in this project`} onClick={() => act({ action: 'allowEnv', name: v.name })}>
              Allow
            </button>
          </li>
        ))}
      </ul>
      <p class="guard-foot">
        {notice.kept.length > 0 && (
          <>
            Kept:{' '}
            {notice.kept.map((k, i) => (
              <span key={k.name}>
                {i > 0 && ', '}
                <code>{k.name}</code> ({k.reason})
              </span>
            ))}
            .{' '}
          </>
        )}
        Allowing applies to this project.
      </p>
    </section>
  );
}

/** "gh needs GITHUB_TOKEN, which OpenHub kept from the agent." */
export function EnvHintCard() {
  const s = useStore();
  const hint = s.guard.hint;
  if (!hint || hint.sessionId !== s.sessionId || hint.engine !== s.engine) return null;
  return (
    <section class="guard-card env-hint info" aria-label="Missing variable">
      <div class="guard-head">
        <IconInfo size={13} />
        <span class="guard-text strong">
          {hint.cli === hint.name ? 'The command' : hint.cli} needs <code>{hint.name}</code>, which OpenHub kept from the agent.
        </span>
      </div>
      <div class="guard-actions">
        <button type="button" class="btn primary" onClick={() => act({ action: 'allowEnv', name: hint.name })}>
          Allow for this project
        </button>
        <button type="button" class="btn" onClick={() => act({ action: 'dismissHint' })}>
          Not now
        </button>
      </div>
      <p class="guard-foot">Allowing lets the agent read the token too.</p>
    </section>
  );
}

/* ---------------------------------------------------------- protected files */

/** The protected file a step was refused, if that is what the step is. */
export function blockedOf(part: ToolPart): { path: string; short: string } | undefined {
  const g = store.state.guard;
  if (!g.protectedOn) return undefined;
  return blockedFile(part, g.patterns, { cwd: store.state.folder, home: g.home });
}

/** The green line in place of a refused file step, and the card under it. */
export function BlockedStep({ part, short, path }: { part: ToolPart; short: string; path: string }) {
  // Its own subscription: whether one read can be allowed follows the engine and the activity.
  const s = useStore();
  const allowOnce = s.guard.engines[s.engine]?.allowOnce && s.activity === 'idle';
  return (
    <div class="blocked-wrap" data-part={part.id}>
      <div class="step blocked-step" role="note">
        <span class="step-icon" aria-hidden="true">
          <IconShield size={13} />
        </span>
        <span class="blocked-text">
          Blocked: {blockedVerb(part.tool)} {short} (protected file)
        </span>
      </div>
      <section class="guard-card blocked-card ok" aria-label={`Kept ${short} from the agent`}>
        <div class="guard-head">
          <IconShield size={13} />
          <span class="guard-title">Kept {short} from the agent</span>
        </div>
        <p class="guard-text">It's a protected file. The agent was told it can't open it.</p>
        <div class="guard-actions">
          {allowOnce && (
            <button type="button" class="btn" title="Let the agent open this file one time, and tell it so" onClick={() => act({ action: 'allowOnce', path })}>
              Allow once
            </button>
          )}
          <button type="button" class="btn" onClick={() => window.dispatchEvent(new CustomEvent(OPEN_PROTECTED))}>
            Protected files…
          </button>
        </div>
      </section>
    </div>
  );
}

/** Asks the app to open the Protected files panel. */
export const OPEN_PROTECTED = 'openhub-open-protected';

const ENGINE_ORDER: EngineId[] = ['claude-code', 'opencode', 'vscode-lm', 'direct', 'codex'];
const ENGINE_NAMES: Record<EngineId, string> = { 'claude-code': 'Claude Code', opencode: 'opencode', 'vscode-lm': 'Copilot / VS Code', direct: 'Direct BYOK', codex: 'Codex' };
/** How the command guard reaches each engine's commands, said plainly in the panel. */
const GUARD_BY_ENGINE: Record<EngineId, { level: 'blocked' | 'partly'; word: string; note: string }> = {
  'claude-code': { level: 'blocked', word: 'Asks first', note: 'Unless your Claude settings allow Bash: then it is stopped as it starts' },
  opencode: { level: 'partly', word: 'Asks first if opencode asks', note: "opencode runs commands without asking by default; set its bash permission to ask so the guard sees them" },
  'vscode-lm': { level: 'blocked', word: 'Asks first', note: 'MCP tools that run commands' },
  direct: { level: 'blocked', word: 'Asks first', note: 'MCP tools that run commands' },
  codex: { level: 'partly', word: 'Stops', note: 'Codex runs commands without asking; a dangerous one stops the reply, and may already have run' },
};
const LEVEL_WORDS = { blocked: 'Blocked', partly: 'Partly', none: "Can't block" } as const;

/** `/` › Options › Protected files. */
export function ProtectedPanel({ s, onClose }: { s: ViewState; onClose: () => void }) {
  const g = s.guard;
  const remove = (p: string) => act({ action: 'setPatterns', patterns: g.patterns.filter((x) => x !== p) });
  const isDefault = g.patterns.length === DEFAULT_PROTECTED.length && g.patterns.every((p, i) => p === DEFAULT_PROTECTED[i]);
  return (
    <Sheet title="Protected files" onClose={onClose}>
      <label class="check-row protected-switch">
        <input type="checkbox" checked={g.protectedOn} onChange={(e) => act({ action: 'setProtected', on: e.currentTarget.checked })} />
        <span>Agents can't open these files</span>
      </label>
      <ul class={`pattern-list ${g.protectedOn ? '' : 'off'}`} aria-label="Protected files">
        {g.patterns.map((p) => (
          <li key={p}>
            <code>{p}</code>
            <button type="button" class="icon-btn" aria-label={`Remove ${p}`} title={`Remove ${p}`} onClick={() => remove(p)}>
              <IconClose size={10} />
            </button>
          </li>
        ))}
        {g.patterns.length === 0 && <li class="pattern-empty">No files are protected.</li>}
      </ul>
      <div class="guard-actions">
        <button type="button" class="btn" onClick={() => act({ action: 'addPattern' })}>
          Add pattern…
        </button>
        <button type="button" class="btn" disabled={isDefault} onClick={() => act({ action: 'resetPatterns' })}>
          Reset to defaults
        </button>
      </div>
      <h3 class="guard-section">By engine</h3>
      <ul class="engine-protection">
        {ENGINE_ORDER.map((e) => {
          const p = g.engines[e];
          return (
            <li key={e} data-engine={e}>
              <span class={`engine-dot e-${e}`} aria-hidden="true" />
              <div>
                <div>
                  {ENGINE_NAMES[e]} · <span class={`level ${p.level}`}>{LEVEL_WORDS[p.level]}</span>
                </div>
                <div class="row-sub">{p.note}</div>
              </div>
            </li>
          );
        })}
      </ul>
      <h3 class="guard-section">Command guard {g.guardOn ? '' : '(off)'}</h3>
      <ul class="engine-protection guard-engines">
        {ENGINE_ORDER.map((e) => (
          <li key={e} data-engine={e}>
            <span class={`engine-dot e-${e}`} aria-hidden="true" />
            <div>
              <div>
                {ENGINE_NAMES[e]} · <span class={`level ${GUARD_BY_ENGINE[e].level}`}>{GUARD_BY_ENGINE[e].word}</span>
              </div>
              <div class="row-sub">{GUARD_BY_ENGINE[e].note}</div>
            </div>
          </li>
        ))}
      </ul>
      <p class="guard-caveat">
        <IconWarn size={12} /> A shell command like <code>cat .env</code> can still read a file. {g.guardOn ? 'The command guard warns about those, but can\'t catch every way.' : 'The command guard is off ("opencodeHub.commandGuard.enabled"), so nothing warns about those.'}
      </p>
    </Sheet>
  );
}

/* ------------------------------------------------------------ command guard */

/** The red card for a permission request whose command the guard flagged (board 3). Deny first, no "Always allow". */
export function DangerCard({ request: p, danger, onAnswer }: { request: PermissionRequest; danger: CommandDanger; onAnswer: (e: MouseEvent, reply: 'once' | 'reject') => void }) {
  const tool = /^bash$/i.test(p.kind) ? 'Bash' : p.kind === 'mcp' ? 'MCP tool' : p.kind;
  return (
    <div class="request danger-card" role="alertdialog" aria-label="Dangerous command">
      <div class="danger-head">
        <IconWarn size={14} />
        <span class="danger-title">Dangerous command</span>
        <span class="danger-tool">{tool}</span>
      </div>
      {p.detail && <pre class="danger-command">{commandText(p)}</pre>}
      <div class="danger-reason">
        <Emphasized text={danger.reason} emphasis={danger.emphasis} />
      </div>
      <div class="request-actions danger-actions">
        <button type="button" class="btn deny" title="Deny (Alt+3)" onClick={(e) => onAnswer(e, 'reject')}>
          Deny
        </button>
        <button type="button" class="btn danger-allow" onClick={(e) => onAnswer(e, 'once')}>
          Allow once
        </button>
        <span class="danger-note">No “always” for this one</span>
      </div>
      <div class="danger-rules">
        {RULES_LINE} ·{' '}
        <button type="button" class="link-btn" onClick={() => act({ action: 'openSettings', query: 'opencodeHub.commandGuard' })}>
          Edit in settings
        </button>
      </div>
    </div>
  );
}

function commandText(p: PermissionRequest): string {
  if (p.kind !== 'mcp' || !p.detail) return p.detail ?? '';
  try {
    const o = JSON.parse(p.detail) as Record<string, unknown>;
    const c = o.command ?? o.cmd ?? o.script;
    return typeof c === 'string' ? c : Array.isArray(c) ? c.join(' ') : p.detail;
  } catch {
    return p.detail;
  }
}

/** "Reply stopped: dangerous command" (board 3b), and Codex's one-time explanation. */
export function GuardStopCards() {
  const s = useStore();
  const stop = s.guard.stops.find((x) => x.sessionId === s.sessionId && x.engine === s.engine);
  const codexInfo = s.engine === 'codex' && !!s.sessionId && !s.guard.codexInfoSeen.includes(s.sessionId);
  return (
    <>
      {stop && <StopCard stop={stop} busy={s.activity !== 'idle'} />}
      {codexInfo && <CodexInfo sessionId={s.sessionId!} sandbox={s.guard.codexSandbox} />}
    </>
  );
}

function StopCard({ stop, busy }: { stop: GuardStop; busy: boolean }) {
  const codex = stop.engine === 'codex';
  return (
    <section class="guard-card stop-card bad" role="alert" aria-label="Reply stopped: dangerous command">
      <div class="guard-head">
        <IconStop size={13} />
        <span class="guard-title">Reply stopped: dangerous command</span>
      </div>
      <pre class="danger-command">{stop.command}</pre>
      <p class="guard-text">
        {codex ? 'Codex runs commands without asking OpenHub' : 'Claude Code ran this without asking OpenHub (your Claude settings allow it)'}, so this was stopped as it started. <b>It may already have run.</b> <Emphasized text={stop.reason} emphasis={undefined} />
      </p>
      {!stop.settled ? (
        <div class="guard-actions">
          <button type="button" class="btn deny" onClick={() => act({ action: 'stopChoice', sessionId: stop.sessionId, choice: 'stopped' })}>
            Leave stopped
          </button>
          <button type="button" class="btn" disabled={busy} title="Send a short message asking it to go on; the command is let through this once" onClick={() => act({ action: 'stopChoice', sessionId: stop.sessionId, choice: 'continued' })}>
            Let it continue
          </button>
        </div>
      ) : (
        <p class="guard-foot">{stop.settled === 'continued' ? 'You let it continue.' : 'Left stopped.'}</p>
      )}
    </section>
  );
}

function CodexInfo({ sessionId, sandbox }: { sessionId: string; sandbox: string }) {
  const full = sandbox === 'danger-full-access';
  useEffect(() => () => act({ action: 'codexInfoSeen', sessionId }), [sessionId]);
  return (
    <section class={`guard-card codex-info ${full ? 'warn' : 'info'}`} aria-label="Command guard with Codex">
      <div class="guard-head">
        {full ? <IconWarn size={13} /> : <IconInfo size={13} />}
        <span class="guard-text">
          With Codex the guard can only <b>stop</b>, not <b>ask first</b>.{' '}
          {full ? (
            <>
              Its sandbox is set to “danger-full-access”, so it can touch files outside the project.{' '}
              <button type="button" class="link-btn" onClick={() => act({ action: 'openSettings', query: 'opencodeHub.codex.sandbox' })}>
                Change it
              </button>
            </>
          ) : (
            <>Keep its sandbox on “workspace-write” (the default) so it cannot touch files outside the project.</>
          )}
        </span>
      </div>
    </section>
  );
}
