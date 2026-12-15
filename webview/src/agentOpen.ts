/**
 * Asking for the agent map from somewhere else in the chat (an agent's line in a reply), without
 * the components importing one another.
 */
export const OPEN_AGENTS = 'oh-open-agents';

let wanted: string | undefined;

/** Open the agent map on one agent's transcript. */
export function openAgentTranscript(id: string): void {
  wanted = id;
  window.dispatchEvent(new Event(OPEN_AGENTS));
}

/** The agent that was asked for, once. */
export function takeWantedAgent(): string | undefined {
  const id = wanted;
  wanted = undefined;
  return id;
}
