import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readRemoved, removedLogSize, removedSince, repoInFolder } from '../core/gitHooks';
import { findExecutable, runCapture } from '../core/process';
import { ATTRIBUTION_INSTRUCTION, attributionMode, prsOfTurn, stripAiLines } from '../shared/gitAttribution';
import type { AttributionMode, GitAction, GitAttributionView, GitNote } from '../shared/gitAttribution';
import type { ChatMessage, EngineId } from '../shared/types';
import type { ControllerHost } from './controller';

export interface GitAttributionHost {
  host: ControllerHost;
  set(patch: Partial<GitAttributionView>): void;
  view(): GitAttributionView;
  notify(level: 'info' | 'warn' | 'error', text: string): void;
}

/** What "Also keep it off … in a terminal" added, so unticking removes only that (every window shares it). */
const OUTSIDE_KEY = 'git.outside';
interface OutsideRecord {
  claude?: 'added' | 'had';
  codex?: 'added' | 'had';
}

/** The two lines added to Codex's config.toml; removed again as they are. */
const CODEX_MARK = '# Added by OpenHub (AI co-author off). Untick the box in OpenHub to remove these two lines.';
const CODEX_LINE = `developer_instructions = ${JSON.stringify(ATTRIBUTION_INSTRUCTION)}`;

/** Notes kept per window, newest last. */
const MAX_NOTES = 60;

let noteSeq = 0;

/**
 * No AI co-author on commits and pull requests, for the chat (`controller.git`). The engines and
 * `Safety.env` keep the lines out (see `src/core/gitHooks.ts`); this keeps `ViewState.git`: the
 * setting, how many lines the hook removed in this workspace, a quiet line under a turn whose
 * commit lost one, and the card for a pull request whose text still has one. A pull request is
 * read from the tool call that made it, never from GitHub: OpenHub sends no request by itself.
 * "Remove it" runs `gh pr edit` because the user clicked it.
 */
export class GitAttribution {
  /** Size of the hook's log when the open session's turn started. */
  private turnStart: { engine: EngineId; sessionId: string; offset: number } | undefined;
  /** Cleaned pull request texts by note id, for "Remove it". */
  private cleaned = new Map<string, { target?: string; body: string }>();

  constructor(private readonly c: GitAttributionHost) {}

  private get host(): ControllerHost {
    return this.c.host;
  }

  private storage(): string | undefined {
    return this.host.storageDir;
  }

  mode(): AttributionMode {
    return attributionMode(this.host.config<string>('git.aiAttribution', 'off'));
  }

  /** The view as the settings and the log say now (notes are kept). */
  initial(): GitAttributionView {
    return { ...this.read(), notes: [] };
  }

  private read(): Omit<GitAttributionView, 'notes'> {
    const patterns = this.host.config<unknown>('git.attributionPatterns', []);
    const outside = (this.host.globalState ?? this.host.state).get<OutsideRecord>(OUTSIDE_KEY);
    const vscode = this.host.editorSetting('git.addAICoAuthor');
    return {
      mode: this.mode(),
      workspaceScoped: this.host.settingScope('git.aiAttribution') === 'workspace',
      checkPullRequests: this.host.config<boolean>('git.checkPullRequests', true) !== false,
      outside: !!outside && !!(outside.claude || outside.codex),
      removed: this.removedHere(),
      vscodeCoAuthor: typeof vscode === 'string' ? vscode : typeof vscode === 'boolean' ? (vscode ? 'on' : 'off') : undefined,
      userPatterns: Array.isArray(patterns) ? patterns.filter((p): p is string => typeof p === 'string') : [],
    };
  }

  /** Lines the hook removed from commits of this workspace's repositories. */
  private removedHere(): number {
    const dir = this.storage();
    const cwd = this.host.cwd();
    if (!dir || !cwd) return 0;
    return readRemoved(dir).filter((r) => repoInFolder(r.repo, cwd)).length;
  }

  /** Settings changed, the sheet opened: read everything again. */
  refresh(): void {
    this.c.set(this.read());
  }

  /* ------------------------------------------------------------------ turns */

  turnStarted(engine: EngineId, sessionId: string): void {
    const dir = this.storage();
    this.turnStart = dir ? { engine, sessionId, offset: removedLogSize(dir) } : undefined;
  }

  /**
   * The open session's turn ended: a line under it for each commit the hook took an AI line out
   * of, and a card for each pull request whose text still has one.
   */
  async turnEnded(engine: EngineId, sessionId: string, messages: readonly ChatMessage[]): Promise<void> {
    const start = this.turnStart?.engine === engine && this.turnStart.sessionId === sessionId ? this.turnStart : undefined;
    this.turnStart = undefined;
    let lastUser = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user' && !messages[i].id.startsWith('local_')) {
        lastUser = i;
        break;
      }
    }
    const replies = messages.slice(lastUser + 1).filter((m) => m.role === 'assistant' && !m.id.startsWith('local_'));
    const replyId = replies[replies.length - 1]?.id;
    if (!replyId) return;
    const notes: GitNote[] = [];
    const dir = this.storage();
    const cwd = this.host.cwd();
    if (start && dir && cwd) {
      const fresh = removedSince(dir, start.offset).filter((r) => repoInFolder(r.repo, cwd));
      const byCommit = new Map<string, string[]>();
      for (const r of fresh) byCommit.set(r.commit, [...(byCommit.get(r.commit) ?? []), r.line]);
      for (const [commit, lines] of byCommit) notes.push({ id: `git_${++noteSeq}`, sessionId, replyId, kind: 'commit', commit, lines });
    }
    if (this.mode() === 'off' && this.host.config<boolean>('git.checkPullRequests', true) !== false) {
      const extra = this.host.config<unknown[]>('git.attributionPatterns', []);
      for (const pr of prsOfTurn(replies)) {
        let body = pr.body;
        if (body === undefined && pr.bodyFile && pr.bodyFile !== '-') {
          const file = path.isAbsolute(pr.bodyFile) ? pr.bodyFile : path.join(cwd ?? '', pr.bodyFile);
          body = await fs.readFile(file, 'utf8').catch(() => undefined);
        }
        if (body === undefined) continue;
        const res = stripAiLines(body, extra);
        if (!res.removed.length) continue;
        const id = `git_${++noteSeq}`;
        this.cleaned.set(id, { target: pr.url ?? (pr.number !== undefined ? String(pr.number) : undefined), body: res.text });
        notes.push({ id, sessionId, replyId, kind: 'pr', lines: res.removed, pr: { number: pr.number, url: pr.url, title: pr.title, state: 'open' } });
      }
    }
    if (!notes.length) return;
    this.c.set({ ...this.read(), notes: [...this.c.view().notes, ...notes].slice(-MAX_NOTES) });
  }

  /* ---------------------------------------------------------------- actions */

  async handle(action: GitAction): Promise<void> {
    switch (action.kind) {
      case 'setMode':
        await this.host.updateConfig('git.aiAttribution', action.mode);
        return this.refresh();
      case 'checkPullRequests':
        await this.host.updateConfig('git.checkPullRequests', action.on);
        return this.refresh();
      case 'outside':
        return this.setOutside(action.on);
      case 'workspaceSettings':
        return this.host.openSettings('opencodeHub.git.aiAttribution', 'workspace');
      case 'openSetting':
        return this.host.openSettings(action.key);
      case 'refresh':
        return this.refresh();
      case 'prKeep':
        return this.update(action.id, { state: 'kept' });
      case 'dismiss':
        this.cleaned.delete(action.id);
        return this.c.set({ notes: this.c.view().notes.filter((n) => n.id !== action.id) });
      case 'prRemove':
        return this.removeFromPr(action.id);
    }
  }

  private update(id: string, pr: Partial<NonNullable<GitNote['pr']>>): void {
    this.c.set({ notes: this.c.view().notes.map((n) => (n.id === id && n.pr ? { ...n, pr: { ...n.pr, ...pr } } : n)) });
  }

  /** "Remove it": `gh pr edit <pull request> --body-file -` with the text without its AI lines. */
  private async removeFromPr(id: string): Promise<void> {
    const job = this.cleaned.get(id);
    if (!job) return;
    this.update(id, { state: 'working', error: undefined });
    const paths = this.host.gitPaths?.() ?? {};
    const gh = paths.gh === null ? undefined : (paths.gh ?? (await findExecutable('gh')));
    if (!gh) return this.update(id, { state: 'failed', error: 'GitHub CLI (gh) is not installed. Install it from https://cli.github.com, or edit the pull request on GitHub.' });
    const args = ['pr', 'edit', ...(job.target ? [job.target] : []), '--body-file', '-'];
    const res = await runCapture(gh, args, { cwd: this.host.cwd(), input: job.body, timeoutMs: 60_000 });
    if (res.code !== 0) {
      const said = `${res.stderr}${res.stdout}`.trim().split('\n').pop() ?? '';
      this.host.log.warn(`gh pr edit failed (${res.code}): ${said}`);
      return this.update(id, { state: 'failed', error: `gh pr edit failed${said ? `: ${said.slice(0, 200)}` : ''}. Check that gh is signed in (gh auth status), then try again.` });
    }
    this.cleaned.delete(id);
    this.update(id, { state: 'removed' });
  }

  /* ------------------------------------------------------- outside OpenHub */

  private home(): string {
    return this.host.safety?.home ?? os.homedir();
  }

  /** The tests point these at a folder of their own. */
  files: { claude?: string; codex?: string } = {};

  claudeSettingsFile(): string {
    return this.files.claude ?? path.join(process.env.CLAUDE_CONFIG_DIR || path.join(this.home(), '.claude'), 'settings.json');
  }

  codexConfigFile(): string {
    return this.files.codex ?? path.join(process.env.CODEX_HOME || path.join(this.home(), '.codex'), 'config.toml');
  }

  /**
   * "Also keep it off when I run Claude Code or Codex in a terminal": Claude Code's `attribution`
   * in its settings.json, and Codex's instruction in config.toml. Only what is not set already is
   * added, and unticking takes out only what was added here; everything else in the files stays.
   */
  private async setOutside(on: boolean): Promise<void> {
    const store = this.host.globalState ?? this.host.state;
    const record: OutsideRecord = { ...(store.get<OutsideRecord>(OUTSIDE_KEY) ?? {}) };
    const problems: string[] = [];
    try {
      if (on && !record.claude) record.claude = await this.claudeOn();
      if (!on && record.claude) {
        if (record.claude === 'added') await this.claudeOff();
        delete record.claude;
      }
    } catch (err) {
      problems.push(`Claude Code (${this.claudeSettingsFile()}): ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      if (on && !record.codex) record.codex = await this.codexOn();
      if (!on && record.codex) {
        if (record.codex === 'added') await this.codexOff();
        delete record.codex;
      }
    } catch (err) {
      problems.push(`Codex (${this.codexConfigFile()}): ${err instanceof Error ? err.message : String(err)}`);
    }
    await store.update(OUTSIDE_KEY, record.claude || record.codex ? record : undefined);
    if (problems.length) this.c.notify('warn', `Could not ${on ? 'change' : 'restore'} ${problems.join('; ')}`);
    this.refresh();
  }

  private async claudeOn(): Promise<'added' | 'had'> {
    const file = this.claudeSettingsFile();
    const text = await fs.readFile(file, 'utf8').catch((e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? '' : Promise.reject(e)));
    const json = text.trim() ? (JSON.parse(text) as Record<string, unknown>) : {};
    if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error('its settings are not a JSON object, so nothing was changed');
    if ('attribution' in json) return 'had';
    json.attribution = { commit: '', pr: '' };
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify(json, null, 2) + '\n', 'utf8');
    return 'added';
  }

  private async claudeOff(): Promise<void> {
    const file = this.claudeSettingsFile();
    const text = await fs.readFile(file, 'utf8').catch(() => '');
    if (!text.trim()) return;
    const json = JSON.parse(text) as Record<string, unknown>;
    const a = json.attribution as { commit?: unknown; pr?: unknown } | undefined;
    // Only the value OpenHub wrote: one the user changed since is theirs.
    if (!a || typeof a !== 'object' || a.commit !== '' || a.pr !== '' || Object.keys(a).length !== 2) return;
    delete json.attribution;
    await fs.writeFile(file, JSON.stringify(json, null, 2) + '\n', 'utf8');
  }

  private async codexOn(): Promise<'added' | 'had'> {
    const file = this.codexConfigFile();
    const text = await fs.readFile(file, 'utf8').catch((e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? '' : Promise.reject(e)));
    if (/^\s*developer_instructions\s*=/m.test(text.split(/^\s*\[/m)[0])) return 'had';
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    // Top-level keys go before the first [table]: at the start of the file.
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, `${CODEX_MARK}${eol}${CODEX_LINE}${eol}${text ? eol : ''}${text}`, 'utf8');
    return 'added';
  }

  private async codexOff(): Promise<void> {
    const file = this.codexConfigFile();
    const text = await fs.readFile(file, 'utf8').catch(() => '');
    if (!text.includes(CODEX_MARK)) return;
    const out = text.replace(new RegExp(`${escape(CODEX_MARK)}\\r?\\n${escape(CODEX_LINE)}\\r?\\n(\\r?\\n)?`), '');
    await fs.writeFile(file, out, 'utf8');
  }
}

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
