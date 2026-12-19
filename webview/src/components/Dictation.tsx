import type { RefObject } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { ViewState } from '../../../src/shared/protocol';
import {
  BYOK_PROVIDERS,
  MODEL_INFO,
  NO_GESTURE,
  RIBBON_H,
  RIBBON_STILL,
  RIBBON_W,
  VOICE_MARKETPLACE_URL,
  VOICE_MODEL_IDS,
  applyVoiceText,
  cancelDraft,
  downloadWave,
  clockLabel,
  draftView,
  finishDraft,
  gestureDown,
  gestureUp,
  isDictationKey,
  modelFor,
  ribbonPaths,
  shouldAutoSend,
  sizeLabel,
  smoothLevel,
  startDraft,
} from '../../../src/shared/voice';
import type { DictationAction, DictationDraft, DictationLine, DictationView, StopReason, VoiceModel, VoiceModelId } from '../../../src/shared/voice';
import { IconCheck, IconClose, IconMic, IconWarn } from '../icons';
import { send, store } from '../store';
import { Sheet } from './Panels';
import '../styles/dictation.css';

export const act = (action: DictationAction): void => send({ type: 'dictation', action });
const openUrl = (url: string) => send({ type: 'openExternal', url });

/** The microphone's level, straight from the add-on's events: the ribbon reads it every frame, nothing re-renders for it. */
const live = { level: 0 };
store.onHostMessage((m) => {
  if (m.type === 'voice' && m.event.type === 'level') live.level = m.event.value;
  if (m.type === 'voice' && m.event.type === 'stopped') live.level = 0;
});

const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

/* ------------------------------------------------------------------ ribbon */

/**
 * The aurora ribbon: three glowing bands mirrored around the centre line, orange to rose to
 * violet, that swell with the voice and settle into a calm thread in pauses. Drawn with
 * requestAnimationFrame only while it is on screen (a recording); held still for reduce motion.
 */
export function Ribbon() {
  const svg = useRef<SVGSVGElement>(null);
  const glow = useRef<SVGPathElement>(null);
  const back = useRef<SVGPathElement>(null);
  const middle = useRef<SVGPathElement>(null);
  const front = useRef<SVGPathElement>(null);
  const still = reducedMotion();
  const first = ribbonPaths(still ? 1 : 0, still ? RIBBON_STILL : 0.1);
  useEffect(() => {
    const draw = (t: number, amp: number) => {
      const p = ribbonPaths(t, amp);
      glow.current?.setAttribute('d', p.glow);
      back.current?.setAttribute('d', p.back);
      middle.current?.setAttribute('d', p.middle);
      front.current?.setAttribute('d', p.front);
      if (svg.current) svg.current.dataset.amp = amp.toFixed(3);
    };
    if (still) return draw(1, RIBBON_STILL);
    let amp = 0.15;
    let raf = 0;
    const step = (now: number) => {
      amp = smoothLevel(amp, live.level);
      draw(now / 1000, amp);
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, []);
  return (
    <svg ref={svg} class="dict-ribbon" width={RIBBON_W} height={RIBBON_H} viewBox={`0 0 ${RIBBON_W} ${RIBBON_H}`} preserveAspectRatio="none" aria-hidden="true" data-amp={still ? String(RIBBON_STILL) : '0.100'}>
      <defs>
        <linearGradient id="ohRib" x1="0" x2="1" y1="0" y2="0">
          <stop offset="0" stop-color="#D97757" stop-opacity="0" />
          <stop offset="0.22" stop-color="#ff9a5c" />
          <stop offset="0.55" stop-color="#ef6f93" />
          <stop offset="0.82" stop-color="#a27bff" />
          <stop offset="1" stop-color="#a27bff" stop-opacity="0" />
        </linearGradient>
        <filter id="ohGlow" x="-20%" y="-80%" width="140%" height="260%">
          <feGaussianBlur stdDeviation="2.4" />
        </filter>
      </defs>
      <path ref={glow} d={first.glow} fill="url(#ohRib)" opacity="0.7" filter="url(#ohGlow)" />
      <path ref={back} d={first.back} fill="url(#ohRib)" opacity="0.45" />
      <path ref={middle} d={first.middle} fill="url(#ohRib)" opacity="0.6" />
      <path ref={front} d={first.front} fill="url(#ohRib)" opacity="0.85" />
    </svg>
  );
}

function Clock({ since }: { since: number }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, []);
  return <span class="dict-time">{clockLabel(Date.now() - since)}</span>;
}

/** The mic while recording: a red dot, the ribbon, the time and Stop, in one pill. Click stops and keeps the text. */
export function DictationPill({ d }: { d: DictationView }) {
  const rec = d.recording!;
  return (
    <button type="button" class="dict-pill" aria-label="Stop dictation and keep the text" title="Stop and keep the text · Esc cancels" onClick={() => act({ kind: 'stop', cancel: false })}>
      <span class="dict-dot" aria-hidden="true" />
      <Ribbon />
      <Clock since={rec.startedAt} />
      <span class="dict-stop" aria-hidden="true">
        <span />
      </span>
    </button>
  );
}

export function MicButton({ d }: { d: DictationView }) {
  const bad = d.line?.level === 'error';
  const title = d.download ? 'Getting the speech model…' : `Dictate · ${d.shortcut} · hold to talk`;
  return (
    <button type="button" class={`icon-btn mic-btn ${bad ? 'bad' : ''} ${d.download ? 'waiting' : ''}`} aria-label="Dictate" title={title} aria-disabled={!!d.download} onClick={() => !d.download && act({ kind: 'mic' })}>
      <IconMic />
    </button>
  );
}

/* ------------------------------------------------------- lines in the box */

export function DictationLineView({ line }: { line: DictationLine }) {
  return (
    <div class={`dict-line ${line.level}`} role={line.level === 'error' ? 'alert' : 'status'}>
      {line.level !== 'info' && <IconWarn size={13} />}
      <span class="dict-line-text">
        {line.text}
        {line.hint && <span class="dict-hint"> {line.hint}</span>}
        {line.fix && (
          <>
            {' '}
            <button type="button" class="link-btn dict-fix" onClick={() => act({ kind: 'fix' })}>
              {line.fix.label}
            </button>
          </>
        )}
      </span>
      <button type="button" class="icon-btn dict-line-x" aria-label="Dismiss" title="Dismiss" onClick={() => act({ kind: 'dismissLine' })}>
        <IconClose size={11} />
      </button>
    </div>
  );
}

/** The two waves of the download ribbon, drawn once (wide enough for a maximised editor tab). */
const DL_FRONT = downloadWave(3200, 80, 7, 13);
const DL_BACK = downloadWave(3200, 60, 4.5, 13);

/**
 * The speech model's download: the recording pill's aurora ribbon drawn across the message box,
 * alive up to how far the download is, a thin thread ahead and a breathing spark at its front.
 * Only CSS moves it (`dictation.css`); with reduce motion it holds still.
 */
export function DownloadBar({ d }: { d: DictationView }) {
  const dl = d.download!;
  const pct = Math.max(0, Math.min(100, Math.floor((dl.received / Math.max(1, dl.total)) * 100)));
  return (
    <div class="dict-download" role="status" aria-label={`Getting the speech model, ${pct}%`}>
      <div class="dict-dl-row">
        <span>Getting the speech model</span>
        <span class="dict-dl-pct">
          {pct}% of {sizeLabel(dl.total)}
        </span>
        <button type="button" class="link-btn" onClick={() => act({ kind: 'cancelDownload' })}>
          Cancel
        </button>
      </div>
      <div class="dict-dl-track" aria-hidden="true">
        <div class="dict-dl-wave" style={{ width: `${pct}%` }}>
          <svg class="dict-dl-front" width="3200" height="26">
            <defs>
              <linearGradient id="dict-dl-grad" x1="0" x2="520" gradientUnits="userSpaceOnUse" spreadMethod="reflect">
                <stop offset="0" stop-color="var(--dict-orange)" />
                <stop offset="0.5" stop-color="var(--dict-rose)" />
                <stop offset="1" stop-color="var(--dict-violet)" />
              </linearGradient>
            </defs>
            <path d={DL_FRONT} class="dict-dl-glow" />
            <path d={DL_FRONT} class="dict-dl-line" />
          </svg>
          <svg class="dict-dl-back" width="3200" height="26">
            <path d={DL_BACK} />
          </svg>
        </div>
        <span class="dict-dl-spark" style={{ left: `${pct}%` }} />
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ cards */

function modelOf(d: DictationView, id: VoiceModelId): { name: string; sizeBytes: number; model?: VoiceModel } {
  const model = d.status?.models.find((m) => m.id === id);
  return { name: model?.name ?? MODEL_INFO[id].name, sizeBytes: model?.sizeBytes ?? MODEL_INFO[id].sizeBytes, model };
}

/** The model a recording on this computer will use (another language picks the multilingual one). */
function chosenModel(d: DictationView): VoiceModelId {
  return modelFor(d.settings.model, d.settings.language || d.vscodeLanguage);
}

/**
 * Over the message box, like the other popups: the add-on is missing (install it only on this
 * click), or the speech model is. A close button and Esc close it.
 */
export function DictationCard({ s }: { s: ViewState }) {
  const d = s.dictation;
  const card = d.card;
  // OpenHub Voice was installed from this card: the next step says so.
  // Worked out while rendering, so the first frame of the model card already says it.
  const was = useRef(d.addon);
  const justInstalled = useRef(false);
  if (was.current !== d.addon) {
    if (was.current === 'installing' && d.addon === 'present') justInstalled.current = true;
    was.current = d.addon;
  }
  if (!card) justInstalled.current = false;
  const installed = justInstalled.current;
  const close = () => act(card === 'model' ? { kind: 'model', answer: 'later' } : { kind: 'offer', answer: 'close' });
  useLayoutEffect(() => {
    if (!card) return;
    const esc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      close();
    };
    window.addEventListener('keydown', esc, true);
    return () => window.removeEventListener('keydown', esc, true);
  }, [card]);
  if (!card) return null;
  const model = modelOf(d, chosenModel(d));
  const size = sizeLabel(model.sizeBytes);
  if (card === 'addon') {
    const installing = d.addon === 'installing';
    const failed = d.addon === 'failed';
    const title = installing ? 'Installing OpenHub Voice…' : failed ? 'OpenHub Voice could not be installed' : 'Dictation needs one more piece';
    return (
      <div class="dict-card" role="dialog" aria-label={title}>
        <div class="dict-card-title">
          {installing ? <span class="spinner" /> : <IconMic size={15} />}
          <span>{title}</span>
          <button type="button" class="icon-btn dict-close" aria-label="Close" title="Close (Esc)" onClick={close}>
            <IconClose />
          </button>
        </div>
        <div class="dict-card-body">
          {installing ? (
            <p>VS Code is installing it on this computer. In WSL, SSH or a container it goes on your own machine, where the microphone is. No reload needed.</p>
          ) : failed ? (
            <p class="dict-error">{d.addonError ?? 'VS Code did not say why.'} You can install it from the Marketplace page instead.</p>
          ) : (
            <ul>
              <li>
                <b>OpenHub Voice</b>, a separate extension by the same publisher, open source. It only records the microphone while you dictate.
              </li>
              <li>Then a speech model: free on this computer ({size}, asked next), or your own key.</li>
            </ul>
          )}
          {!installing && <p class="dict-foot">VS Code doesn’t let a chat panel use the microphone, so recording needs this add-on. Nothing is installed unless you choose.</p>}
        </div>
        <div class="dict-card-actions">
          <button type="button" class="btn primary" disabled={installing} onClick={() => act({ kind: 'offer', answer: 'install' })}>
            {failed ? 'Try again' : 'Install OpenHub Voice'}
          </button>
          <button type="button" class="btn" onClick={() => act({ kind: 'offer', answer: 'marketplace' })}>
            See it on the Marketplace
          </button>
          <button type="button" class="btn quiet" onClick={close}>
            Cancel
          </button>
        </div>
      </div>
    );
  }
  const licence = model.model?.licence;
  return (
    <div class="dict-card" role="dialog" aria-label="Dictation needs a speech model">
      <div class="dict-card-title">
        <IconMic size={15} />
        <span>Dictation needs a speech model</span>
        <button type="button" class="icon-btn dict-close" aria-label="Close" title="Close (Esc)" onClick={close}>
          <IconClose />
        </button>
      </div>
      <div class="dict-card-body">
        {installed && (
          <p class="dict-ok">
            <IconCheck size={12} /> OpenHub Voice is installed.
          </p>
        )}
        <p>A one-time download of {size}. It runs on this computer: your voice is never sent anywhere, and no key or account is needed.</p>
      </div>
      <div class="dict-card-actions">
        <button type="button" class="btn primary" onClick={() => act({ kind: 'model', answer: 'download' })}>
          Download
        </button>
        <button type="button" class="btn" onClick={() => act({ kind: 'model', answer: 'byok' })}>
          Use my own API key
        </button>
        <button type="button" class="btn quiet" onClick={close}>
          Not now
        </button>
      </div>
      {licence && (
        <p class="dict-licence">
          {model.name} ·{' '}
          <button type="button" class="link-btn" onClick={() => openUrl(licence.url)}>
            {licence.name}
          </button>
          {licence.notice && <span class="dict-notice">{licence.notice}</span>}
        </p>
      )}
    </div>
  );
}

/** The welcome screen's one line about dictation, shown until the user answers it. */
export function DictationOffer({ s }: { s: ViewState }) {
  const d = s.dictation;
  if (!d.welcome || !d.settings.showButton || d.card) return null;
  return (
    <div class="dict-offer" role="region" aria-label="Dictation">
      <div class="dict-offer-title">
        <IconMic size={13} />
        <span>Talk instead of typing</span>
        <span class="dict-optional">optional</span>
      </div>
      <p>Needs the free OpenHub Voice add-on. Nothing is installed unless you choose.</p>
      <div class="dict-offer-actions">
        <button type="button" class="btn small primary" onClick={() => act({ kind: 'offer', answer: 'show' })}>
          Add dictation…
        </button>
        <button type="button" class="btn small quiet" title="Ask again in a week" onClick={() => act({ kind: 'offer', answer: 'later' })}>
          Not now
        </button>
        <button type="button" class="btn small quiet" title="The mic and the / menu still offer it" onClick={() => act({ kind: 'offer', answer: 'never' })}>
          Don’t show again
        </button>
      </div>
    </div>
  );
}

/* --------------------------------------------------------- the text in the box */

/** The grey words of a recording, drawn over the message box (a textarea has one colour). */
export function DictationMirror({ input, text, range }: { input: RefObject<HTMLTextAreaElement | null>; text: string; range: { start: number; end: number } }) {
  const [box, setBox] = useState<{ top: number; left: number; width: number; height: number; scroll: number; style: Record<string, string> }>();
  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    const cs = getComputedStyle(el);
    const style: Record<string, string> = {};
    for (const k of ['fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'borderTopWidth', 'borderLeftWidth', 'whiteSpace', 'wordBreak', 'overflowWrap', 'tabSize'] as const) style[k] = cs[k];
    setBox({ top: el.offsetTop, left: el.offsetLeft, width: el.offsetWidth + 4, height: el.offsetHeight, scroll: el.scrollTop, style });
  }, [text, range.start, range.end]);
  if (!box) return null;
  return (
    <div class="secret-mirror dict-mirror" aria-hidden="true" style={{ top: `${box.top}px`, left: `${box.left}px`, width: `${box.width}px`, height: `${box.height}px`, ...box.style, borderStyle: 'solid', borderColor: 'transparent' }}>
      <div style={{ transform: `translateY(${-box.scroll}px)` }}>
        {text.slice(0, range.start)}
        <span class="dict-interim">{text.slice(range.start, range.end)}</span>
        {text.slice(range.end)}
      </div>
    </div>
  );
}

/**
 * Dictation's part of the message box: merges what the add-on hears into the text at the cursor
 * (the draft around it is kept), puts the box back on Esc, sends when the setting says so, and
 * reads the shortcut (a tap starts or stops, a hold of 350 ms or more is push-to-talk).
 */
export function useDictation(s: ViewState, input: RefObject<HTMLTextAreaElement | null>, text: string, setText: (t: string) => void, autoSend: RefObject<((text: string) => void) | undefined>) {
  const draft = useRef<DictationDraft | undefined>(undefined);
  const caret = useRef<number | undefined>(undefined);
  const [interim, setInterim] = useState<{ start: number; end: number }>();
  const gesture = useRef(NO_GESTURE);
  const lastKey = useRef(0);
  const rec = s.dictation.recording;

  const ensure = (sessionId: string): DictationDraft => {
    if (draft.current?.sessionId !== sessionId) {
      const el = input.current;
      const value = el?.value ?? text;
      draft.current = startDraft(sessionId, value, el && document.activeElement === el ? el.selectionEnd : value.length);
    }
    return draft.current;
  };
  const show = (d: DictationDraft) => {
    const v = draftView(d);
    caret.current = v.caret;
    setText(v.text);
    setInterim(v.interimEnd > v.interimStart ? { start: v.interimStart, end: v.interimEnd } : undefined);
  };
  /** The recording is over: keep its words; `reason` from the add-on decides whether it is sent. */
  const finish = (reason?: StopReason) => {
    const d = draft.current;
    if (!d) return;
    draft.current = undefined;
    setInterim(undefined);
    const f = finishDraft(d);
    caret.current = f.caret;
    setText(f.text);
    if (reason && shouldAutoSend(store.state.dictation.settings.whenStopped, reason, f.heard)) setTimeout(() => autoSend.current?.(f.text), 0);
  };
  const restore = () => {
    const d = draft.current;
    if (!d) return;
    draft.current = undefined;
    setInterim(undefined);
    caret.current = d.before.length;
    setText(cancelDraft(d));
  };
  const cancel = () => {
    restore();
    act({ kind: 'stop', cancel: true });
  };

  useEffect(
    () =>
      store.onHostMessage((m) => {
        if (m.type === 'dictateKey') {
          // VS Code's keybinding fires for the key the webview has just read itself: once is enough.
          if (Date.now() - lastKey.current > 400) act({ kind: 'mic' });
          return;
        }
        if (m.type !== 'voice') return;
        const e = m.event;
        if (e.type === 'partial' || e.type === 'final') {
          if (store.state.dictation.recording?.sessionId !== e.sessionId) return;
          const d = applyVoiceText(ensure(e.sessionId), e);
          draft.current = d;
          show(d);
        }
        if (e.type === 'stopped' && draft.current?.sessionId === e.sessionId) {
          if (e.reason === 'cancel') restore();
          else finish(e.reason);
        }
      }),
    [],
  );
  // A recording that starts takes the box as it is; one that ends without a word from the add-on keeps the text.
  useLayoutEffect(() => {
    if (rec) ensure(rec.sessionId);
    else if (draft.current) finish();
  }, [rec?.sessionId]);
  useLayoutEffect(() => {
    const el = input.current;
    if (caret.current === undefined || !el) return;
    el.setSelectionRange(caret.current, caret.current);
    caret.current = undefined;
  }, [text]);
  // Esc cancels wherever the focus is, before anything else sees it (it would stop a running reply).
  useLayoutEffect(() => {
    if (!rec) return;
    const esc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      cancel();
    };
    window.addEventListener('keydown', esc, true);
    return () => window.removeEventListener('keydown', esc, true);
  }, [rec?.sessionId]);
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (!isDictationKey(e)) return;
      e.preventDefault();
      if (e.repeat) return;
      const now = Date.now();
      lastKey.current = now;
      const r = gestureDown(gesture.current, !!store.state.dictation.recording, now);
      gesture.current = r.gesture;
      if (r.action === 'start') act({ kind: 'mic' });
      if (r.action === 'stop') act({ kind: 'stop', cancel: false });
    };
    const up = (e: KeyboardEvent) => {
      if (gesture.current.down === undefined || !(e.code === 'Space' || e.key === ' ' || e.key === 'Control' || e.key === 'Shift')) return;
      const r = gestureUp(gesture.current, Date.now());
      gesture.current = r.gesture;
      if (r.action === 'stop') act({ kind: 'stop', cancel: false });
    };
    const blur = () => (gesture.current = NO_GESTURE);
    window.addEventListener('keydown', down, true);
    window.addEventListener('keyup', up, true);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('keydown', down, true);
      window.removeEventListener('keyup', up, true);
      window.removeEventListener('blur', blur);
    };
  }, []);
  return { recording: !!rec, interim: rec ? interim : undefined };
}

/* ------------------------------------------------------------------ sheet */

/** Languages offered when the multilingual model does not list its own. */
const LANGUAGES = ['en', 'hi', 'es', 'fr', 'de', 'pt', 'it', 'nl', 'pl', 'ru', 'uk', 'tr', 'ar', 'he', 'ja', 'ko', 'zh', 'vi', 'id', 'th', 'sv', 'da', 'fi', 'no', 'cs', 'el', 'ro', 'hu', 'bn', 'ta', 'te', 'mr'];
function languageName(code: string): string {
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(code) ?? code;
  } catch {
    return code;
  }
}

/** `/` › Customize › Dictation: where speech becomes text, the model, the language, the key, the add-on. */
export function DictationSheet({ s, onClose }: { s: ViewState; onClose: () => void }) {
  const d = s.dictation;
  const st = d.settings;
  useEffect(() => act({ kind: 'refresh' }), []);
  const set = (settings: Extract<DictationAction, { kind: 'set' }>['settings']) => act({ kind: 'set', settings });
  const here = d.addon === 'present';
  const multi = d.status?.models.find((m) => m.id === 'nemotron-multi')?.languages.filter((l) => l !== '*');
  const langs = [...new Set([...(multi?.length ? multi : LANGUAGES), ...(st.language && st.language !== 'auto' ? [st.language] : [])])];
  const provider = BYOK_PROVIDERS[st.byok.provider];
  return (
    <Sheet title="Dictation" onClose={onClose}>
      <div class="dict-sheet">
        <div class="dict-addon-row">
          <span class="dict-addon-name">OpenHub Voice</span>
          {here ? (
            <span class="dict-state ok">Installed{d.status?.version ? ` · ${d.status.version}` : ''}</span>
          ) : d.addon === 'installing' ? (
            <span class="dict-state">Installing…</span>
          ) : (
            <>
              <span class="dict-state warn">Not installed</span>
              <button type="button" class="btn small" onClick={() => act({ kind: 'offer', answer: 'show' })}>
                Add…
              </button>
            </>
          )}
        </div>

        <fieldset class="dict-group">
          <legend>Where speech becomes text</legend>
          <button type="button" role="radio" aria-checked={st.source === 'local'} class={`dict-choice ${st.source === 'local' ? 'on' : ''}`} onClick={() => set({ source: 'local' })}>
            <span class="radio-dot" aria-hidden="true" />
            <span class="dict-choice-text">
              <span class="dict-choice-name">
                On this computer <span class="dict-free">free</span>
              </span>
              <span class="dict-choice-note">No key, no account. Your voice never leaves the machine.</span>
            </span>
          </button>
          <button type="button" role="radio" aria-checked={st.source === 'byok'} class={`dict-choice ${st.source === 'byok' ? 'on' : ''}`} onClick={() => set({ source: 'byok' })}>
            <span class="radio-dot" aria-hidden="true" />
            <span class="dict-choice-text">
              <span class="dict-choice-name">Your own key</span>
              <span class="dict-choice-note">OpenAI, Groq or any compatible endpoint. Audio is sent to that service.</span>
            </span>
          </button>
        </fieldset>

        {st.source === 'local' ? (
          <fieldset class="dict-group">
            <legend>Model</legend>
            {VOICE_MODEL_IDS.map((id) => {
              const m = modelOf(d, id);
              const ready = !!m.model?.installed;
              const loading = d.download?.id === id;
              const pct = loading ? Math.floor((d.download!.received / Math.max(1, d.download!.total)) * 100) : 0;
              return (
                <div class={`dict-model ${st.model === id ? 'on' : ''}`} key={id} data-model={id}>
                  <button type="button" role="radio" aria-checked={st.model === id} class="dict-model-pick" onClick={() => set({ model: id })}>
                    <span class="dict-choice-name">{m.name}</span>
                    <span class="dict-choice-note">{MODEL_INFO[id].note}</span>
                    {m.model?.licence && <span class="dict-choice-note">Licence: {m.model.licence.name}</span>}
                  </button>
                  <span class="dict-model-state">
                    {!here ? (
                      <span class="dict-state">{sizeLabel(m.sizeBytes)}</span>
                    ) : loading ? (
                      <span class="dict-state">{pct}%</span>
                    ) : ready ? (
                      <>
                        <span class="dict-state ok">Ready · {sizeLabel(m.sizeBytes)}</span>
                        <button type="button" class="link-btn" onClick={() => act({ kind: 'removeModel', id })}>
                          Remove
                        </button>
                      </>
                    ) : (
                      <button type="button" class="link-btn dict-dl" disabled={!!d.download} onClick={() => act({ kind: 'download', id })}>
                        Download {sizeLabel(m.sizeBytes)}
                      </button>
                    )}
                  </span>
                </div>
              );
            })}
            <label class="dict-check">
              <input type="checkbox" checked={st.autoFallback} onChange={(e) => set({ autoFallback: e.currentTarget.checked })} />
              <span>Switch to the light model by itself when this computer can’t keep up</span>
            </label>
          </fieldset>
        ) : (
          <fieldset class="dict-group">
            <legend>Service</legend>
            <label class="dict-field">
              <span>Provider</span>
              <select class="field-input" value={st.byok.provider} onChange={(e) => set({ byok: { provider: e.currentTarget.value as typeof st.byok.provider } })}>
                {(Object.keys(BYOK_PROVIDERS) as (keyof typeof BYOK_PROVIDERS)[]).map((p) => (
                  <option value={p} key={p}>
                    {BYOK_PROVIDERS[p].name}
                    {p === st.byok.provider && d.key.shared ? ' · key already saved in OpenHub' : ''}
                  </option>
                ))}
              </select>
            </label>
            {st.byok.provider === 'custom' && (
              <label class="dict-field">
                <span>Endpoint</span>
                <input type="text" class="field-input" placeholder="https://example.com/v1" value={st.byok.baseUrl} onChange={(e) => set({ byok: { baseUrl: e.currentTarget.value.trim() } })} />
              </label>
            )}
            <label class="dict-field">
              <span>Model</span>
              <input type="text" class="field-input" placeholder={provider.model || 'whisper-1'} value={st.byok.model} onChange={(e) => set({ byok: { model: e.currentTarget.value.trim() } })} />
            </label>
            <div class="dict-key">
              <span>{d.key.saved ? (d.key.shared ? `Uses the ${provider.name} key saved in OpenHub` : 'Key saved for dictation') : 'No key yet'}</span>
              <button type="button" class="btn small" onClick={() => act({ kind: 'key' })}>
                {d.key.saved ? 'Replace…' : 'Add key…'}
              </button>
            </div>
            <p class="dict-notice-box">Your voice is sent to this service and billed to your key. Text arrives after each pause, not word by word. Without a speech model on this computer, OpenHub Voice first gets a 644 KB voice-detection file from GitHub, once.</p>
          </fieldset>
        )}

        <fieldset class="dict-group">
          <legend>Microphone</legend>
          <div class="dict-test">
            <button type="button" class="btn small" disabled={!here || !!d.test?.running} onClick={() => act({ kind: 'test' })}>
              {d.test?.running ? 'Listening…' : 'Test with a short recording'}
            </button>
            {d.test && !d.test.running && (
              <span class={`dict-test-result ${d.test.ok ? 'ok' : 'bad'}`} role="status">
                {d.test.error ? d.test.error : d.test.mic === 'denied' ? 'VS Code may not use the microphone.' : d.test.mic === 'none' ? 'No microphone found.' : d.test.ok ? 'Heard you' : 'Nothing heard'}
                {!d.test.error && d.test.mic !== 'denied' && d.test.mic !== 'none' && (
                  <span class="dict-meter" aria-label={`Loudest: ${Math.round(d.test.peak * 100)}%`}>
                    <span style={{ width: `${Math.round(d.test.peak * 100)}%` }} />
                  </span>
                )}
              </span>
            )}
            {d.test && !d.test.running && d.test.message && <span class="dict-test-msg">{d.test.message}</span>}
          </div>
        </fieldset>

        <div class="dict-rows">
          <label class="dict-row">
            <span>Language</span>
            <select class="field-input" value={st.language} onChange={(e) => set({ language: e.currentTarget.value })}>
              <option value="">Same as VS Code ({languageName(d.vscodeLanguage)})</option>
              <option value="auto">Detect it</option>
              {langs.map((l) => (
                <option value={l} key={l}>
                  {languageName(l)}
                </option>
              ))}
            </select>
          </label>
          <label class="dict-row">
            <span>When I stop</span>
            <select class="field-input" value={st.whenStopped} onChange={(e) => set({ whenStopped: e.currentTarget.value === 'send' ? 'send' : 'keep' })}>
              <option value="keep">Keep the text in the box</option>
              <option value="send">Send it (3 words or more)</option>
            </select>
          </label>
          <div class="dict-row">
            <span>Shortcut</span>
            <span class="dict-shortcut">
              <kbd>{d.shortcut}</kbd>
              <button type="button" class="link-btn" onClick={() => act({ kind: 'keybindings' })}>
                Change…
              </button>
            </span>
          </div>
          <label class="dict-check">
            <input type="checkbox" checked={st.useHotwords} onChange={(e) => set({ useHotwords: e.currentTarget.checked })} />
            <span>Use the project and branch names as hints</span>
          </label>
          <label class="dict-check">
            <input type="checkbox" checked={st.showButton} onChange={(e) => set({ showButton: e.currentTarget.checked })} />
            <span>Show the mic button</span>
          </label>
        </div>

        <p class="sheet-foot">OpenHub itself sends no audio anywhere. On this computer, the add-on turns speech into text locally. With your own key, the key is handed to the add-on for one recording at a time and never written to settings or logs. Dictated text goes through the same secret check as typed text when you send it.</p>
        {here && (
          <div class="dict-leave">
            {VOICE_MODEL_IDS.filter((id) => d.status?.models.find((m) => m.id === id)?.installed).length > 0 && (
              <span class="dict-hint">Remove a model with Remove next to it.</span>
            )}
            <button type="button" class="btn small quiet" onClick={() => act({ kind: 'uninstall' })}>
              Uninstall add-on
            </button>
            <button type="button" class="link-btn" onClick={() => openUrl(VOICE_MARKETPLACE_URL)}>
              Marketplace page
            </button>
          </div>
        )}
      </div>
    </Sheet>
  );
}

export { chosenModel };

/** Whether the view is narrow (340 px or less), following the panel as it is resized. */
export function useNarrow(query = '(max-width: 340px)'): boolean {
  const [narrow, setNarrow] = useState(() => typeof matchMedia === 'function' && matchMedia(query).matches);
  useEffect(() => {
    if (typeof matchMedia !== 'function') return;
    const m = matchMedia(query);
    const on = () => setNarrow(m.matches);
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, [query]);
  return narrow;
}
