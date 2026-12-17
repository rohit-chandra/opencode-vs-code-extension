import { useEffect, useRef, useState } from 'preact/hooks';
import type { PlanDoc } from '../../../src/shared/plan';
import type { PermissionRequest, QuestionRequest } from '../../../src/shared/types';
import { send } from '../store';
import { McpFormCard } from './McpForm';
import { PlanCard } from './Plan';
import { DangerCard } from './Guard';

/** The message box: answering a prompt hands the keyboard back to it. */
const messageBox = (): HTMLTextAreaElement | null => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]');
/** A key press (not a click) this soon after a prompt appears is a stray key meant for something else. */
const ARM_MS = 900;
const REPLIES = [
  { reply: 'once', label: 'Allow once', key: '1' },
  { reply: 'always', label: 'Always allow', key: '2' },
  { reply: 'reject', label: 'Deny', key: '3' },
] as const;

/**
 * Permission and question prompts raised by the agent, an MCP server's form, and the plan
 * that waits; pinned above the composer until answered. A plan's request is answered from
 * its card and document, not drawn as a question.
 * A prompt never takes the focus: what you are typing stays in the message box, and Enter or a
 * number typed there does not answer it. Alt+1, Alt+2 and Alt+3 answer the first permission.
 */
export function Requests({ permissions, questions: all, plan }: { permissions: PermissionRequest[]; questions: QuestionRequest[]; plan?: PlanDoc }) {
  const questions = all.filter((q) => !q.plan);
  const showPlan = !!plan && plan.status !== 'approved';
  const first = permissions[0];
  useEffect(() => {
    if (!first) return;
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const r = REPLIES.find((x) => e.code === `Digit${x.key}` || e.code === `Numpad${x.key}`);
      // A dangerous command is answered with the mouse, except Deny.
      if (!r || (first.danger && r.reply !== 'reject')) return;
      e.preventDefault();
      answer(first.id, r.reply);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [first?.id]);
  if (permissions.length === 0 && questions.length === 0 && !showPlan) return null;
  return (
    <div class="requests">
      {showPlan && <PlanCard plan={plan} />}
      {permissions.map((p, i) => (
        <Permission key={p.id} request={p} first={i === 0} />
      ))}
      {questions.map((q) => (q.form ? <McpFormCard key={q.id} request={q} /> : <Question key={q.id} request={q} />))}
    </div>
  );
}

function answer(requestId: string, reply: 'once' | 'always' | 'reject'): void {
  send({ type: 'permissionReply', requestId, reply });
  messageBox()?.focus();
}

function Permission({ request: p, first }: { request: PermissionRequest; first: boolean }) {
  const shownAt = useRef(Date.now());
  // `detail` is 0 for a button pressed with Enter or Space: one that comes right after the prompt appeared was meant for something else.
  const onPress = (e: MouseEvent, reply: 'once' | 'always' | 'reject') => {
    if (e.detail === 0 && Date.now() - shownAt.current < ARM_MS) return;
    answer(p.id, reply);
  };
  if (p.danger) return <DangerCard request={p} danger={p.danger} onAnswer={onPress} />;
  return (
    <div class="request" role="alertdialog" aria-label={p.title}>
      <div class="request-title">{p.title}</div>
      {p.detail && <pre class="request-detail">{p.detail}</pre>}
      <div class="request-actions">
        {REPLIES.map((r) => (
          <button
            type="button"
            key={r.reply}
            class={`btn ${r.reply === 'once' ? 'primary' : r.reply === 'reject' ? 'quiet' : ''}`}
            title={first ? `${r.label} (Alt+${r.key})` : undefined}
            aria-keyshortcuts={first ? `Alt+${r.key}` : undefined}
            onClick={(e) => onPress(e, r.reply)}
          >
            {r.label}
            {first && <kbd class="request-key">Alt+{r.key}</kbd>}
          </button>
        ))}
        <button type="button" class="btn quiet auto-switch" title="Approve this and everything after it without asking (/ask switches back)" onClick={() => send({ type: 'setApprovals', mode: 'auto' })}>
          Switch to Auto
        </button>
      </div>
    </div>
  );
}

/**
 * Questions from the agent, one at a time: pick from the options, or type an answer of your own.
 * Nothing is sent until the last question is answered, so Back can still change an earlier one.
 */
function Question({ request }: { request: QuestionRequest }) {
  const total = request.questions.length;
  const [step, setStep] = useState(0);
  const [picked, setPicked] = useState<string[][]>(() => request.questions.map(() => []));
  const [typed, setTyped] = useState<string[]>(() => request.questions.map(() => ''));
  const input = useRef<HTMLInputElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const q = request.questions[Math.min(step, total - 1)];
  const typing = q?.custom !== false;

  // A new question: bring it into view, and put the cursor in the answer box when there is nothing to pick.
  useEffect(() => {
    card.current?.scrollIntoView({ block: 'nearest' });
    // Never take the keyboard from a message being written: the answer box gets it only when the message box is empty.
    const box = messageBox();
    const writing = !!box && document.activeElement === box && box.value.trim() !== '';
    if (q && q.options.length === 0 && !writing) input.current?.focus();
  }, [step]);

  if (!q) return null;
  const answerOf = (i: number): string[] => {
    const own = typed[i].trim();
    if (request.questions[i].multiple) return own ? [...picked[i], own] : picked[i];
    return own ? [own] : picked[i];
  };
  const answered = answerOf(step).length > 0;
  const last = step === total - 1;
  const setAt = <T,>(list: T[], value: T): T[] => list.map((x, i) => (i === step ? value : x));
  const choose = (label: string) => {
    if (q.multiple) {
      setPicked(setAt(picked, picked[step].includes(label) ? picked[step].filter((x) => x !== label) : [...picked[step], label]));
    } else {
      // One answer: an option replaces whatever was typed.
      setPicked(setAt(picked, [label]));
      setTyped(setAt(typed, ''));
    }
  };
  const type = (value: string) => {
    setTyped(setAt(typed, value));
    if (!q.multiple && value.trim()) setPicked(setAt(picked, []));
  };
  const next = () => {
    if (!answered) return;
    if (last) {
      send({ type: 'questionReply', requestId: request.id, answers: request.questions.map((_, i) => answerOf(i)) });
      messageBox()?.focus();
    }
    else setStep(step + 1);
  };
  return (
    <div class="request question-card" role="dialog" aria-label="Question from the agent" ref={card}>
      {(total > 1 || q.header) && (
        <div class="question-top">
          {q.header && <span class="question-header">{q.header}</span>}
          {total > 1 && (
            <span class="question-progress" aria-live="polite">
              Question {step + 1} of {total}
            </span>
          )}
        </div>
      )}
      <div class="request-title">{q.question}</div>
      {q.multiple && q.options.length > 0 && <div class="question-hint">Choose any that apply.</div>}
      {q.options.length > 0 && (
        <div class="options" role={q.multiple ? 'group' : 'radiogroup'} aria-label={q.question}>
          {q.options.map((o) => {
            const on = picked[step].includes(o.label);
            return (
              <button type="button" key={o.label} class={`option ${on ? 'selected' : ''}`} role={q.multiple ? 'checkbox' : 'radio'} aria-checked={on} onClick={() => choose(o.label)}>
                <span class="option-label">{o.label}</span>
                {o.description && <span class="option-desc">{o.description}</span>}
              </button>
            );
          })}
        </div>
      )}
      {typing && (
        <input
          ref={input}
          key={step}
          class="question-input"
          type="text"
          value={typed[step]}
          placeholder={q.options.length === 0 ? 'Type your answer' : q.multiple ? 'Add an answer of your own' : 'Or type your own answer'}
          aria-label="Your own answer"
          onInput={(e) => type((e.target as HTMLInputElement).value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.isComposing) {
              e.preventDefault();
              next();
            }
          }}
        />
      )}
      <div class="request-actions">
        {step > 0 && (
          <button type="button" class="btn" onClick={() => setStep(step - 1)}>
            Back
          </button>
        )}
        <button type="button" class="btn primary" disabled={!answered} onClick={next}>
          {last ? (total > 1 ? 'Send answers' : 'Send answer') : 'Next'}
        </button>
        <button type="button" class="btn quiet" title="Continue without answering; the agent uses its own judgement" onClick={() => (send({ type: 'questionReply', requestId: request.id, answers: null }), messageBox()?.focus())}>
          {total > 1 ? 'Skip all' : 'Skip'}
        </button>
      </div>
    </div>
  );
}
