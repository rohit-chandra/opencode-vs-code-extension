import { useEffect, useRef } from 'preact/hooks';
import type { AvatarStyle } from '../../../src/shared/protocol';
import type { AvatarHandle } from '../avatar/index';
import type { Mood, WorkKind } from '../avatar/face';
import { takeReactions } from '../hooks';
import { send, store } from '../store';

let loading: Promise<void> | undefined;

/** The Three.js bundle is loaded on demand so the chat is interactive before it arrives. */
function loadAvatarBundle(): Promise<void> {
  if (window.OkiAvatar) return Promise.resolve();
  loading ??= new Promise<void>((resolve, reject) => {
    const src = document.getElementById('root')?.dataset.avatarSrc;
    if (!src) return reject(new Error('avatar bundle location missing'));
    const script = document.createElement('script');
    script.src = src;
    // Reuse the page's CSP nonce.
    script.nonce = (document.querySelector('script[nonce]') as HTMLScriptElement | null)?.nonce ?? '';
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('avatar bundle failed to load'));
    document.head.appendChild(script);
  });
  return loading;
}

/**
 * `accent`: the colour of the model's maker, which the companion takes; undefined keeps its own teal.
 * `onHandle`: told when the character is there to be moved about (and with `undefined` when it is gone).
 * `onReach`: told how wide (in canvas heights) a move needs the canvas to be (see `Options.onReach` in the avatar).
 */
export function Avatar({ mood, work, style, poke, accent, gaze, onHandle, onReach }: { mood: Mood; work: WorkKind; style: AvatarStyle; poke: number; accent?: string; /** Where he keeps looking instead of following the pointer; undefined lets him follow it again. */ gaze?: { x: number; y: number }; onHandle?: (handle: AvatarHandle | undefined) => void; onReach?: (aspect: number) => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const handle = useRef<AvatarHandle | undefined>(undefined);
  // The bundle loads asynchronously; keep the latest props so the avatar starts in the right state.
  const latest = useRef({ mood, style, work, accent, gaze });
  latest.current = { mood, style, work, accent, gaze };

  useEffect(() => {
    let cancelled = false;
    // Wait for an idle moment: the chat itself should be usable before the companion shows up.
    const idle = window.requestIdleCallback ?? ((cb: () => void) => setTimeout(cb, 60));
    idle(() => {
      loadAvatarBundle()
        .then(() => {
          if (cancelled || !canvas.current || !window.OkiAvatar) return;
          const light = document.body.classList.contains('vscode-light') || document.body.classList.contains('vscode-high-contrast-light');
          handle.current = window.OkiAvatar.mount(canvas.current, { style: latest.current.style, mood: latest.current.mood, light, onReach: (a) => onReach?.(a) });
          handle.current.setWork(latest.current.work);
          handle.current.setAccent(latest.current.accent);
          // Optional: an older avatar bundle has no held gaze and simply follows the pointer.
          if (latest.current.gaze) handle.current.setGaze?.(latest.current.gaze.x, latest.current.gaze.y);
          onHandle?.(handle.current);
          send({ type: 'avatarReady', renderer: handle.current.renderer });
        })
        .catch((err) => send({ type: 'log', level: 'warn', message: String(err) }));
    });
    // Text chunks make talking livelier.
    let seen = store.lastDelta;
    const off = store.subscribe(() => {
      if (store.lastDelta !== seen) {
        seen = store.lastDelta;
        handle.current?.pulse();
      }
    });
    return () => {
      cancelled = true;
      off();
      onHandle?.(undefined);
      handle.current?.dispose();
      handle.current = undefined;
    };
  }, []);

  useEffect(() => handle.current?.setMood(mood), [mood]);
  useEffect(() => handle.current?.setWork(work), [work]);
  useEffect(() => handle.current?.setStyle(style), [style]);
  useEffect(() => handle.current?.setAccent(accent), [accent]);
  useEffect(() => (gaze ? handle.current?.setGaze?.(gaze.x, gaze.y) : handle.current?.clearGaze?.()), [gaze?.x, gaze?.y]);
  useEffect(() => {
    if (poke) handle.current?.react('poke');
  }, [poke]);
  // Tool results that arrived with this render: a little cheer or a wince.
  useEffect(() => {
    for (const r of takeReactions()) handle.current?.react(r);
  });

  return <canvas ref={canvas} class="oki" data-mood={mood} role="img" aria-label={`Companion: ${mood}`} />;
}
