/**
 * "Debug session" in the + menu: what a paused debugger shows, read through the Debug Adapter
 * Protocol and written as text any engine reads. The requests go through a function the
 * extension gives (`session.customRequest`), so this runs in the tests with a fake adapter.
 * No `vscode`.
 */

export type DapRequest = (command: string, args?: Record<string, unknown>) => Promise<unknown>;

export interface DebugFrame {
  name: string;
  /** Path of the source file, or the adapter's name for it. */
  file?: string;
  line: number;
  column?: number;
}

export interface DebugVariable {
  name: string;
  value: string;
  type?: string;
  children?: DebugVariable[];
}

export interface DebugSnapshot {
  /** The debug session's name ("Launch refund"), and its type ("node"). */
  session: string;
  type?: string;
  /** Why it stopped: "breakpoint", "exception", "step", "pause". */
  reason?: string;
  thread?: string;
  frames: DebugFrame[];
  /** Frames left out past the top ones. */
  moreFrames: number;
  scopes: { name: string; variables: DebugVariable[]; more: number }[];
  exception?: { id?: string; description?: string; details?: string };
  /** Lines around the paused line; `first` is the 1-based number of `lines[0]`. */
  source?: { file: string; first: number; lines: string[]; at: number };
}

export const MAX_FRAMES = 8;
export const MAX_VARIABLES = 60;
export const MAX_VALUE = 200;
export const SOURCE_AROUND = 10;
/** Children read for an object of the top frame (one level down). */
const MAX_CHILDREN = 12;

interface DapVariable {
  name: string;
  value: string;
  type?: string;
  variablesReference?: number;
}

const clip = (s: string, n = MAX_VALUE) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * Read what the debugger shows for a paused thread: the top frames, the variables of the top
 * frame (objects one level deep, values cut short), the exception when it stopped on one, and
 * the source lines around the paused line.
 */
export async function collectDebugSnapshot(
  request: DapRequest,
  at: { session: string; type?: string; threadId: number; frameId?: number; reason?: string; thread?: string },
  readFile?: (file: string) => Promise<string | undefined>,
): Promise<DebugSnapshot> {
  const trace = (await request('stackTrace', { threadId: at.threadId, startFrame: 0, levels: 40 })) as { stackFrames?: { id: number; name: string; line: number; column?: number; source?: { path?: string; name?: string } }[]; totalFrames?: number };
  const all = trace?.stackFrames ?? [];
  // The frame the user picked in the call stack, when it is one of these; otherwise the top one.
  const start = Math.max(0, at.frameId === undefined ? 0 : all.findIndex((f) => f.id === at.frameId));
  const shown = all.slice(start, start + MAX_FRAMES);
  const frames: DebugFrame[] = shown.map((f) => ({ name: f.name, file: f.source?.path ?? f.source?.name, line: f.line, column: f.column }));
  const total = Math.max(trace?.totalFrames ?? 0, all.length);
  const top = all[start];

  const scopes: DebugSnapshot['scopes'] = [];
  let budget = MAX_VARIABLES;
  if (top) {
    const res = (await request('scopes', { frameId: top.id }).catch(() => undefined)) as { scopes?: { name: string; variablesReference: number; expensive?: boolean }[] } | undefined;
    for (const scope of res?.scopes ?? []) {
      if (budget <= 0) break;
      // Globals are huge and rarely what the question is about.
      if (scope.expensive || /^global/i.test(scope.name)) continue;
      const vars = await variables(request, scope.variablesReference);
      const kept: DebugVariable[] = [];
      for (const v of vars) {
        if (budget <= 0) break;
        if (v.name.startsWith('__')) continue;
        budget--;
        const item: DebugVariable = { name: v.name, value: clip(v.value), type: v.type };
        if (v.variablesReference && budget > 0) {
          const kids = await variables(request, v.variablesReference);
          item.children = kids.filter((k) => !k.name.startsWith('__')).slice(0, Math.min(MAX_CHILDREN, budget)).map((k) => ({ name: k.name, value: clip(k.value, 120), type: k.type }));
          budget -= item.children.length;
        }
        kept.push(item);
      }
      scopes.push({ name: scope.name, variables: kept, more: Math.max(0, vars.length - kept.length) });
      // The innermost scope (locals) is what matters; one more (closure, block) at most.
      if (scopes.length >= 2) break;
    }
  }

  let exception: DebugSnapshot['exception'];
  if (at.reason === 'exception') {
    const info = (await request('exceptionInfo', { threadId: at.threadId }).catch(() => undefined)) as { exceptionId?: string; description?: string; details?: { message?: string; typeName?: string; stackTrace?: string } } | undefined;
    exception = info ? { id: info.details?.typeName ?? info.exceptionId, description: info.description ?? info.details?.message, details: info.details?.stackTrace ? clip(info.details.stackTrace, 1500) : undefined } : { description: 'It stopped on an exception (the debugger did not say which).' };
  }

  let source: DebugSnapshot['source'];
  const file = top?.source?.path;
  if (top && file && readFile) {
    const text = await readFile(file).catch(() => undefined);
    if (text !== undefined) {
      const lines = text.split(/\r?\n/);
      const first = Math.max(1, top.line - SOURCE_AROUND);
      const last = Math.min(lines.length, top.line + SOURCE_AROUND);
      source = { file, first, lines: lines.slice(first - 1, last).map((l) => clip(l, 300)), at: top.line };
    }
  }

  return { session: at.session, type: at.type, reason: at.reason, thread: at.thread, frames, moreFrames: Math.max(0, total - start - frames.length), scopes, exception, source };
}

async function variables(request: DapRequest, ref: number): Promise<DapVariable[]> {
  if (!ref) return [];
  const res = (await request('variables', { variablesReference: ref }).catch(() => undefined)) as { variables?: DapVariable[] } | undefined;
  return res?.variables ?? [];
}

const base = (file: string | undefined) => (file ? file.split(/[\\/]/).pop() ?? file : 'unknown source');

/** "TypeError" from "TypeError: Cannot read properties of undefined". */
function exceptionName(e: NonNullable<DebugSnapshot['exception']>): string | undefined {
  if (e.id && e.id.length < 40) return e.id.split('.').pop();
  const m = /^([A-Z]\w*(?:Error|Exception))\b/.exec(e.description ?? '');
  return m?.[1];
}

/** The chip: "Paused · refund.ts:42 · TypeError · 6 variables". */
export function debugLabel(s: DebugSnapshot): string {
  const top = s.frames[0];
  const vars = s.scopes[0]?.variables.length ?? 0;
  return ['Paused', top ? `${base(top.file)}:${top.line}` : undefined, s.exception ? (exceptionName(s.exception) ?? 'exception') : undefined, `${vars} ${vars === 1 ? 'variable' : 'variables'}`].filter(Boolean).join(' · ');
}

function variableLines(v: DebugVariable, indent = ''): string[] {
  const own = `${indent}${v.name}${v.type ? ` (${v.type})` : ''} = ${v.value}`;
  return [own, ...(v.children ?? []).map((c) => `${indent}  ${c.name}${c.type ? ` (${c.type})` : ''} = ${c.value}`)];
}

/** The text the agent gets: where it stopped, why, the call stack, the variables and the code around it. */
export function debugContext(s: DebugSnapshot, relative: (file: string) => string = (f) => f): { label: string; text: string } {
  const top = s.frames[0];
  const where = top ? `${top.file ? relative(top.file) : 'unknown source'}:${top.line}` : 'an unknown place';
  const out: string[] = [`The debugger (${s.session}${s.type ? `, ${s.type}` : ''}) is paused at ${where}${s.reason ? ` (reason: ${s.reason})` : ''}${s.thread ? ` in thread "${s.thread}"` : ''}.`];
  if (s.exception) {
    out.push(`Exception: ${[s.exception.id, s.exception.description].filter(Boolean).join(': ') || 'unknown'}`);
    if (s.exception.details) out.push(`\`\`\`\n${s.exception.details}\n\`\`\``);
  }
  if (s.frames.length) {
    const stack = s.frames.map((f, i) => `${i === 0 ? '→' : ' '} ${f.name}  ${f.file ? relative(f.file) : '?'}:${f.line}`);
    if (s.moreFrames) stack.push(`  … ${s.moreFrames} more ${s.moreFrames === 1 ? 'frame' : 'frames'}`);
    out.push(`Call stack (top first):\n\`\`\`\n${stack.join('\n')}\n\`\`\``);
  }
  for (const scope of s.scopes) {
    const lines = scope.variables.flatMap((v) => variableLines(v));
    if (scope.more) lines.push(`… ${scope.more} more not shown`);
    out.push(`${scope.name} of the paused frame (values cut short):\n\`\`\`\n${lines.join('\n') || '(none)'}\n\`\`\``);
  }
  if (s.source) {
    const width = String(s.source.first + s.source.lines.length).length;
    const code = s.source.lines.map((l, i) => {
      const n = s.source!.first + i;
      return `${n === s.source!.at ? '>' : ' '} ${String(n).padStart(width)} | ${l}`;
    });
    out.push(`${relative(s.source.file)} around line ${s.source.at} (> marks the paused line):\n\`\`\`\n${code.join('\n')}\n\`\`\``);
  }
  out.push('Values are as the debugger showed them at that moment; they may hold private data from the running program.');
  return { label: debugLabel(s), text: out.join('\n\n') };
}
