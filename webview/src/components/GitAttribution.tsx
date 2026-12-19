import { useEffect, useState } from 'preact/hooks';
import { AI_LINE_EXAMPLES } from '../../../src/shared/gitAttribution';
import type { GitAction, GitNote } from '../../../src/shared/gitAttribution';
import type { ViewState } from '../../../src/shared/protocol';
import type { EngineId } from '../../../src/shared/types';
import { useStore } from '../hooks';
import { IconBranch, IconClose, IconGithub } from '../icons';
import { send } from '../store';
import { Sheet } from './Panels';
import '../styles/guard.css';
import '../styles/git.css';

const act = (action: GitAction) => send({ type: 'git', action });

/** How each engine keeps the line out (see `docs/ARCHITECTURE.md`, *No AI co-author*). */
const ENGINES: { id: EngineId; name: string; how: string; note: preact.ComponentChildren }[] = [
  { id: 'opencode', name: 'opencode', how: 'Git hook + instruction', note: 'opencode has no setting for this, so the hook removes the line.' },
  { id: 'claude-code', name: 'Claude Code', how: 'Its own setting + hook', note: 'Attribution off for sessions started from OpenHub.' },
  { id: 'codex', name: 'Codex', how: 'Instruction + hook', note: 'Codex has no setting for this yet, so it gets the instruction and the hook removes the line.' },
  { id: 'vscode-lm', name: 'GitHub Copilot', how: 'Instruction + hook', note: 'OpenHub runs the agent, so it simply never adds the line.' },
  { id: 'direct', name: 'Your own endpoint', how: 'Instruction + hook', note: 'Same as Copilot.' },
];

/** VS Code's `git.addAICoAuthor` in words. */
function vscodeValue(v: string | undefined): { text: string; off: boolean } {
  if (v === undefined) return { text: 'Not in this VS Code', off: true };
  if (v === 'off' || v === 'false') return { text: 'Off', off: true };
  if (v === 'all') return { text: 'All', off: false };
  if (v === 'chatAndAgent') return { text: 'Chat and agent', off: false };
  return { text: v.charAt(0).toUpperCase() + v.slice(1), off: false };
}

/** The "Commits and pull requests" sheet, from the / menu's "AI co-author" row. */
export function GitSheet({ s, onClose }: { s: ViewState; onClose: () => void }) {
  const g = s.git;
  const [page, setPage] = useState<'main' | 'patterns'>('main');
  useEffect(() => act({ kind: 'refresh' }), []);
  if (page === 'patterns') return <PatternsSheet s={s} onClose={onClose} onBack={() => setPage('main')} />;
  const vs = vscodeValue(g.vscodeCoAuthor);
  const lines = `${g.removed} ${g.removed === 1 ? 'line' : 'lines'}`;
  return (
    <Sheet title="Commits and pull requests" onClose={onClose}>
      <div class="git-sheet">
        <p class="git-lede">When an agent commits or opens a pull request from OpenHub, only your name is on it. Commits you make yourself are never touched.</p>
        <div class="dict-group git-choices" role="radiogroup" aria-label="AI co-author">
          <button type="button" role="radio" aria-checked={g.mode === 'off'} class={`git-choice ${g.mode === 'off' ? 'on' : ''}`} data-mode="off" onClick={() => act({ kind: 'setMode', mode: 'off' })}>
            <span class="radio-dot" aria-hidden="true" />
            <span class="git-choice-text">
              <span class="git-choice-name">
                Off <span class="git-default">· default</span>
              </span>
              <span class="git-choice-note">No Co-Authored-By line and no “Generated with …” line</span>
            </span>
          </button>
          <button type="button" role="radio" aria-checked={g.mode === 'on'} class={`git-choice ${g.mode === 'on' ? 'on' : ''}`} data-mode="on" onClick={() => act({ kind: 'setMode', mode: 'on' })}>
            <span class="radio-dot" aria-hidden="true" />
            <span class="git-choice-text">
              <span class="git-choice-name">On</span>
              <span class="git-choice-note">Each engine adds its own line, as it does without OpenHub</span>
            </span>
          </button>
        </div>
        <div class="git-row git-scope">
          <span class="git-sub">{g.workspaceScoped ? 'Set for this workspace' : 'Applies to all workspaces'}</span>
          <span class="spacer" />
          <button type="button" class="git-link" onClick={() => act({ kind: 'workspaceSettings' })}>
            {g.workspaceScoped ? 'Workspace setting…' : 'Set for this workspace only…'}
          </button>
        </div>

        <h3 class="guard-section">How it stays off</h3>
        <ul class="engine-protection git-engines">
          {ENGINES.map((e) => (
            <li key={e.id} data-engine={e.id}>
              <span class={`engine-dot e-${e.id}`} aria-hidden="true" />
              <div>
                <div>
                  {e.name} · <span class={`level ${g.mode === 'off' ? 'blocked' : 'none'}`}>{g.mode === 'off' ? e.how : 'Adds its own line'}</span>
                </div>
                <div class="row-sub">{e.note}</div>
              </div>
            </li>
          ))}
        </ul>

        <h3 class="guard-section">Git hook</h3>
        <p class="git-sub git-para">
          Runs only for git commands an agent starts in OpenHub, then hands over to your repo’s own hooks (husky, lefthook, <code>.git/hooks</code>), which run as usual. Human co-authors are never removed.
        </p>
        <div class="git-row">
          <span class="git-sub" data-removed={g.removed}>
            Removed in this workspace: {lines}
          </span>
          <span class="spacer" />
          <button type="button" class="git-link" onClick={() => setPage('patterns')}>
            What counts as an AI line
          </button>
        </div>

        <h3 class="guard-section">Pull requests</h3>
        <label class="dict-check git-check">
          <input type="checkbox" checked={g.checkPullRequests} onChange={(e) => act({ kind: 'checkPullRequests', on: e.currentTarget.checked })} />
          <span>
            Check the text after an agent opens a pull request
            <span class="git-choice-note">If it still carries an AI line, a card offers to remove it.</span>
          </span>
        </label>

        <h3 class="guard-section">Outside OpenHub</h3>
        <label class="dict-check git-check">
          <input type="checkbox" checked={g.outside} onChange={(e) => act({ kind: 'outside', on: e.currentTarget.checked })} />
          <span>
            Also keep it off when I run Claude Code or Codex in a terminal
            <span class="git-choice-note">Writes their own settings files. Off unless you choose it.</span>
          </span>
        </label>
        <div class="git-row git-vscode">
          <span>VS Code’s Git · Add AI co-author</span>
          <span class="spacer" />
          <span class={`git-value ${vs.off ? 'ok' : 'warn'}`}>{vs.text}</span>
          <button type="button" class="git-link" onClick={() => act({ kind: 'openSetting', key: 'git.addAICoAuthor' })}>
            Open setting
          </button>
        </div>
        <p class="git-caveat">A commit made through an API, for example a GitHub MCP tool, skips git hooks. There the engine’s setting and the instruction still apply.</p>
      </div>
    </Sheet>
  );
}

/** "What counts as an AI line": what the hook removes and what it never does. */
function PatternsSheet({ s, onClose, onBack }: { s: ViewState; onClose: () => void; onBack: () => void }) {
  const own = s.git.userPatterns;
  return (
    <Sheet title="What counts as an AI line" onClose={onClose} onBack={onBack}>
      <div class="git-sheet">
        <p class="git-lede">These lines are removed from commits an agent makes in OpenHub. Anything else in the message stays as written.</p>
        <h3 class="guard-section">Removed</h3>
        <pre class="git-pre">{AI_LINE_EXAMPLES.removed.join('\n')}</pre>
        <h3 class="guard-section">Never removed</h3>
        <pre class="git-pre">{AI_LINE_EXAMPLES.kept.join('\n')}</pre>
        <h3 class="guard-section">Your own patterns</h3>
        {own.length > 0 && <pre class="git-pre">{own.join('\n')}</pre>}
        <p class="git-sub git-para">
          {own.length ? 'Change them' : 'Add more'} in{' '}
          <button type="button" class="git-link" onClick={() => act({ kind: 'openSetting', key: 'opencodeHub.git.attributionPatterns' })}>
            Settings
          </button>
          : <code>opencodeHub.git.attributionPatterns</code>
        </p>
      </div>
    </Sheet>
  );
}

/** The quiet lines and the pull request card under a turn (`replyIds`: the turn's replies). */
export function GitTurnNotes({ replyIds }: { replyIds: string[] }) {
  const s = useStore();
  const notes = s.git.notes.filter((n) => n.sessionId === s.sessionId && replyIds.includes(n.replyId));
  if (!notes.length) return null;
  return (
    <div class="git-notes">
      {notes.map((n) => (n.kind === 'commit' ? <CommitLine key={n.id} note={n} /> : <PrCard key={n.id} note={n} />))}
    </div>
  );
}

function CommitLine({ note }: { note: GitNote }) {
  return (
    <div class="git-stepnote" data-git-note="commit">
      <IconBranch size={13} class="git-ico" />
      <span>
        {note.commit ? (
          <>
            Commit <code>{note.commit}</code> ·{' '}
          </>
        ) : (
          'Commit · '
        )}
        removed{' '}
        {note.lines.map((l, i) => (
          <span key={i}>
            {i > 0 && ', '}
            <s class="git-strike">{l}</s>
          </span>
        ))}
      </span>
    </div>
  );
}

function PrCard({ note }: { note: GitNote }) {
  const pr = note.pr!;
  const name = pr.number !== undefined ? `Pull request #${pr.number}` : 'The pull request';
  if (pr.state === 'removed' || pr.state === 'kept') {
    return (
      <div class="git-stepnote" data-git-note="pr" data-state={pr.state}>
        <IconGithub size={13} class="git-ico" />
        <span>
          {pr.state === 'removed' ? `${name}: AI line removed` : `${name}: AI line kept`}
          {pr.title && <span class="git-sub"> · {pr.title}</span>}
        </span>
      </div>
    );
  }
  return (
    <div class="git-card" data-git-note="pr" data-state={pr.state} role="group" aria-label={`${name} has an AI line`}>
      <div class="git-card-head">
        <span class="git-card-title">{name} has an AI line</span>
        <span class="spacer" />
        <button type="button" class="icon-btn" aria-label="Close" title="Close" onClick={() => act({ kind: 'dismiss', id: note.id })}>
          <IconClose size={11} />
        </button>
      </div>
      <div class="git-sub">The agent's pull request text {note.lines.length > 1 ? 'has these lines' : 'ends with'}:</div>
      <pre class="git-pre">
        {note.lines.map((l, i) => (
          <span key={i}>
            {i > 0 && '\n'}
            <s class="git-strike">{l}</s>
          </span>
        ))}
      </pre>
      <div class="git-actions">
        <button type="button" class="btn primary small" disabled={pr.state === 'working'} onClick={() => act({ kind: 'prRemove', id: note.id })}>
          {pr.state === 'working' ? 'Removing…' : 'Remove it'}
        </button>
        <button type="button" class="btn small" disabled={pr.state === 'working'} onClick={() => act({ kind: 'prKeep', id: note.id })}>
          Keep it
        </button>
        <span class="spacer" />
        <button type="button" class="git-link" onClick={() => act({ kind: 'checkPullRequests', on: false })}>
          Don't check pull requests
        </button>
      </div>
      {pr.state === 'failed' && pr.error ? (
        <div class="git-sub git-error" role="alert">
          {pr.error}
        </div>
      ) : (
        <div class="git-sub git-foot">
          Remove edits the pull request with <code>gh pr edit</code>; nothing else changes.
        </div>
      )}
    </div>
  );
}
