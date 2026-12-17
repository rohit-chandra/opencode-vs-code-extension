import type { SecretDecision } from '../../../src/shared/vault';
import { useEffect, useRef, useState } from "preact/hooks";
import type { ViewState } from "../../../src/shared/protocol";
import { ENGINE_LABELS } from "../../../src/shared/types";
import type { ScheduledMessage } from "../../../src/shared/types";
import {
  IconChevron,
  IconClock,
  IconGrip,
  IconPencil,
  IconQueue,
  IconSteer,
  IconStop,
  IconTrash,
  IconWarn,
} from "../icons";
import { send } from "../store";
import { WhenMenu } from "./Scheduled";

/** What "Stop and send" would send: the text of the message box, or a queued message. */
export type StopAsk =
  { text: string; id?: undefined; secrets?: SecretDecision[] } | { id: string; text: string; secrets?: undefined };

let askListener: ((ask: StopAsk) => void) | undefined;

/**
 * Ask before stopping the reply to send a message now, on an engine that cannot take a message
 * mid-reply (the card is drawn by `Queue`, over the message box).
 */
export function askStopAndSend(ask: StopAsk): void {
  if (askListener) askListener(ask);
  // No queue on screen to ask in: the message simply waits its turn.
  else if (!ask.id) send({ type: "send", text: ask.text, secrets: ask.secrets });
}

/** The open conversation's queued messages, in the order they go out. */
export function queuedHere(s: ViewState): ScheduledMessage[] {
  return s.scheduled
    .filter(
      (m) => m.queued && m.engine === s.engine && m.sessionId === s.sessionId,
    )
    .sort((a, b) => a.sendAt - b.sendAt || a.createdAt - b.createdAt);
}

/**
 * Messages sent while a reply is written, over the message box: they go out one by one when the
 * reply is done. Each can be changed where it is, moved, removed (with Undo), sent later, or
 * handed to the agent now ("Steer now"; "Stop and send" on engines that cannot take it mid-reply).
 */
export function Queue({ s }: { s: ViewState }) {
  const list = queuedHere(s);
  const [open, setOpen] = useState(true);
  const [editing, setEditing] = useState<{ id: string; text: string }>();
  const [removed, setRemoved] = useState<ScheduledMessage>();
  const [ask, setAsk] = useState<StopAsk>();
  const [noAsk, setNoAsk] = useState(false);
  const [dragging, setDragging] = useState<string>();
  const [over, setOver] = useState<number>();
  const removedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const busy = s.activity !== "idle";
  const canSteer = s.capabilities.steer;

  useEffect(() => {
    askListener = (a) => {
      setNoAsk(false);
      setAsk(a);
    };
    return () => {
      askListener = undefined;
    };
  }, []);
  // The reply ended: nothing to stop any more, and the message goes out on its own.
  useEffect(() => {
    if (busy || !ask) return;
    if (!ask.id) send({ type: "send", text: ask.text });
    setAsk(undefined);
  }, [busy]);
  useEffect(() => () => clearTimeout(removedTimer.current), []);

  const steer = (m: ScheduledMessage) => {
    if (canSteer || s.steerNoAsk.includes(s.engine))
      send({ type: "steerQueued", id: m.id, stop: !canSteer });
    else {
      setNoAsk(false);
      setAsk({ id: m.id, text: m.text });
    }
  };
  const remove = (m: ScheduledMessage) => {
    send({ type: "scheduledCancel", id: m.id });
    setRemoved(m);
    clearTimeout(removedTimer.current);
    removedTimer.current = setTimeout(() => setRemoved(undefined), 8000);
  };
  const undoRemove = () => {
    if (removed) send({ type: "scheduledRestore", item: removed });
    setRemoved(undefined);
  };
  const save = () => {
    if (!editing) return;
    send({ type: "scheduledUpdate", id: editing.id, text: editing.text });
    setEditing(undefined);
  };
  const stopAndSend = () => {
    if (!ask) return;
    if (noAsk) send({ type: "steerNoAsk", engine: s.engine, on: true });
    if (ask.id) send({ type: "steerQueued", id: ask.id, stop: true });
    else send({ type: "steer", text: ask.text, stop: true, secrets: ask.secrets });
    setAsk(undefined);
  };
  const keepQueued = () => {
    if (ask && !ask.id) send({ type: "send", text: ask.text });
    setAsk(undefined);
  };
  const move = (id: string, index: number) =>
    send({ type: "scheduledMove", id, index });

  if (list.length === 0 && !removed && !ask) return null;
  // "OpenCode 1" rather than "opencode": OpenCode 2 can take a message mid-reply.
  const version = s.engines.find((e) => e.engine === s.engine)?.version;
  const engine = s.engine === 'opencode' && version ? `OpenCode ${version.split('.')[0]}` : ENGINE_LABELS[s.engine];
  return (
    <section class="queue" aria-label="Queued messages">
      {ask && (
        <div class="queue-ask" role="alertdialog" aria-label="Stop and send">
          <span class="queue-ask-icon">
            <IconWarn size={14} />
          </span>
          <div class="queue-ask-body">
            <p>
              {engine} can't take a message during a reply. To send{" "}
              <b>
                “{ask.text.length > 80 ? ask.text.slice(0, 80) + "…" : ask.text}
                ”
              </b>{" "}
              now, OpenHub stops this reply and sends it straight after. What is
              done so far stays.
            </p>
            <div class="queue-ask-actions">
              <button
                type="button"
                class="btn small primary"
                onClick={stopAndSend}
              >
                Stop and send
              </button>
              <button
                type="button"
                class="btn small quiet"
                onClick={keepQueued}
              >
                Keep it queued
              </button>
            </div>
            <label class="queue-ask-check">
              <input
                type="checkbox"
                checked={noAsk}
                onChange={(e) => setNoAsk(e.currentTarget.checked)}
              />{" "}
              Don't ask again for {engine}
            </label>
          </div>
        </div>
      )}
      {(list.length > 0 || removed) && (
        <div class="queue-head">
          <button
            type="button"
            class="queue-toggle"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            <IconQueue size={13} />
            <span class="queue-title">Queued ({list.length})</span>
            <span class="queue-hint">
              {busy
                ? `· after this reply${canSteer ? " · Ctrl+Enter steers" : ""}`
                : "· sending"}
            </span>
            <IconChevron size={11} class={open ? "down" : ""} />
          </button>
          {removed && (
            <button type="button" class="queue-undo" onClick={undoRemove}>
              Removed · Undo
            </button>
          )}
        </div>
      )}
      {open && list.length > 0 && (
        <ol class="queue-list">
          {list.map((m, i) => {
            const stuck = m.problem || m.held;
            if (editing?.id === m.id) {
              return (
                <li key={m.id} class="queue-item editing">
                  <label class="queue-edit-label" for={`queue-edit-${m.id}`}>
                    Editing
                  </label>
                  <textarea
                    id={`queue-edit-${m.id}`}
                    class="queue-edit"
                    value={editing.text}
                    ref={(el) => {
                      if (el && document.activeElement !== el) {
                        el.focus();
                        el.setSelectionRange(el.value.length, el.value.length);
                      }
                    }}
                    onInput={(e) =>
                      setEditing({ id: m.id, text: e.currentTarget.value })
                    }
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
                        e.preventDefault();
                        save();
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        e.stopPropagation();
                        setEditing(undefined);
                      }
                    }}
                  />
                  <span class="queue-edit-actions">
                    <button
                      type="button"
                      class="btn small primary"
                      onClick={save}
                    >
                      Save
                    </button>
                    <button
                      type="button"
                      class="btn small quiet"
                      onClick={() => setEditing(undefined)}
                    >
                      Cancel
                    </button>
                    <span class="queue-edit-note">Enter saves · Esc</span>
                  </span>
                </li>
              );
            }
            return (
              <li
                key={m.id}
                class={`queue-item ${dragging === m.id ? "dragging" : ""} ${over === i && dragging && dragging !== m.id ? "drop-here" : ""} ${stuck ? "stuck" : ""}`}
                draggable
                onDragStart={(e) => {
                  setDragging(m.id);
                  e.dataTransfer?.setData("text/plain", m.id);
                  if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
                }}
                onDragOver={(e) => {
                  if (!dragging) return;
                  e.preventDefault();
                  setOver(i);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  if (dragging && dragging !== m.id) move(dragging, i);
                  setDragging(undefined);
                  setOver(undefined);
                }}
                onDragEnd={() => (setDragging(undefined), setOver(undefined))}
                onKeyDown={(e) => {
                  if (
                    !e.altKey ||
                    (e.key !== "ArrowUp" && e.key !== "ArrowDown")
                  )
                    return;
                  e.preventDefault();
                  move(m.id, i + (e.key === "ArrowUp" ? -1 : 1));
                }}
              >
                <div class="queue-main" title={m.text}>
                  <span class="queue-text">
                    {m.text || "(attachments only)"}
                    {m.attachments.length > 0 && (
                      <span class="queue-files">
                        {" "}
                        · {m.attachments.length}{" "}
                        {m.attachments.length === 1 ? "file" : "files"}
                      </span>
                    )}
                  </span>
                  {m.problem && <span class="queue-problem">{m.problem}</span>}
                </div>
                <span class="queue-actions">
                  {busy && (
                    <button
                      type="button"
                      class={`queue-steer ${canSteer ? "" : "stop"}`}
                      title={
                        canSteer
                          ? "Steer now: the agent reads it after its current step"
                          : `Stop the reply and send this now (${engine} can't take a message mid-reply)`
                      }
                      onClick={() => steer(m)}
                    >
                      {canSteer ? (
                        <IconSteer size={12} />
                      ) : (
                        <IconStop size={11} />
                      )}
                      {canSteer ? "Steer now" : "Stop and send"}
                    </button>
                  )}
                  {!busy && stuck && (
                    <button
                      type="button"
                      class="queue-steer"
                      title="Send it now"
                      onClick={() =>
                        send({ type: "scheduledSendNow", id: m.id })
                      }
                    >
                      Send now
                    </button>
                  )}
                  <button
                    type="button"
                    class="icon-btn"
                    title="Edit"
                    aria-label="Edit this message"
                    onClick={() => setEditing({ id: m.id, text: m.text })}
                  >
                    <IconPencil size={13} />
                  </button>
                  <LaterButton m={m} busy={busy} />
                  <button
                    type="button"
                    class="icon-btn"
                    title="Remove"
                    aria-label="Remove this message from the queue"
                    onClick={() => remove(m)}
                  >
                    <IconTrash size={13} />
                  </button>
                  {list.length > 1 && (
                    <span
                      class="queue-grip"
                      title="Drag to reorder (or Alt+Up / Alt+Down)"
                      aria-hidden="true"
                    >
                      <IconGrip size={13} />
                    </span>
                  )}
                </span>
                {stuck && (
                  <span class="queue-warn" aria-hidden="true">
                    <IconWarn size={12} />
                  </span>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

/** "Send later" on a queued message: it leaves the queue for the Scheduled list, at the time picked. */
function LaterButton({ m, busy }: { m: ScheduledMessage; busy: boolean }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (!(e.target as HTMLElement).closest(".queue-later")) setOpen(false);
    };
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [open]);
  return (
    <span class="menu-anchor queue-later">
      <button
        type="button"
        class="icon-btn"
        title="Send later"
        aria-label="Send this message later"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <IconClock size={13} />
      </button>
      {open && (
        <WhenMenu
          busy={busy}
          label="Move"
          onPick={(at) => (
            setOpen(false),
            send({ type: "scheduledReschedule", id: m.id, at })
          )}
        />
      )}
    </span>
  );
}
