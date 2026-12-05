import type { EngineStatus } from './types';

/**
 * Where the model list of the active engine stands, so the picker can say what it is waiting
 * for instead of looking empty.
 *
 * - `loading`: the engine is starting or was asked, and there is no list to show yet.
 * - `checking`: the engine answered with no models; it is asked a few more times, because a
 *   server that has only just started may not have read its providers yet.
 * - `failed`: the engine could not be asked, after several tries. `detail` says why.
 * - `ready`: what is on screen is what the engine listed (possibly nothing).
 */
export type ModelListState = { state: 'ready' } | { state: 'loading' } | { state: 'checking' } | { state: 'failed'; detail: string };

/** Waits before asking again after the engine could not be asked: about a minute in all. */
export const FAILED_RETRY_MS: readonly number[] = [1000, 2000, 4000, 8000, 15_000, 30_000];
/** Waits before asking again after the engine listed no models at all. */
export const EMPTY_RETRY_MS: readonly number[] = [1000, 3000, 8000];

/** How long to wait before try number `attempt` (0 for the first retry), or undefined when it is time to give up. */
export function retryDelay(kind: 'failed' | 'empty', attempt: number): number | undefined {
  return (kind === 'failed' ? FAILED_RETRY_MS : EMPTY_RETRY_MS)[attempt];
}

/** What the model picker (and the model button) says when it has no models to show. */
export function modelListNote(list: ModelListState, engine: EngineStatus | undefined, label: string, loading: boolean): { text: string; retry: boolean; busy: boolean } {
  if (engine?.state === 'unavailable') return { text: `${label} did not start, so its models cannot be listed. ${engine.detail ?? ''}`.trim(), retry: true, busy: false };
  if (list.state === 'failed') return { text: `Could not load the models of ${label}. ${list.detail}`.trim(), retry: true, busy: false };
  if (engine?.state === 'starting') {
    const slow = engine.detail && engine.detail !== `Starting ${label}…` ? `${engine.detail} ` : `Starting ${label}… `;
    return { text: `${slow}Its models show up here as soon as it is running.`, retry: false, busy: true };
  }
  if (list.state === 'checking') return { text: `${label} has listed no models yet. Checking again… If you have not connected a provider, connect one to see its models here.`, retry: false, busy: true };
  if (list.state === 'loading' || loading) return { text: `Loading the models of ${label}… They show up here by themselves.`, retry: false, busy: true };
  return { text: 'No models yet. Connect a provider to see its models here.', retry: false, busy: false };
}
