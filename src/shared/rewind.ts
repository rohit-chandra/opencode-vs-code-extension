import type { ChatMessage, EngineCapabilities } from './types';

/** Tools that write files, as the engines name them (Claude Code, opencode, Codex, Direct BYOK). */
const EDIT_TOOL = /^(write|edit|multiedit|multi_edit|notebookedit|apply_patch|patch|str_replace_editor|write_file|edit_file|create_file)$/i;
const PATH_KEYS = ['file_path', 'filePath', 'path', 'notebook_path', 'target_file'];

/**
 * Files the agent's editing tools wrote from `messageId` on, in the order they were first
 * touched. It is what a rewind to that message is expected to put back; files changed only
 * by shell commands are not in it, and most engines do not restore those either.
 */
export function filesChangedFrom(messages: ChatMessage[], messageId: string): string[] {
  const at = messages.findIndex((m) => m.id === messageId);
  if (at < 0) return [];
  const seen = new Set<string>();
  for (const m of messages.slice(at)) {
    for (const p of m.parts) {
      if (p.type !== 'tool' || !EDIT_TOOL.test(p.tool) || p.status === 'error') continue;
      const input = p.input && typeof p.input === 'object' ? (p.input as Record<string, unknown>) : {};
      for (const k of PATH_KEYS) {
        const v = input[k];
        if (typeof v === 'string' && v) {
          seen.add(v);
          break;
        }
      }
    }
  }
  return [...seen];
}

export interface MessageActions {
  fork: boolean;
  rewind: boolean;
  /** Why nothing is offered, when the engine could in principle. */
  why?: string;
}

/** Which of "fork from here" and "rewind code to here" a user message offers. */
export function messageActions(caps: EngineCapabilities, message: ChatMessage, busy: boolean): MessageActions {
  if (message.role !== 'user' || message.id.startsWith('local_')) return { fork: false, rewind: false };
  if (!caps.forkAt && !caps.rewind) return { fork: false, rewind: false };
  if (busy) return { fork: false, rewind: false, why: 'Wait for the reply to finish, or stop it, first.' };
  if (caps.checkpointed && !message.checkpoint) return { fork: false, rewind: false, why: 'No restore point was recorded for this message (it was sent before this version, or the reply never started).' };
  return { fork: caps.forkAt, rewind: caps.rewind };
}

/** The text of a user message, to put back into the prompt box after a fork. */
export function promptText(message: ChatMessage): string {
  return message.parts
    .filter((p): p is Extract<ChatMessage['parts'][number], { type: 'text' }> => p.type === 'text')
    .map((p) => p.text)
    .join('\n\n');
}
