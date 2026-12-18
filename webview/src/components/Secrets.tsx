import { useEffect, useLayoutEffect, useMemo, useState } from 'preact/hooks';
import type { RefObject } from 'preact';
import type { ViewState } from '../../../src/shared/protocol';
import { isBuiltin, parseSlash } from '../../../src/core/slashCommands';
import { shellCommand } from '../../../src/shared/shell';
import { scanOutbound, scanSecrets, secretsTitle, siteOf } from '../../../src/shared/secretScan';
import type { OutboundMatch } from '../../../src/shared/secretScan';
import { VAULT_NAME, agoText } from '../../../src/shared/vault';
import type { SecretDecision, VaultAsk } from '../../../src/shared/vault';
import { IconClose, IconCopy, IconKey, IconShield, IconWarn } from '../icons';
import { send } from '../store';
import { Sheet } from './Panels';
import '../styles/secrets.css';

/** Secrets in what Send would send now (the text, a quote, attachments' text); none when the check does not apply. */
export function findSecrets(s: ViewState, text: string, quote?: string): OutboundMatch[] {
  if (!s.secrets.check || s.secrets.local) return [];
  if (shellCommand(text) !== undefined) return [];
  const slash = parseSlash(text.trim());
  if (slash && isBuiltin(slash.name)) return [];
  const all = scanOutbound({ text: quote ? `${quote}\n\n${text}` : text, attachments: s.attachments }, { extraPatterns: s.secrets.extraPatterns, ignore: s.secrets.ignore });
  // One row per value: the same token twice is one decision.
  const seen = new Set<string>();
  return all.filter((m) => (seen.has(m.value) ? false : (seen.add(m.value), true)));
}

type Choice = 'save' | 'mask' | 'send';
interface Row {
  choice: Choice;
  name: string;
  site: string;
  keep: 'session' | 'forever';
}

/** Why "Save" cannot be chosen for this secret, or undefined. */
function saveBlocked(s: ViewState, m: OutboundMatch): string | undefined {
  if (!s.secrets.save.ok) return s.secrets.save.why ?? 'This engine cannot use saved secrets.';
  if (!m.saveable) return m.why ?? 'This kind of secret cannot be added to a web request.';
  return undefined;
}

function rowProblem(s: ViewState, row: Row, rows: Row[]): string | undefined {
  if (row.choice !== 'save') return undefined;
  if (!VAULT_NAME.test(row.name)) return 'Name: lowercase letters, digits and dashes.';
  if (s.secrets.saved.some((e) => e.name === row.name) || rows.filter((r) => r.choice === 'save' && r.name === row.name).length > 1) return `${row.name} is taken. Pick another name.`;
  if (/^http:\/\//i.test(row.site.trim())) return 'Only https sites can be used.';
  if (!siteOf(row.site)) return 'Only for: a site like wiki.example.com.';
  return undefined;
}

/**
 * The card above the message box when Send finds secrets (boards 2 and A4): for each one, save
 * it for the agent to use (Recommended), mask it, or send it anyway.
 */
export function SecretCard({ s, matches, onSend, onEdit }: { s: ViewState; matches: OutboundMatch[]; onSend: (decisions: SecretDecision[]) => void; onEdit: () => void }) {
  const [rows, setRows] = useState<Row[]>(() => matches.map((m) => ({ choice: saveBlocked(s, m) ? 'mask' : 'save', name: uniqueName(m.name, s), site: m.site ?? '', keep: 'session' })));
  const set = (i: number, patch: Partial<Row>) => setRows((r) => r.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  const problems = rows.map((r) => rowProblem(s, r, rows));
  const choices = new Set(rows.map((r) => r.choice));
  const danger = choices.has('send');
  const label = choices.size > 1 ? (danger ? 'Send anyway' : 'Send') : rows[0].choice === 'save' ? 'Save and send' : rows[0].choice === 'mask' ? 'Mask and send' : 'Send anyway';
  const go = () => onSend(matches.map((m, i) => ({ value: m.value, action: rows[i].choice, ...(rows[i].choice === 'save' ? { name: rows[i].name, site: siteOf(rows[i].site) ?? rows[i].site, keep: rows[i].keep } : {}) })));
  const many = matches.length > 1;
  // Esc closes the card like Edit message, wherever the focus is: before the message box sees it, where Esc would stop a reply.
  // A layout effect, so the listener is there from the first frame the card shows (a plain effect runs after paint, and an Esc
  // in that gap reached the message box).
  useLayoutEffect(() => {
    const esc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      onEdit();
    };
    window.addEventListener('keydown', esc, true);
    return () => window.removeEventListener('keydown', esc, true);
  }, [onEdit]);
  return (
    <div class="secret-card" role="dialog" aria-label={secretsTitle(matches)}>
      <div class="secret-title">
        <IconKey size={15} />
        <span>{secretsTitle(matches)}</span>
        <button type="button" class="icon-btn secret-close" aria-label="Close" title="Close (Esc): nothing is sent or saved" onClick={onEdit}>
          <IconClose />
        </button>
      </div>
      {matches.map((m, i) => (
        <div class={`secret-match ${many ? 'many' : ''}`} key={m.value}>
          {many && (
            <div class="secret-which">
              <span class="secret-kind">{m.kind}</span>
              <span class="secret-where">{m.where === 'text' ? `…${m.value.slice(0, 4)}${'•'.repeat(6)}` : `in ${m.whereLabel ?? 'an attachment'}`}</span>
            </div>
          )}
          {!many && m.where !== 'text' && <div class="secret-where single">In {m.whereLabel ?? 'an attachment'}</div>}
          <SecretOptions s={s} m={m} row={rows[i]} problem={problems[i]} onChange={(p) => set(i, p)} compact={many} />
        </div>
      ))}
      <div class="secret-foot">Checked on this computer before anything is sent. Local models skip this check.</div>
      <div class="secret-actions">
        <button type="button" class={`btn ${danger ? 'danger-outline' : 'safe'}`} disabled={problems.some(Boolean)} onClick={go}>
          {label}
        </button>
        <button type="button" class="btn" onClick={onEdit}>
          Edit message
        </button>
      </div>
    </div>
  );
}

function uniqueName(name: string, s: ViewState): string {
  if (!s.secrets.saved.some((e) => e.name === name)) return name;
  for (let n = 2; n < 100; n++) if (!s.secrets.saved.some((e) => e.name === `${name}-${n}`)) return `${name}-${n}`;
  return name;
}

function SecretOptions({ s, m, row, problem, onChange, compact }: { s: ViewState; m: OutboundMatch; row: Row; problem?: string; onChange: (p: Partial<Row>) => void; compact: boolean }) {
  const blocked = saveBlocked(s, m);
  const where = row.site.trim() ? siteOf(row.site) ?? row.site.trim() : 'the site you name';
  const word = /password/i.test(m.kind) ? 'password' : /key/i.test(m.kind) ? 'key' : 'token';
  const fields = (
        <span class="secret-fields" onClick={(e) => e.stopPropagation()}>
            <label>
              <span>Name</span>
              <input type="text" value={row.name} aria-label="Name" spellcheck={false} onInput={(e) => onChange({ name: e.currentTarget.value.toLowerCase() })} />
            </label>
            <label>
              <span>Only for</span>
              <input type="text" value={row.site} aria-label="Only for" placeholder="wiki.example.com" spellcheck={false} onInput={(e) => onChange({ site: e.currentTarget.value })} />
            </label>
            <span class="secret-keep">
              <span>Keep</span>
              <span class="secret-seg" role="radiogroup" aria-label="Keep">
                <button type="button" role="radio" aria-checked={row.keep === 'session'} class={row.keep === 'session' ? 'on' : ''} onClick={() => onChange({ keep: 'session' })}>
                  This session
                </button>
                <button type="button" role="radio" aria-checked={row.keep === 'forever'} class={row.keep === 'forever' ? 'on' : ''} onClick={() => onChange({ keep: 'forever' })}>
                  Until I remove it
                </button>
              </span>
            </span>
            {problem && <span class="secret-problem">{problem}</span>}
          </span>
  );
  const opt = (choice: Choice, title: string, body: preact.ComponentChildren, extra?: preact.ComponentChildren) => {
    const on = row.choice === choice;
    const disabled = choice === 'save' && !!blocked;
    return (
      <div class={`secret-opt opt-${choice} ${on ? 'on' : ''} ${disabled ? 'disabled' : ''}`} role="radio" aria-checked={on} aria-disabled={disabled} tabIndex={disabled ? -1 : 0} onClick={() => !disabled && onChange({ choice })} onKeyDown={(e) => (e.key === ' ' || e.key === 'Enter') && !disabled && (e.preventDefault(), onChange({ choice }))}>
        <span class="secret-radio" aria-hidden="true">
          <span />
        </span>
        <span class="secret-opt-body">
          <span class="secret-opt-title">
            {title}
            {choice === 'save' && !disabled && <span class="secret-badge">Recommended</span>}
          </span>
          {body}
          {on && extra}
        </span>
      </div>
    );
  };
  if (compact) {
    // Several secrets: one row of three choices each, and only the chosen one's words and fields.
    const seg = (choice: Choice, label: string) => {
      const disabled = choice === 'save' && !!blocked;
      return (
        <button type="button" role="radio" aria-checked={row.choice === choice} disabled={disabled} title={disabled ? blocked : undefined} class={`opt-${choice} ${row.choice === choice ? 'on' : ''}`} onClick={() => onChange({ choice })}>
          {label}
        </button>
      );
    };
    return (
      <div class="secret-compact">
        <div class="secret-choices" role="radiogroup" aria-label={m.kind}>
          {seg('save', 'Save for the agent')}
          {seg('mask', 'Mask it')}
          {seg('send', 'Send anyway')}
        </div>
        {row.choice === 'save' && <span class="secret-opt-text">The agent can use it on {where} but never sees it.</span>}
        {row.choice === 'save' && fields}
        {row.choice === 'mask' && <span class="secret-opt-text">{blocked ? `Save is not available: ${blocked}` : "Removed from the message. The agent can't use it."}</span>}
        {row.choice === 'send' && <span class="secret-opt-text warn">The model will see the {word}. It stays in this chat's history and the CLI's own history files, where later agents can read it.</span>}
      </div>
    );
  }
  return (
    <div class="secret-opts" role="radiogroup" aria-label={m.kind}>
      {opt(
        'save',
        'Save for the agent to use',
        blocked ? (
          <span class="secret-opt-text">Not available: {blocked}</span>
        ) : row.choice === 'save' ? (
          <span class="secret-safe">
            <IconShield size={13} />
            <span>
              <b>Safe to use.</b> The agent can use this {word} on {where}, but it never sees it. Kept encrypted by VS Code on this computer, never in .env or the chat.
            </span>
          </span>
        ) : (
          <span class="secret-opt-text">The agent can use it on {where} but never sees it.</span>
        ),
        fields,
      )}
      {opt('mask', 'Mask it', <span class="secret-opt-text">Removed from the message. The agent can't use it.</span>)}
      {opt(
        'send',
        'Send anyway',
        <span class="secret-opt-text">The model will see the {word}.</span>,
        <>
          <span class="secret-opt-text warn">It stays in this chat's history on your computer, and in the CLI's own history files. Agents in later sessions can read it there.</span>
          <span class="secret-opt-text tip">Tip: revoke or rotate the {word} once you're done.</span>
        </>,
      )}
    </div>
  );
}

/**
 * The secrets drawn highlighted in the message box while the card is open (a textarea cannot
 * colour a part of its text): a copy of the text in the same box is shown, and the textarea's
 * own text is made transparent until the card closes.
 */
export function SecretMirror({ input, text, s }: { input: RefObject<HTMLTextAreaElement | null>; text: string; s: ViewState }) {
  const [box, setBox] = useState<{ top: number; left: number; width: number; height: number; style: Record<string, string> }>();
  const matches = useMemo(() => scanSecrets(text, { extraPatterns: s.secrets.extraPatterns, ignore: s.secrets.ignore }), [text]);
  // After the message box has sized itself to the text (its own layout effect runs after this one).
  useEffect(() => {
    const el = input.current;
    if (!el) return;
    const cs = getComputedStyle(el);
    const style: Record<string, string> = {};
    for (const k of ['fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'borderTopWidth', 'borderLeftWidth', 'whiteSpace', 'wordBreak', 'overflowWrap', 'tabSize'] as const) style[k] = cs[k];
    // A textarea lays text out a hair wider than a div of the same width: a few pixels more keeps the lines the same.
    setBox({ top: el.offsetTop, left: el.offsetLeft, width: el.offsetWidth + 4, height: Math.max(el.offsetHeight, el.scrollHeight), style });
  }, [text]);
  if (!box || !matches.length) return null;
  const parts: preact.ComponentChildren[] = [];
  let at = 0;
  for (const m of matches) {
    parts.push(text.slice(at, m.start));
    parts.push(<mark key={m.start}>{text.slice(m.start, m.end)}</mark>);
    at = m.end;
  }
  parts.push(text.slice(at));
  return (
    <div class="secret-mirror" aria-hidden="true" style={{ top: `${box.top}px`, left: `${box.left}px`, width: `${box.width}px`, height: `${box.height}px`, ...box.style, borderStyle: 'solid', borderColor: 'transparent' }}>
      {parts}
    </div>
  );
}

/* ------------------------------------------------------------ saved secrets */

/** `/` → Options → Saved secrets, and OpenHub: Manage saved secrets (board 2b). Values are never shown. */
export function SavedSecretsPanel({ s, onClose }: { s: ViewState; onClose: () => void }) {
  const [copying, setCopying] = useState<string>();
  const saved = s.secrets.saved;
  return (
    <Sheet title="Saved secrets" onClose={onClose}>
      <div class="vault-panel">
        <p class="vault-safe">
          <IconShield size={13} />
          <span>Agents can use these on the site shown, but never see the values. Stored encrypted by VS Code on this computer.</span>
        </p>
        {!s.secrets.save.ok && <p class="vault-note">{s.secrets.save.why}</p>}
        {saved.length === 0 && <p class="vault-empty">No saved secrets yet. Paste a token in a message and choose Save for the agent to use, or add one here.</p>}
        <ul class="vault-list">
          {saved.map((e) => (
            <li class="vault-row" key={e.name}>
              <div class="vault-head">
                <IconKey size={13} />
                <span class="vault-name">{e.name}</span>
                <span class="vault-keep">{e.keep === 'session' ? 'This session' : 'Until removed'}</span>
              </div>
              <div class="vault-line">
                Only for <span class="vault-site">{e.site}</span>
              </div>
              <div class="vault-line">
                Value <span class="vault-dots">••••••••••••</span> · {e.lastUsed ? `last used ${agoText(e.lastUsed)}` : 'not used yet'}
              </div>
              <div class="vault-actions">
                <button type="button" class="btn small" onClick={() => setCopying(e.name)}>
                  Copy
                </button>
                <button type="button" class="btn small" onClick={() => send({ type: 'vaultAction', action: 'replace', name: e.name })}>
                  Replace…
                </button>
                <button type="button" class="btn small danger-outline" onClick={() => send({ type: 'vaultAction', action: 'remove', name: e.name })}>
                  Remove
                </button>
              </div>
            </li>
          ))}
        </ul>
        <div>
          <button type="button" class="btn" onClick={() => send({ type: 'vaultAction', action: 'add' })}>
            Add secret…
          </button>
        </div>
        <p class="vault-foot">Also in the Command Palette: OpenHub: Manage saved secrets. Removing one stops every agent from using it at once.</p>
        {copying && <CopyConfirm name={copying} onClose={() => setCopying(undefined)} />}
      </div>
    </Sheet>
  );
}

function CopyConfirm({ name, onClose }: { name: string; onClose: () => void }) {
  useEffect(() => {
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && (e.stopPropagation(), onClose());
    window.addEventListener('keydown', esc, true);
    return () => window.removeEventListener('keydown', esc, true);
  }, []);
  return (
    <div class="vault-dialog-back" onClick={onClose}>
      <div class="vault-dialog" role="alertdialog" aria-label={`Copy ${name} to the clipboard?`} onClick={(e) => e.stopPropagation()}>
        <div class="vault-dialog-title">
          <IconCopy size={14} />
          <span>Copy {name} to the clipboard?</span>
        </div>
        <p>The clipboard is cleared again in 30 seconds. The value is never shown here or in the chat.</p>
        <p class="vault-dialog-warn">
          <IconWarn size={12} />
          <span>Pasting it into the chat would show it to the model. OpenHub will catch it and offer to mask it.</span>
        </p>
        <div class="vault-dialog-actions">
          <button type="button" class="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            class="btn primary"
            autoFocus
            onClick={() => {
              send({ type: 'vaultAction', action: 'copy', name });
              onClose();
            }}
          >
            Copy
          </button>
        </div>
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------- approvals */

/** "the wiki" for wiki.example.com; the host itself when its first word says little. */
function siteWord(site: string): string {
  const first = site.split('.').find((l) => !/^(?:api|www|app|rest)$/.test(l)) ?? site;
  return /^[a-z]{2,12}$/.test(first) && site.split('.').length > 2 ? `the ${first}` : site;
}

/** An agent's request with a saved secret that waits for the user (board A3). */
export function VaultAsks({ s }: { s: ViewState }) {
  if (!s.secrets.asks.length) return null;
  return (
    <div class="requests vault-asks">
      {s.secrets.asks.map((a) => (
        <VaultAskCard key={a.id} a={a} />
      ))}
    </div>
  );
}

function VaultAskCard({ a }: { a: VaultAsk }) {
  const change = a.kind === 'change';
  return (
    <div class="vault-ask" role="group" aria-label={change ? `Agent wants to change ${a.site}` : `Agent wants to read ${a.site}`}>
      <div class="vault-ask-head">
        <IconKey size={14} />
        <span class="vault-ask-title">{change ? `Agent wants to change ${siteWord(a.site)}` : `Agent wants to read ${siteWord(a.site)}`}</span>
        <span class="vault-ask-uses">uses {a.secret}</span>
      </div>
      <div class="vault-ask-what">
        <div>
          {a.method}
          {'  '}
          {a.site}
        </div>
        <div>{a.path}</div>
      </div>
      <div class="vault-ask-summary">{renderSummary(a.summary)}</div>
      <div class="request-actions">
        <button type="button" class="btn allow" onClick={() => send({ type: 'vaultAnswer', id: a.id, answer: 'once' })}>
          Allow once
        </button>
        <button type="button" class="btn" onClick={() => send({ type: 'vaultAnswer', id: a.id, answer: 'deny' })}>
          Deny
        </button>
        {a.hasBody && (
          <button type="button" class="btn" onClick={() => send({ type: 'vaultAnswer', id: a.id, answer: 'see' })}>
            See change
          </button>
        )}
      </div>
      <div class="vault-ask-foot">{change ? `The agent never sees the token. Every change asks you${a.readAllowed ? '; reading this site was allowed earlier' : ''}.` : 'The agent never sees the token. Later reads of this site in this conversation will not ask; every change will.'}</div>
    </div>
  );
}

/** "Updates the page Release notes: +34 lines" with the page name in bold. */
function renderSummary(summary: string) {
  const m = /^(\w+ the page )(.+?)(: .*|\.)$/.exec(summary);
  if (!m) return summary;
  return (
    <>
      {m[1]}
      <b>{m[2]}</b>
      {m[3]}
    </>
  );
}
