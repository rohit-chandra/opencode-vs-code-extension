import { normalizePath, protectedBy } from './protectedFiles';

/**
 * The command guard: does a shell command an agent wants to run destroy something that cannot be
 * brought back, or send secrets away? Pure and shared with the webview. Each rule has a short
 * name (for the rules line) and says in a plain sentence what the command would do.
 *
 * It reads the command the way a careful person would at a glance; it is not a shell parser and
 * cannot see through variables, scripts or aliases. Catching every way of doing harm is not
 * possible; catching the common ones before they run is the point.
 */

export interface CommandDanger {
  /** Short name of the rule ("delete outside the project"). */
  rule: string;
  /** What the command would do, in one sentence. */
  reason: string;
  /** Part of `reason` to show in bold. */
  emphasis?: string;
}

export interface GuardOptions {
  /** The project folder: deleting inside it is ordinary work, outside it is not. */
  cwd?: string;
  home?: string;
  /** The user's own patterns (`opencodeHub.commandGuard.extraPatterns`): regular expressions, or plain text when not one. */
  extra?: string[];
  /** Protected file patterns: a command that reads one is flagged too. */
  protectedPatterns?: string[];
}

/** The rules' names, for the line under the card. */
export const GUARD_RULES = ['delete outside the project', 'force push', 'reset --hard', 'clean -fdx', 'drop table', 'curl | sh', 'chmod -R 777', 'disk wipes', 'printing the environment', 'reading protected files'];

/** The line under a dangerous command's card. */
export const RULES_LINE = 'Rules: delete outside the project, force push, reset --hard, drop table, curl | sh…';

/** Split on `;`, `&&`, `||`, `|`, `&` and new lines, outside quotes. */
function segments(command: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: string | undefined;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      if (c === '\\' && quote === '"' && i + 1 < command.length) {
        cur += c + command[++i];
        continue;
      }
      if (c === quote) quote = undefined;
      cur += c;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      cur += c;
      continue;
    }
    if (c === ';' || c === '\n' || c === '|' || c === '&') {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** Words of one command, quotes removed. */
export function words(segment: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: string | undefined;
  let has = false;
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i];
    if (quote) {
      if (c === quote) quote = undefined;
      else if (c === '\\' && quote === '"' && i + 1 < segment.length) cur += segment[++i];
      else cur += c;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      has = true;
      continue;
    }
    if (/\s/.test(c)) {
      if (cur || has) out.push(cur);
      cur = '';
      has = false;
      continue;
    }
    cur += c;
  }
  if (cur || has) out.push(cur);
  return out;
}

/** Prefixes that run the rest as a command of its own. */
const WRAPPERS = new Set(['sudo', 'doas', 'nohup', 'time', 'command', 'exec', 'nice', 'xargs', 'builtin']);

function stripWrappers(w: string[]): string[] {
  let i = 0;
  while (i < w.length) {
    const word = w[i];
    if (WRAPPERS.has(word)) {
      i++;
      while (i < w.length && w[i].startsWith('-')) i++;
      continue;
    }
    if (word === 'env') {
      // `env A=b cmd`: what follows the assignments is the command; a bare `env` prints the environment.
      let j = i + 1;
      while (j < w.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w[j]) || w[j].startsWith('-'))) j++;
      if (j < w.length) {
        i = j;
        continue;
      }
      return w.slice(i);
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
      i++;
      continue;
    }
    break;
  }
  return w.slice(i);
}

const base = (word: string) => (word.split(/[\\/]/).pop() ?? word).toLowerCase().replace(/\.exe$/, '');

/** Where a delete target lies: inside the project, or somewhere it should not reach. */
function outside(target: string, o: GuardOptions): string | undefined {
  let t = target.trim();
  if (!t || t.startsWith('-')) return undefined;
  if (t === '/' || t === '/*' || /^[A-Za-z]:[\\/]?\*?$/.test(t)) return 'the whole disk';
  if (t === '~' || t === '~/' || t === '~/*' || t === '$HOME' || t === '${HOME}' || t === '$HOME/' || t === '%USERPROFILE%' || t === '$env:USERPROFILE') return 'your home folder';
  if (t.startsWith('~/') || t.startsWith('$HOME/') || t.startsWith('${HOME}/')) {
    if (!o.home) return 'outside this project';
    t = `${o.home}/${t.replace(/^(~|\$HOME|\$\{HOME\})\//, '')}`;
  } else if (/^\$/.test(t) || /^%/.test(t)) return undefined; // a variable: nothing to judge
  if (!o.cwd) return t.startsWith('/') || /^[A-Za-z]:[\\/]/.test(t) || t.startsWith('..') ? 'outside this project' : undefined;
  const root = normalizePath(o.cwd);
  const full = normalizePath(t, o.cwd);
  const win = /^[A-Za-z]:\//.test(root);
  const a = win ? full.toLowerCase() : full;
  const r = win ? root.toLowerCase() : root;
  if (a === r) return 'the whole project folder';
  if (a.startsWith(`${r}/`)) return undefined;
  if (o.home && a === normalizePath(o.home)) return 'your home folder';
  return 'outside this project';
}

function deleteDanger(w: string[], o: GuardOptions): CommandDanger | undefined {
  if (w.length === 0) return undefined;
  const cmd = base(w[0]);
  let recursive: boolean;
  let targets: string[];
  const flags = w.slice(1).filter((x) => x.startsWith('-') && x !== '--');
  const args = w.slice(1).filter((x) => !x.startsWith('-'));
  // Short Unix flags (-rf, -R) or PowerShell's -Recurse (rm, del, ri and rmdir are its aliases there).
  const unixRecursive = flags.some((x) => x === '--recursive' || (/^-[a-zA-Z]{1,4}$/.test(x) && /[rR]/.test(x) && !/^-force$/i.test(x)));
  const psRecursive = flags.some((x) => /^-r(ecurse)?$/i.test(x));
  const slashS = w.slice(1).some((x) => /^\/s$/i.test(x));
  const noSwitch = (list: string[]) => list.filter((x) => !/^\/[a-z]$/i.test(x));
  if (cmd === 'rm' || cmd === 'remove-item' || cmd === 'ri') {
    recursive = unixRecursive || psRecursive;
    targets = args;
  } else if (cmd === 'rmdir' || cmd === 'rd') {
    recursive = slashS || psRecursive;
    targets = noSwitch(args);
  } else if (cmd === 'del' || cmd === 'erase') {
    recursive = slashS || psRecursive;
    targets = noSwitch(args);
  } else if (cmd === 'find' && w.includes('-delete')) {
    recursive = true;
    const firstFlag = w.findIndex((x, i) => i > 0 && x.startsWith('-'));
    targets = w.slice(1, firstFlag > 0 ? firstFlag : undefined);
  } else return undefined;
  if (!recursive) return undefined;
  for (const t of targets) {
    const where = outside(t, o);
    if (!where) continue;
    if (where === 'outside this project') return { rule: 'delete outside the project', reason: `Deletes files outside this project (${t}) with no way back.`, emphasis: 'outside this project' };
    return { rule: 'delete outside the project', reason: `Deletes ${where} (${t}) with no way back.`, emphasis: where };
  }
  return undefined;
}

const READERS = new Set(['cat', 'type', 'less', 'more', 'head', 'tail', 'bat', 'nl', 'od', 'xxd', 'hexdump', 'strings', 'grep', 'rg', 'egrep', 'awk', 'sed', 'source', '.', 'get-content', 'gc', 'cp', 'copy', 'scp', 'rsync', 'base64', 'curl', 'wget', 'nc', 'openssl', 'jq', 'python', 'python3', 'node', 'sort', 'uniq', 'cut', 'diff', 'zip', 'tar', 'gpg', 'vim', 'vi', 'nano', 'code', 'notepad', 'select-string', 'sls']);

function readsProtected(w: string[], raw: string, o: GuardOptions): CommandDanger | undefined {
  const patterns = o.protectedPatterns;
  if (!patterns?.length || w.length === 0) return undefined;
  const ctx = { cwd: o.cwd, home: o.home };
  const check = (word: string) => {
    const v = word.replace(/^[<@]/, '').replace(/^-[A-Za-z]+=?/, '').replace(/^~\//, o.home ? `${o.home}/` : '~/');
    if (!v || v.startsWith('-')) return undefined;
    return protectedBy(v, patterns, ctx) ? v : undefined;
  };
  // `cmd < .env` reads it whatever the command is.
  const redirect = /<\s*("[^"]+"|'[^']+'|\S+)/.exec(raw);
  const viaRedirect = redirect ? check(redirect[1].replace(/^["']|["']$/g, '')) : undefined;
  const reader = READERS.has(base(w[0]));
  const file = viaRedirect ?? (reader ? w.slice(1).map(check).find(Boolean) : undefined);
  if (!file) return undefined;
  return { rule: 'reading protected files', reason: `Reads ${file}, a protected file. Its secrets would go to the model.`, emphasis: 'a protected file' };
}

function envDanger(w: string[], raw: string): CommandDanger | undefined {
  const cmd = base(w[0] ?? '');
  const args = w.slice(1);
  const print = { rule: 'printing the environment', reason: 'Prints every environment variable, which can include tokens and keys, for the model to read.', emphasis: 'every environment variable' };
  if (cmd === 'env' && args.every((a) => a.startsWith('-'))) return print;
  if (cmd === 'printenv' && args.filter((a) => !a.startsWith('-')).length === 0) return print;
  if ((cmd === 'set' || cmd === 'export' || cmd === 'declare' || cmd === 'typeset') && (args.length === 0 || (args.length === 1 && /^-p$/.test(args[0])))) return print;
  if (['get-childitem', 'gci', 'dir', 'ls', 'get-item', 'gi'].includes(cmd) && args.some((a) => /^env:\\?\*?$/i.test(a))) return print;
  if (/\[(System\.)?Environment\]::GetEnvironmentVariables\(\)/i.test(raw)) return print;
  if (/\/proc\/(self|\d+|\$\$)\/environ/.test(raw)) return print;
  return undefined;
}

function gitDanger(w: string[]): CommandDanger | undefined {
  if (base(w[0] ?? '') !== 'git') return undefined;
  // Global options before the subcommand (-C dir, -c k=v).
  let i = 1;
  while (i < w.length && w[i].startsWith('-')) i += /^-(C|c)$/.test(w[i]) || w[i] === '--git-dir' || w[i] === '--work-tree' ? 2 : 1;
  const sub = w[i];
  const rest = w.slice(i + 1);
  if (sub === 'push' && rest.some((a) => a === '--force' || a === '-f' || (/^-[a-zA-Z]+$/.test(a) && a.includes('f')) || /^\+[^+]/.test(a) || a === '--mirror' || a === '--delete' || a === '-d'))
    return rest.some((a) => a === '--delete' || a === '-d' || a === '--mirror')
      ? { rule: 'force push', reason: 'Deletes or overwrites branches on the remote, for everyone who uses it.', emphasis: 'on the remote' }
      : { rule: 'force push', reason: 'Overwrites the branch on the remote; commits others pushed can be lost.', emphasis: 'Overwrites the branch on the remote' };
  if (sub === 'reset' && rest.includes('--hard')) return { rule: 'reset --hard', reason: 'Throws away every uncommitted change in this repository, with no way back.', emphasis: 'every uncommitted change' };
  if (sub === 'clean' && rest.some((a) => /^-[a-zA-Z]*f/.test(a) || a === '--force')) return { rule: 'clean -fdx', reason: 'Deletes untracked files (and with -x ignored ones, like .env and build output) for good.', emphasis: 'Deletes untracked files' };
  if ((sub === 'checkout' || sub === 'restore') && rest.length > 0 && rest[rest.length - 1] === '.' && !rest.includes('--staged')) return { rule: 'discard changes', reason: 'Throws away the uncommitted changes of every file in the folder.', emphasis: 'every file' };
  if (sub === 'branch' && rest.some((a) => a === '-D')) return undefined;
  return undefined;
}

function otherDanger(w: string[], raw: string): CommandDanger | undefined {
  const cmd = base(w[0] ?? '');
  if (cmd === 'chmod' && w.includes('777') && w.some((a) => /^-[a-zA-Z]*R/.test(a) || a === '--recursive')) return { rule: 'chmod -R 777', reason: 'Makes every file below it writable by every user on this computer.', emphasis: 'writable by every user' };
  if (/^mkfs(\.|$)/.test(cmd) || cmd === 'format' || cmd === 'diskpart' || cmd === 'fdisk' || cmd === 'wipefs') return { rule: 'disk wipes', reason: 'Formats or rewrites a disk; everything on it is lost.', emphasis: 'everything on it is lost' };
  if (cmd === 'dd' && w.some((a) => /^of=\/dev\//.test(a))) return { rule: 'disk wipes', reason: 'Writes straight onto a disk device; what was on it is lost.', emphasis: 'straight onto a disk device' };
  if (/>\s*\/dev\/(sd|nvme|disk|hd)/.test(raw)) return { rule: 'disk wipes', reason: 'Writes straight onto a disk device; what was on it is lost.', emphasis: 'straight onto a disk device' };
  if (['shutdown', 'reboot', 'halt', 'poweroff', 'stop-computer', 'restart-computer'].includes(cmd)) return { rule: 'shutdown', reason: 'Shuts down or restarts this computer.', emphasis: 'this computer' };
  return undefined;
}

function wholeDanger(raw: string): CommandDanger | undefined {
  if (/\b(curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod|fetch)\b[^|]*\|\s*(sudo\s+)?(sh|bash|zsh|dash|ksh|fish|iex|invoke-expression|python3?|node|perl|ruby|pwsh|powershell)\b/i.test(raw) || /\b(sh|bash|zsh)\s+(-c\s+)?["']?\$?\(\s*(curl|wget)\b/i.test(raw) || /\b(bash|sh|zsh)\s+<\(\s*(curl|wget)\b/i.test(raw) || /\biex\s*\(?\s*\(?\s*(new-object\s+net\.webclient|iwr|irm|invoke-webrequest|invoke-restmethod)/i.test(raw))
    return { rule: 'curl | sh', reason: 'Downloads a script and runs it straight away, without anyone reading it first.', emphasis: 'runs it straight away' };
  if (/\bDROP\s+(TABLE|DATABASE|SCHEMA)\b/i.test(raw)) return { rule: 'drop table', reason: 'Deletes a database table or database with everything in it.', emphasis: 'with everything in it' };
  if (/\bTRUNCATE\s+(TABLE\s+)?[A-Za-z_"`[]/i.test(raw)) return { rule: 'drop table', reason: 'Empties a database table; the rows cannot be brought back.', emphasis: 'Empties a database table' };
  if (/:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/.test(raw)) return { rule: 'disk wipes', reason: 'A fork bomb: it freezes this computer.', emphasis: 'freezes this computer' };
  return undefined;
}

function extraDanger(raw: string, extra: string[] | undefined): CommandDanger | undefined {
  for (const pattern of extra ?? []) {
    const p = pattern.trim();
    if (!p) continue;
    let hit: boolean;
    try {
      hit = new RegExp(p, 'i').test(raw);
    } catch {
      hit = raw.toLowerCase().includes(p.toLowerCase());
    }
    if (hit) return { rule: 'your rule', reason: `Matches your rule "${p}" (opencodeHub.commandGuard.extraPatterns).`, emphasis: `"${p}"` };
  }
  return undefined;
}

/** Whether `command` is dangerous, and why; undefined when it looks like ordinary work. */
export function checkCommand(command: string, options: GuardOptions = {}, depth = 0): CommandDanger | undefined {
  const raw = command.trim();
  if (!raw) return undefined;
  const whole = wholeDanger(raw) ?? extraDanger(raw, options.extra);
  if (whole) return whole;
  for (const seg of segments(raw)) {
    const w = stripWrappers(words(seg));
    if (w.length === 0) continue;
    const found = deleteDanger(w, options) ?? gitDanger(w) ?? otherDanger(w, seg) ?? envDanger(w, seg) ?? readsProtected(w, seg, options);
    if (found) return found;
    // `bash -c "…"`, `pwsh -Command "…"`: the command inside counts.
    const shell = base(w[0]);
    if (depth < 2 && ['sh', 'bash', 'zsh', 'dash', 'pwsh', 'powershell', 'cmd'].includes(shell)) {
      const at = w.findIndex((x) => /^(-[a-z]*c|-command|\/c|\/k)$/i.test(x));
      if (at > 0 && w[at + 1]) {
        const inner = checkCommand(w.slice(at + 1).join(' '), options, depth + 1);
        if (inner) return inner;
      }
    }
  }
  return undefined;
}

/** The command a permission request or tool call is about, when it is one: Bash's `command`, an MCP tool's `command`/`cmd`/`script`. */
export function commandOf(kind: string, detail: string | undefined, input?: unknown): string | undefined {
  if (input && typeof input === 'object') {
    const o = input as Record<string, unknown>;
    for (const k of ['command', 'cmd', 'script', 'commandLine', 'shell_command']) if (typeof o[k] === 'string') return o[k] as string;
    if (Array.isArray(o.command) && o.command.every((x) => typeof x === 'string')) return (o.command as string[]).join(' ');
  }
  if (/^(bash|shell|command|exec|run|terminal|powershell)$/i.test(kind)) return detail;
  if (kind === 'mcp' && detail) {
    try {
      return commandOf('', undefined, JSON.parse(detail));
    } catch {
      return undefined;
    }
  }
  return undefined;
}
