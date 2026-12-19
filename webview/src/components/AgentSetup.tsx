import { useEffect, useMemo, useState } from 'preact/hooks';
import type { ViewState } from '../../../src/shared/protocol';
import { ENGINE_SKILLS, ROLES, SCOPE_LABELS, TOKEN_SAVERS, TOKEN_SAVING_GROUP, byCategory, costLine, kTokens, pills, scopeFolder, selectionCost, shortLicence, withRequires } from '../../../src/shared/agentSetup';
import type { AgentSetupAction, AgentSetupView, CatalogEntry, EngineReach, InstalledItem, SetupScope } from '../../../src/shared/agentSetup';
import { engineBrand } from '../../../src/shared/providerColors';
import { ENGINE_LABELS } from '../../../src/shared/types';
import type { EngineId } from '../../../src/shared/types';
import { IconCheck, IconSpark, IconWarn } from '../icons';
import { send } from '../store';
import { NewTag, seenFeature } from './NewTag';
import { OPEN_PROTECTED } from './Guard';
import { Sheet } from './Panels';
import '../styles/agentSetup.css';

const act = (action: AgentSetupAction) => send({ type: 'agentSetup', action });

/** Open the sheet: the setup view, or Manage once something is installed. Clears the NEW tag. */
export function openAgentSetup(s: ViewState, view?: 'setup' | 'manage'): void {
  seenFeature('agentSetup', s.newFeatures);
  act({ kind: 'open', view: view ?? (s.agentSetup.installed.length ? 'manage' : 'setup') });
}

/* ------------------------------------------------------------ welcome line */

/** The welcome screen's offer, until the user answers it (same pattern as dictation's). */
export function AgentSetupOffer({ s }: { s: ViewState }) {
  if (!s.agentSetup.offer) return null;
  return (
    <div class="dict-offer as-offer" role="region" aria-label="Set up your agents">
      <div class="dict-offer-title">
        <IconSpark size={13} />
        <span>Set up your agents</span>
        <span class="dict-optional">optional</span>
        <NewTag id="agentSetup" />
      </div>
      <p>Skills and MCP servers for opencode, Claude Code, Codex and Copilot, from a checked list. Nothing is installed unless you choose.</p>
      <div class="dict-offer-actions">
        <button type="button" class="btn small primary" onClick={() => openAgentSetup(s, 'setup')}>
          Choose…
        </button>
        <button type="button" class="btn small quiet" title="Ask again in a week" onClick={() => act({ kind: 'offer', answer: 'later' })}>
          Not now
        </button>
        <button type="button" class="btn small quiet" title="The / menu still has it under Customize" onClick={() => act({ kind: 'offer', answer: 'never' })}>
          Don’t show again
        </button>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ pieces */

function Engines({ list, extra }: { list: EngineId[]; extra?: preact.ComponentChildren }) {
  return (
    <div class="as-engines">
      {list.map((e) => (
        <span key={e} style={{ '--c': engineBrand(e).color }}>
          {ENGINE_LABELS[e]}
        </span>
      ))}
      {extra}
    </div>
  );
}

function Pills({ e }: { e: CatalogEntry }) {
  return (
    <>
      {pills(e).map((p) => (
        <span key={p.label} class={`as-pill ${p.tone ?? ''}`} title={p.title}>
          {p.label}
        </span>
      ))}
    </>
  );
}

function Item({ e, on, toggle, details, inputs, setInput, installed }: { e: CatalogEntry; on: boolean; toggle: () => void; details: () => void; inputs?: Record<string, string>; setInput: (id: string, value: string) => void; installed?: boolean }) {
  return (
    <div class="as-item" data-entry={e.id}>
      <button type="button" role="checkbox" aria-checked={on} class={`as-box ${on ? 'on' : ''}`} aria-label={`${on ? 'Untick' : 'Tick'} ${e.name}`} onClick={toggle}>
        {on && <IconCheck size={10} />}
      </button>
      <div class="as-item-main">
        <div class="as-item-name">
          <button type="button" class="as-name-btn" title="Details" onClick={details}>
            {e.name}
          </button>
          <span class="as-pub"> · {e.publisher}</span>
          {installed && <span class="as-installed"> · installed</span>}
        </div>
        <div class="as-sub">
          {e.description}
          {e.evidence && <span class="as-ok"> {e.evidence}</span>}
        </div>
        <div class="as-meta">
          <Pills e={e} />
          <span>{shortLicence(e.licence)}</span>
          <span class="as-cost">{costLine(e)}</span>
        </div>
        {on &&
          e.mcp?.inputs?.map((i) => (
            <label key={i.id} class="as-input">
              <span>{i.label}</span>
              <input type="text" value={inputs?.[i.id] ?? ''} placeholder={i.placeholder} onInput={(ev) => setInput(i.id, (ev.target as HTMLInputElement).value)} />
            </label>
          ))}
      </div>
    </div>
  );
}

function Group({ title, note, children }: { title: string; note?: string; children: preact.ComponentChildren }) {
  return (
    <section class="as-section">
      <div class="as-group">
        {title}
        {note && <span class="as-count">· {note}</span>}
      </div>
      {children}
    </section>
  );
}

function SafetyCard({ s }: { s: ViewState }) {
  const g = s.guard;
  const parts = [
    { on: g.protectedOn, label: 'Protected files' },
    { on: true, label: 'secret check' },
    { on: g.guardOn, label: 'command guard' },
    { on: g.envClean, label: 'a cleaned environment' },
  ];
  const off = parts.filter((p) => !p.on);
  return (
    <div class="as-card">
      <div class="as-row">
        <b>Safety in OpenHub</b>
        <span class="spacer" />
        <span class={off.length ? 'as-warn' : 'as-ok'}>{off.length ? 'Partly off' : 'On'}</span>
      </div>
      <div class="as-sub">
        {parts.map((p) => p.label).join(', ').replace(/, ([^,]*)$/, ' and $1')} keep secrets away from agents. Skills below add advice; these are the actual barrier.
        {off.length > 0 && ` Off now: ${off.map((p) => p.label).join(', ')}.`}{' '}
        <button type="button" class="link-btn" onClick={() => window.dispatchEvent(new CustomEvent(OPEN_PROTECTED))}>
          Protected files
        </button>
      </div>
    </div>
  );
}

/* --------------------------------------------------------------- the sheet */

type View = 'setup' | 'details' | 'manage' | 'review' | 'request';

export function AgentSetupSheet({ s, onClose }: { s: ViewState; onClose: () => void }) {
  const a = s.agentSetup;
  const catalog = a.catalog ?? [];
  const by = useMemo(() => new Map(catalog.map((e) => [e.id, e])), [catalog]);
  const [view, setView] = useState<View>(a.open?.view ?? 'setup');
  const [back, setBack] = useState<View>('setup');
  const [detail, setDetail] = useState<string>();
  const [roles, setRoles] = useState<string[]>([]);
  const [picked, setPicked] = useState<Set<string>>(() => new Set(TOKEN_SAVERS));
  const [scope, setScope] = useState<SetupScope>(a.scope);
  const [inputs, setInputs] = useState<Record<string, Record<string, string>>>({});
  const [query, setQuery] = useState('');
  const [hideRun, setHideRun] = useState(false);

  useEffect(() => {
    if (a.open) setView(a.open.view);
  }, [a.open?.nonce]);
  useEffect(() => {
    if (!a.catalog) act({ kind: 'open', view: a.open?.view ?? 'setup' });
  }, []);
  useEffect(() => setHideRun(false), [a.run?.rows.length, a.run?.done]);

  const installedIds = new Set(a.installed.filter((i) => i.scope === scope || i.kind === 'mcp').map((i) => i.id));
  const selection = withRequires([...picked], catalog).filter((id) => !installedIds.has(id));
  const chosen = selection.map((id) => by.get(id)).filter((e): e is CatalogEntry => !!e);
  const cost = selectionCost(chosen);
  const missingInput = chosen.find((e) => e.mcp?.inputs?.some((i) => !(inputs[e.id]?.[i.id] ?? '').trim()));

  const toggle = (id: string) =>
    setPicked((p) => {
      const n = new Set(p);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const toggleRole = (id: string) => {
    const role = ROLES.find((r) => r.id === id);
    if (!role) return;
    const on = !roles.includes(id);
    const next = on ? [...roles, id] : roles.filter((r) => r !== id);
    setRoles(next);
    setPicked((p) => {
      const n = new Set(p);
      if (on) role.picks.forEach((x) => n.add(x));
      else {
        const kept = new Set(ROLES.filter((r) => next.includes(r.id)).flatMap((r) => r.picks));
        role.picks.forEach((x) => !kept.has(x) && !TOKEN_SAVERS.includes(x) && n.delete(x));
      }
      return n;
    });
  };
  const showDetail = (id: string) => (setBack(view === 'details' ? back : view), setDetail(id), setView('details'));
  const install = (ids = selection, accept?: string[]) => {
    if (!ids.length) return;
    setHideRun(false);
    act({ kind: 'install', ids, scope, inputs, acceptFindings: accept });
  };

  const run = a.run && !hideRun ? a.run : undefined;
  if (run) return <RunView s={s} onClose={onClose} onHide={() => (setHideRun(true), setView('manage'))} onRetry={(ids, accept) => install(ids, accept)} />;

  const rowFor = (e: CatalogEntry) => <Item key={e.id} e={e} on={picked.has(e.id) || selection.includes(e.id)} toggle={() => toggle(e.id)} details={() => showDetail(e.id)} inputs={inputs[e.id]} setInput={(k, v) => setInputs((x) => ({ ...x, [e.id]: { ...x[e.id], [k]: v } }))} installed={installedIds.has(e.id)} />;

  if (view === 'details' && detail && by.get(detail)) return <DetailsView s={s} e={by.get(detail)!} on={picked.has(detail)} toggle={() => toggle(detail)} onBack={() => setView(back)} onClose={onClose} />;
  if (view === 'manage') return <ManageView s={s} onClose={onClose} onAdd={() => setView('setup')} onRequest={() => (setBack('manage'), setView('request'))} />;
  if (view === 'request') return <RequestView onBack={() => setView(back)} onClose={onClose} />;
  if (view === 'review')
    return (
      <Sheet title="Read before you install" onClose={onClose} onBack={() => setView('setup')}>
        <p class="sheet-lede">Each skill's SKILL.md at the pinned commit. MCP servers link to their repository.</p>
        {chosen.map((e) => (
          <div key={e.id} class="as-item">
            <div class="as-item-main">
              <div class="as-row">
                <span class="as-item-name">{e.name}</span>
                <span class="as-pub">· {e.publisher}</span>
                <span class="spacer" />
                <button type="button" class="btn small" onClick={() => act({ kind: 'readSkill', id: e.id })}>
                  {e.kind === 'skill' ? 'Read SKILL.md' : 'Open'}
                </button>
              </div>
              {e.note && <div class="as-sub">{e.note}</div>}
            </div>
          </div>
        ))}
        <Footer count={chosen.length} cost={cost} disabled={!chosen.length || !!missingInput} missing={missingInput?.name} onInstall={() => install()} onSkip={onClose} />
      </Sheet>
    );

  const q = query.trim().toLowerCase();
  const match = (e: CatalogEntry) => !q || `${e.name} ${e.publisher} ${e.description} ${e.category}`.toLowerCase().includes(q);
  const saving = TOKEN_SAVING_GROUP.map((id) => by.get(id)).filter((e): e is CatalogEntry => !!e && match(e));
  const rolePicks = [...new Set(ROLES.filter((r) => roles.includes(r.id)).flatMap((r) => r.picks))].filter((id) => !TOKEN_SAVING_GROUP.includes(id)).map((id) => by.get(id)).filter((e): e is CatalogEntry => !!e && match(e));
  const shown = new Set([...saving, ...rolePicks].map((e) => e.id));
  const rest = byCategory(catalog.filter((e) => !shown.has(e.id) && match(e)));
  const roleNames = ROLES.filter((r) => roles.includes(r.id)).map((r) => r.label);

  return (
    <Sheet title="Set up your agents" onClose={onClose} actions={a.installed.length ? <button type="button" class="btn small quiet" onClick={() => setView('manage')}>Manage</button> : undefined}>
      <div class="as-sheet">
        <p class="sheet-lede">Optional. Pick skills and MCP servers for your agents. One install works in opencode, Claude Code, Codex, Copilot and your own endpoint. Nothing is installed unless you choose.</p>
        <div class="as-h">I work as</div>
        <div class="as-chips" role="group" aria-label="I work as">
          {ROLES.map((r) => (
            <button type="button" key={r.id} class={`as-chip ${roles.includes(r.id) ? 'on' : ''}`} aria-pressed={roles.includes(r.id)} onClick={() => toggleRole(r.id)}>
              {r.label}
            </button>
          ))}
        </div>
        <div class="as-row as-scope">
          <span class="as-sub">Install for</span>
          <span class="spacer" />
          <div class="segmented" role="radiogroup" aria-label="Install for">
            {(['user', 'project'] as const).map((sc) => (
              <button type="button" role="radio" key={sc} aria-checked={scope === sc} class={scope === sc ? 'on' : ''} disabled={sc === 'project' && !a.hasProject} title={sc === 'user' ? '~/.agents/skills: every project on this computer' : a.hasProject ? '.agents/skills in this folder' : 'Open a folder first'} onClick={() => setScope(sc)}>
                {SCOPE_LABELS[sc]}
              </button>
            ))}
          </div>
        </div>
        <SafetyCard s={s} />
        <input class="as-search" type="search" placeholder="Search the catalog" aria-label="Search the catalog" value={query} onInput={(e) => setQuery((e.target as HTMLInputElement).value)} />
        {saving.length > 0 && <Group title="Token saving" note="recommended for everyone">{saving.map(rowFor)}</Group>}
        {rolePicks.length > 0 && <Group title={`Picked for ${roleNames.join(', ')}`} note={String(rolePicks.length)}>{rolePicks.map(rowFor)}</Group>}
        {rest.map((g) => (
          <Group key={g.id} title={g.label} note={String(g.entries.length)}>
            {g.entries.map(rowFor)}
          </Group>
        ))}
        {!catalog.length && <p class="sheet-lede">Loading the catalog…</p>}
        <p class="as-caveat">
          Missing something?{' '}
          <button type="button" class="link-btn" onClick={() => (setBack('setup'), setView('request'))}>
            Request a skill or MCP server
          </button>
        </p>
        <Footer count={chosen.length} cost={cost} disabled={!chosen.length || !!missingInput} missing={missingInput?.name} onInstall={() => install()} onSkip={onClose} onReview={() => setView('review')} />
      </div>
    </Sheet>
  );
}

function Footer({ count, cost, disabled, missing, onInstall, onSkip, onReview }: { count: number; cost: ReturnType<typeof selectionCost>; disabled: boolean; missing?: string; onInstall: () => void; onSkip: () => void; onReview?: () => void }) {
  return (
    <div class="as-footer">
      <div class="as-row as-wrap">
        <b>{count} selected</b>
        <span class="spacer" />
        <span class="as-sub">
          ~{kTokens(cost.always)} tokens in every session · up to {kTokens(cost.whenUsed)} when used
          {cost.unknownServers > 0 && ` · ${cost.unknownServers === 1 ? '1 server' : `${cost.unknownServers} servers`} measured when added`}
        </span>
      </div>
      {missing && <div class="as-sub as-warn">Fill in what {missing} needs first.</div>}
      <div class="as-actions">
        <button type="button" class="btn primary" disabled={disabled} onClick={onInstall}>
          Install selected
        </button>
        <button type="button" class="btn quiet" onClick={onSkip}>
          Skip
        </button>
        <span class="spacer" />
        {onReview && (
          <button type="button" class="link-btn" disabled={!count} onClick={onReview}>
            Read every SKILL.md first
          </button>
        )}
      </div>
    </div>
  );
}

/* ----------------------------------------------------------------- details */

const NEED_TOOL: [RegExp, string[]][] = [
  [/^node/, ['node']],
  [/^git$/, ['git']],
  [/^python/, ['python3', 'python']],
  [/\buv\b/, ['uv']],
  [/^gh\b/, ['gh']],
  [/databricks CLI/i, ['databricks']],
  [/ggshield/, ['ggshield']],
  [/LibreOffice/, ['soffice']],
  [/pandoc/, ['pandoc']],
];

function needState(need: string, tools: Record<string, boolean>): boolean | undefined {
  const hit = NEED_TOOL.find(([re]) => re.test(need));
  if (!hit) return undefined;
  return hit[1].some((t) => tools[t]);
}

function worksIn(e: CatalogEntry, engines: EngineReach[]): { engine: EngineId; text: string }[] {
  return engines.map((x) => {
    if (e.kind === 'mcp') return { engine: x.engine, text: x.engine === 'direct' || x.engine === 'vscode-lm' ? 'through OpenHub' : 'added to its configuration' };
    if (e.install === 'databricks-cli') return { engine: x.engine, text: x.engine === 'direct' || x.engine === 'vscode-lm' ? 'loaded by OpenHub' : 'written by the Databricks CLI' };
    return { engine: x.engine, text: (e.flags?.includes('subAgents') && (x.engine === 'direct' || x.engine === 'vscode-lm') ? 'no sub-agents: partly' : ENGINE_SKILLS[x.engine]) + (x.found ? '' : ' · not installed') };
  });
}

function DetailsView({ s, e, on, toggle, onBack, onClose }: { s: ViewState; e: CatalogEntry; on: boolean; toggle: () => void; onBack: () => void; onClose: () => void }) {
  const a = s.agentSetup;
  const src = e.source;
  const sizeKb = src.bytes ? (src.bytes > 1024 * 1024 ? `${(src.bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(src.bytes / 1024))} KB`) : undefined;
  const engines = a.engines.length ? a.engines : (['opencode', 'claude-code', 'codex', 'vscode-lm', 'direct'] as EngineId[]).map((engine) => ({ engine, found: true }));
  return (
    <Sheet title={`${e.publisher} ${e.name}`} onClose={onClose} onBack={onBack}>
      <div class="as-meta">
        <Pills e={e} />
      </div>
      <p class="as-desc">{e.description}.</p>
      {e.evidence && <div class="as-sub as-ok">{e.evidence}</div>}
      {e.note && (
        <div class="as-findings">
          <b>Before you add it</b>
          <br />
          {e.note}
        </div>
      )}
      <div class="as-h">Source</div>
      <dl class="as-dl">
        <dt>Publisher</dt>
        <dd>{e.publisher}</dd>
        {src.repo && (
          <>
            <dt>Repository</dt>
            <dd>
              <code>{src.repo}</code>
            </dd>
          </>
        )}
        {src.path && (
          <>
            <dt>Folder</dt>
            <dd>
              <code>{src.path}</code>
            </dd>
          </>
        )}
        <dt>Licence</dt>
        <dd>{e.licence}</dd>
        {src.commit && (
          <>
            <dt>Pinned to</dt>
            <dd>
              {src.date} · <code>{src.commit.slice(0, 7)}</code>
            </dd>
          </>
        )}
      </dl>
      {e.mcp && (
        <>
          <div class="as-h">How it is added</div>
          <div class="as-sub">
            <code>{e.mcp.transport === 'http' ? e.mcp.url : [e.mcp.command, ...(e.mcp.args ?? [])].join(' ')}</code>
            {e.mcp.headers && Object.entries(e.mcp.headers).map(([k, v]) => <div key={k}>Header {k}: {v}</div>)}
            <div>For all your projects, in every engine you have. {e.mcp.signIn === 'oauth' ? 'Each engine signs in on first use.' : e.mcp.signIn === 'env' ? `Reads ${e.mcp.envVars?.join(', ')} from your environment; OpenHub never stores it.` : 'No sign-in needed.'}</div>
          </div>
        </>
      )}
      {(e.needs?.length ?? 0) > 0 && (
        <>
          <div class="as-h">What it needs</div>
          <ul class="as-needs">
            {e.needs!.map((n) => {
              const st = needState(n, a.tools);
              return (
                <li key={n}>
                  {n}
                  {st === true && <span class="as-ok"> · found</span>}
                  {st === false && <span class="as-warn"> · not found</span>}
                </li>
              );
            })}
          </ul>
        </>
      )}
      {e.kind === 'skill' && !e.install && (
        <>
          <div class="as-h">Files</div>
          <div class="as-sub">
            {src.files} {src.files === 1 ? 'file' : 'files'}
            {sizeKb ? `, ${sizeKb}` : ''}, licence files included. Copied into {scopeFolder('user')} (or .agents/skills for this project). OpenHub runs nothing on install.
          </div>
          <div class="as-h">Checks on install</div>
          <div class="as-sub">
            Matches the pinned checksum · secret check over every file · command guard over its scripts and shell examples.{' '}
            {src.findings ? `${src.findings === 1 ? '1 line is' : `${src.findings} lines are`} flagged in this version; a maintainer read ${src.findings === 1 ? 'it' : 'them'} when it was pinned (they are usually examples in its reference files). Anything more holds it back for you to read.` : 'Nothing is flagged in this version; anything found at install holds it back for you to read.'}
          </div>
        </>
      )}
      <div class="as-h">Context cost</div>
      <div class="as-sub">{e.kind === 'mcp' ? (e.mcp?.tokens ? `About ${kTokens(e.mcp.tokens)} tokens in every session (${e.mcp.tools} tools).` : e.mcp?.costNote ? `${e.mcp.costNote}.` : 'Every tool it offers is sent to the model in every session. OpenHub counts them once it is added.') : `About 100 tokens in every session (its name and description). About ${kTokens(e.tokens ?? 0)} when an agent uses it.`}</div>
      <div class="as-h">Works in</div>
      <ul class="as-works">
        {worksIn(e, engines).map((w) => (
          <li key={w.engine} style={{ '--c': engineBrand(w.engine).color }}>
            <span>{ENGINE_LABELS[w.engine]}</span> · {w.text}
          </li>
        ))}
      </ul>
      <div class="as-actions">
        <button type="button" class="btn primary" onClick={toggle}>
          {on ? 'Remove from selection' : 'Add to selection'}
        </button>
        <button type="button" class="btn" onClick={() => act({ kind: 'readSkill', id: e.id })}>
          {e.kind === 'skill' ? 'Read SKILL.md' : 'Open on GitHub'}
        </button>
      </div>
    </Sheet>
  );
}

/* ----------------------------------------------------- progress and result */

function RunView({ s, onClose, onHide, onRetry }: { s: ViewState; onClose: () => void; onHide: () => void; onRetry: (ids: string[], accept: string[]) => void }) {
  const run = s.agentSetup.run!;
  const done = run.rows.filter((r) => r.state !== 'waiting' && r.state !== 'running').length;
  const r = run.result;
  if (!run.done || !r)
    return (
      <Sheet title="Setting up your agents" onClose={onClose}>
        <p class="sheet-lede">
          Installing {run.rows.length} for {run.scope === 'user' ? 'all your projects' : 'this project'}. You can keep chatting; this panel can close.
        </p>
        <div class="as-bar" role="progressbar" aria-valuemin={0} aria-valuemax={run.rows.length} aria-valuenow={done}>
          <span style={{ width: `${Math.round((done / Math.max(1, run.rows.length)) * 100)}%` }} />
        </div>
        <Rows s={s} />
      </Sheet>
    );
  const held = [...new Set((run.findings ?? []).map((f) => f.id))];
  return (
    <Sheet title={r.failed && !r.skills && !r.servers ? 'Nothing was installed' : 'Your agents are set up'} onClose={onClose}>
      <div class={`as-card ${r.skills + r.servers ? 'good' : ''}`}>
        <div class="as-card-title">
          {r.skills + r.servers > 0 ? <IconCheck size={13} /> : <IconWarn size={13} />}
          {[r.skills ? `${r.skills === 1 ? '1 skill' : `${r.skills} skills`}` : '', r.servers ? `${r.servers === 1 ? '1 MCP server' : `${r.servers} MCP servers`}` : ''].filter(Boolean).join(' and ') || 'Nothing'} installed
          {r.failed > 0 && <span class="as-warn"> · {r.failed} not</span>}
        </div>
        <div class="as-sub">
          Skills in <code>{r.folder}</code>, for {run.scope === 'user' ? 'all your projects' : 'this project'}. MCP servers for all projects. New sessions pick them up.
        </div>
      </div>
      <Rows s={s} />
      <div class="as-h">Your engines</div>
      <ul class="as-works">
        {r.engines.map((x) => (
          <li key={x.engine} style={{ '--c': engineBrand(x.engine).color }}>
            <span>{ENGINE_LABELS[x.engine]}</span> · <span class={x.text.startsWith('not set up') ? 'as-muted' : 'as-ok'}>{x.text}</span>
          </li>
        ))}
      </ul>
      {r.needs.length > 0 && <div class="as-h">Needs you</div>}
      {r.needs.map((n) => (
        <div key={n.id} class="as-card">
          <div class="as-row">
            <b>{n.title}</b>
          </div>
          <div class="as-sub">{n.text}</div>
          {n.id === 'findings' && (
            <ul class="as-findings-list">
              {(run.findings ?? []).slice(0, 12).map((f, i) => (
                <li key={i}>
                  <b>{f.id}</b> <code>{f.file}:{f.line}</code> {f.what}
                </li>
              ))}
            </ul>
          )}
          <div class="as-actions">
            {n.id === 'findings' && (
              <button type="button" class="btn small" onClick={() => onRetry(held, held)}>
                Install anyway
              </button>
            )}
            {n.command && (
              <button type="button" class="btn small" onClick={() => act({ kind: 'runCommand', id: n.id })}>
                Run in terminal
              </button>
            )}
            {n.link && (
              <button type="button" class="btn small" onClick={() => act({ kind: 'runCommand', id: n.id })}>
                Open instructions
              </button>
            )}
          </div>
        </div>
      ))}
      <div class="as-actions">
        <button type="button" class="btn primary" onClick={() => (act({ kind: 'dismissRun' }), onClose())}>
          Done
        </button>
        <span class="spacer" />
        <button type="button" class="link-btn" onClick={() => (act({ kind: 'dismissRun' }), onHide())}>
          Manage skills and MCP
        </button>
      </div>
    </Sheet>
  );
}

function Rows({ s }: { s: ViewState }) {
  return (
    <div class="as-rows">
      {s.agentSetup.run!.rows.map((r) => (
        <div key={r.id} class={`as-progress ${r.state}`} data-row={r.id}>
          {r.state === 'running' ? <span class="as-spin" aria-label="Working" /> : r.state === 'done' ? <span class="as-ok">✓</span> : r.state === 'waiting' ? <span class="as-muted">·</span> : <span class="as-warn">!</span>}
          <span class="as-progress-name">{r.name}</span>
          <span class="as-sub">{r.note}</span>
        </div>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------------ manage */

function ManageView({ s, onClose, onAdd, onRequest }: { s: ViewState; onClose: () => void; onAdd: () => void; onRequest: () => void }) {
  const a: AgentSetupView = s.agentSetup;
  useEffect(() => act({ kind: 'refresh' }), []);
  const engineList = (i: InstalledItem) => i.engines;
  return (
    <Sheet title="Skills and MCP servers" onClose={onClose}>
      <div class="as-row">
        <div class="segmented as-tabs" role="tablist">
          <button type="button" role="tab" aria-selected="true" class="on">
            Installed · {a.installed.length}
          </button>
          <button type="button" role="tab" aria-selected="false" onClick={onAdd}>
            Add more
          </button>
        </div>
        <span class="spacer" />
        <button type="button" class="link-btn" onClick={() => act({ kind: 'openFolder', scope: 'user' })}>
          Open folder
        </button>
      </div>
      <div class="as-group">
        From OpenHub<span class="as-count">· {a.installed.length}</span>
      </div>
      {!a.installed.length && <p class="sheet-lede">Nothing installed by OpenHub yet.</p>}
      {a.installed.map((i) => (
        <div class="as-item" key={`${i.id}-${i.scope}`} data-installed={i.id}>
          <div class="as-item-main">
            <div class="as-row as-wrap">
              <span class="as-item-name">{i.name}</span>
              <span class="as-pub">
                · {i.publisher}
                {i.kind === 'mcp' ? ' · MCP' : ''}
                {i.scope === 'project' ? ' · this project' : ''}
              </span>
              <span class="spacer" />
              {i.update && <span class="as-warn as-small">Update · reviewed</span>}
              {i.update && (
                <button type="button" class="btn small" onClick={() => act({ kind: 'update', id: i.id, scope: i.scope })}>
                  Update
                </button>
              )}
              {i.folder && (
                <button type="button" class="btn small quiet" onClick={() => act({ kind: 'readSkill', id: i.id })}>
                  Show
                </button>
              )}
              <button type="button" class="btn small quiet" onClick={() => act({ kind: 'remove', id: i.id, scope: i.scope })}>
                Remove
              </button>
            </div>
            <Engines list={engineList(i)} extra={i.kind === 'skill' && s.agentSetup.engines.some((e) => e.engine === 'claude-code' && e.found) && !i.engines.includes('claude-code') ? <span class="as-warn as-noDot">not in Claude Code</span> : undefined} />
            {i.problem && <div class="as-sub as-warn">{i.problem}</div>}
          </div>
        </div>
      ))}
      {a.found.length > 0 && (
        <div class="as-group">
          Found on this computer<span class="as-count">· {a.found.length}, not managed by OpenHub</span>
        </div>
      )}
      {a.found.map((f) => (
        <div class="as-item" key={f.folder} data-found={f.name}>
          <div class="as-item-main">
            <div class="as-row as-wrap">
              <span class="as-item-name">{f.name}</span>
              <span class="as-pub">· {f.where}</span>
              <span class="spacer" />
              {f.canLinkClaude ? (
                <button type="button" class="btn small" onClick={() => act({ kind: 'linkClaude', folder: f.folder })}>
                  Link to Claude Code
                </button>
              ) : (
                <button type="button" class="link-btn" onClick={() => act({ kind: 'openFolder', folder: f.folder })}>
                  Show
                </button>
              )}
            </div>
            <Engines list={f.engines} extra={f.canLinkClaude ? <span class="as-warn as-noDot">not in Claude Code</span> : undefined} />
          </div>
        </div>
      ))}
      <p class="as-caveat">OpenHub never changes or removes skills it did not install. Databricks' skills update with `databricks aitools update`.</p>
      <p class="as-caveat">
        Missing something?{' '}
        <button type="button" class="link-btn" onClick={onRequest}>
          Request a skill or MCP server
        </button>
      </p>
    </Sheet>
  );
}

/* ----------------------------------------------------------------- request */

function RequestView({ onBack, onClose }: { onBack: () => void; onClose: () => void }) {
  const [f, setF] = useState({ name: '', link: '', purpose: '', engines: '' });
  const field = (k: keyof typeof f, label: string, placeholder: string, area = false) => (
    <label class="as-field">
      <span>{label}</span>
      {area ? <textarea rows={3} value={f[k]} placeholder={placeholder} onInput={(e) => setF({ ...f, [k]: (e.target as HTMLTextAreaElement).value })} /> : <input type="text" value={f[k]} placeholder={placeholder} onInput={(e) => setF({ ...f, [k]: (e.target as HTMLInputElement).value })} />}
    </label>
  );
  return (
    <Sheet title="Request a skill or MCP server" onClose={onClose} onBack={onBack}>
      <p class="sheet-lede">Tell the maintainers what is missing. Each request is checked (licence, SKILL.md, scripts) before it is pinned in a release.</p>
      {field('name', 'Name', 'e.g. kubernetes-troubleshooting')}
      {field('link', 'Link to the repository or docs', 'https://github.com/…')}
      {field('purpose', 'What it is for', 'What would your agents do with it?', true)}
      {field('engines', 'Which engines', 'opencode, Claude Code, Codex, Copilot, your own endpoint')}
      <div class="as-actions">
        <button type="button" class="btn primary" disabled={!f.name.trim()} onClick={() => act({ kind: 'request', ...f })}>
          Open the request on GitHub
        </button>
      </div>
      <p class="as-caveat">OpenHub sends nothing itself: this opens a pre-filled issue in your browser, which you can edit before you submit it.</p>
    </Sheet>
  );
}
