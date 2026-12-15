# Architecture

![How OpenHub is put together](images/architecture.png)

`extension.ts` is the only file that touches the VS Code API on behalf of the rest: it wires VS Code into two small interfaces, `EngineContext` (what an engine needs) and `ControllerHost` (what the chat controller needs: pickers, dialogs, files, the environment). Everything behind those interfaces runs in the tests without an editor.

The diagrams are drawn in `docs/diagrams/*.html` and rendered to PNG with `npm run diagrams`, because the Marketplace page renders neither Mermaid nor SVG.

## Engines

All engines implement `Engine` and emit the same `EngineEvent`s.

| Engine | File | Transport |
|---|---|---|
| opencode | `src/engines/opencode/` | Spawns `opencode serve` (or attaches to one), HTTP for requests, SSE for streaming. opencode owns sessions, tools, permissions, MCP and credentials. Two APIs are spoken: OpenCode 1 (`engine.ts`, `mapping.ts`: `/session`, `/config/providers`, `/event`) and OpenCode 2 (`v2.ts`, `mappingV2.ts`: everything under `/api/`). `server.ts` asks the server which one it is (`probe`) and `OpencodeEngine` hands every call to `OpencodeV2` when it is 2.x |
| Direct BYOK | `src/engines/direct/` | `fetch` to `/chat/completions` or `/v1/messages`, SSE streaming, a tool loop over MCP tools |
| Claude Code | `src/engines/cli/claudeCode.ts`, `claudeProcess.ts` | One `claude -p --input-format stream-json --output-format stream-json` process kept open per session; each message is one more line on its stdin. `--resume` when a new process has to continue the conversation (see *Claude Code: one process per session*) |
| Codex | `src/engines/cli/codex.ts` | One `codex exec --json` process per turn, `exec resume` for continuity |
| Copilot | `src/engines/vscodeLm/` | `vscode.lm` chat models, with a tool loop over MCP tools |

The last four extend `LocalEngine` (`src/core/localEngine.ts`), which stores sessions as JSON files in the extension's global storage, scoped per workspace.

### Whose sessions the history shows

The history is the CLI's own, of the user account VS Code runs as, for the open project. opencode keeps the sessions itself and the engine lists them from its server (all of them: `limit` on OpenCode 1, every page on OpenCode 2). Claude Code and Codex also keep every conversation in their own files, so `LocalEngine` joins two sources for them: the sessions in the extension's storage, and the CLI's conversations of this project that are not there yet (`cliSessions`, read by `src/engines/cli/cliHistory.ts` from `~/.claude/projects/<project>/` and `~/.codex/sessions/`). The index of the storage keeps each session's CLI id (`refKey`), which is how a conversation is listed once. Opening a listed CLI conversation takes it into the storage (`adopt`, id `cli_<CLI id>`); opening one the CLI has added to since reads the added lines (`catchUp`, from the byte offset in `meta.cliSize`). Deleting hides the CLI id; the CLI's files are never written. Direct BYOK and Copilot have no CLI, so their sessions exist only in the extension's storage. The "All projects" view of the history goes through two optional engine methods: `listAllSessions()` returns every folder's sessions with `SessionInfo.directory` (opencode: `experimental/session` without a directory on OpenCode 1, `api/session` without one on OpenCode 2; `LocalEngine`: every scope of the storage plus the CLI's files of every project), and `peekMessages(session)` reads one without opening, adopting or resuming it. The controller keeps the other folders' sessions in `ViewState.allSessions` (asked for when the history opens) and a session being read in `ViewState.peek`; `ControllerHost.openFolder` opens a session's folder and hands the session to the window that starts there (`takePendingSession`). `test/e2e/sessionSync.test.ts` checks all of this with the real CLIs, including that a second home or data folder (another user) and another project never show up.

### Session names

`SessionNamer` (`src/core/sessionNamer.ts`, owned by the controller as `controller.namer`) names a new session once. Only a session the controller creates for a first message is put under watch (`watch`, from `handOver`); sessions from the history, the CLI's history or another project, forks and rewind copies never are. About 1.5 s after such a session goes idle (`settleMs`: an engine's own name may arrive just behind the reply) it is looked at: a title that is not weak (`isWeakTitle` in `src/shared/sessionTitle.ts`: a default name, or the first message itself) is the engine's own and is kept; otherwise, once the user has said something to name it by (`isSubstantive`; a greeting waits, three replies at most), the optional `Engine.suggestTitle` is asked with the session's model (15 s, `timeoutMs`), the answer is tidied (`tidyTitle`), and the session is renamed through `renameSession`. A failed, late or unusable answer gives `fallbackTitle`: the user's first real message without injected blocks, cut at a word. A turn that starts meanwhile aborts the request, which is asked again after that turn; `/rename` and the webview's rename call `userRenamed`, and the user's name always wins. That a session is done is saved in the workspace's state under `sessionNames` (at most 400 entries), so a reload does not name it again. The setting is `opencodeHub.sessions.autoName`.

`suggestTitle` must add nothing to the conversation and leave nothing behind. Direct BYOK and Copilot make one request without tools. OpenCode 2 calls `POST /api/session/:id/generate`; OpenCode 1 prompts a throw-away child session with opencode's `title` agent, drops its events and deletes it. Claude Code runs a separate `claude -p --no-session-persistence --safe-mode` with no tools; Codex runs `codex exec --ephemeral` in an empty folder with a read-only sandbox and its MCP servers off. Usage the call reports is recorded in the ledger under the session (`title_<sessionId>`).

## Claude Code: one process per session

In print mode the CLI connects its MCP servers before it answers, so a process per message pays for that on every message. `ClaudeProcessPool` (`src/engines/cli/claudeProcess.ts`) keeps one process per session instead: the first message starts it, every later one is a JSON line written to its stdin. `opencodeHub.claudeCode.keepProcess` (on by default) switches back to a process per message (`runTurnOnce`), which is the code as it was.

- **When it restarts.** Everything a process is started with is its `LaunchSpec`: the executable, the arguments (model, effort, permission mode), the folder, the environment (account or API key) and the MCP servers. `launchKey` is a digest of it; `restartReason` compares the kept process with what the next message wants and also answers for a fork (`--fork-session`), a process that has ended, and a session that now continues another conversation. A restart is stop, then start with `--resume`. `rewindFiles` and `forkSession` stop the session's process first, so two processes never write one conversation; so does a conversation that was continued in a terminal (`LocalEngine.cliAdvanced`).
- **When a reply is over.** The process no longer exits, and the first `result` is not always the end: a background agent or command that reports later wakes the model, and another `result` follows. `TurnEndTracker` reads the end from `system/session_state_changed` (`idle`; asked for with `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS`) once `system/background_tasks_changed` lists nothing, which is the point at which a process with its stdin closed would have exited. A CLI that reports no session state is done when a `result` is followed by 400 ms of silence.
- **Stop.** A `control_request` of subtype `interrupt` on stdin. The chat is free at once; the CLI ends the reply with a `result` behind it, and the next message waits for that (`settled`). The process is killed instead when something still runs in the background or the reply has not ended after 5 seconds; the next message then starts a new one with `--resume`. What the CLI writes to its own file while a stopped reply winds down is ours (`cliWriting`, then `markCliRead`), not a turn made elsewhere.
- **Approvals.** The `--permission-prompt-tool` bridge (`claudeApprover.ts`) is opened once per process; each reply plugs its callbacks in (`use`) and out (`release`). Ask and Auto are read when a request arrives, so a change holds from the next request on; `bypassPermissions` is a command-line argument and therefore a restart.
- **Cost.** `total_cost_usd` counts up over the replies of one process, and over the whole conversation after `--resume`. A reply in a reused process is charged the difference to the process's last result (`ClaudeProcess.lastCost`), a reply in a new one the difference to what the session had reached (`claudeCostTotal`).
- **Started ahead.** The webview posts `composing` once per message, at its first character (not for a slash command), and the controller calls the optional `Engine.prepare(sessionId, { model, effort })`. Claude Code starts the session's process then (`prepare` in `claudeCode.ts`), resuming when the session has a conversation. A chat that has no session yet gets a spare, kept in the pool under a reserved id and handed to the first message of a new session with `ClaudeProcessPool.adopt`, provided its `LaunchSpec` is the one that message needs (otherwise it is stopped). The CLI connects its MCP servers while it waits for the first line on stdin and calls no model. A message sent while a start is under way waits for it (`preparing`) and never starts a second process. `ClaudeProcess.cliSessionId` starts out as the id given to `--resume`, because a process that has not been written to has reported nothing yet.
- **Lifetime.** A process is stopped after 10 minutes without a reply, at most 3 are kept (the one used longest ago goes first), and `dispose()`, deleting the session and restarting the engine stop them. An idle process is stopped by closing its stdin, which lets it exit by itself; one that does not, or that is answering, is killed with `killTree`. A process that dies fails the reply it was writing with the same error as before, and the next message starts a new one.

## How soon a reply starts

`TurnTimer` (`src/core/turnTiming.ts`) measures every reply of every engine in the controller: from handing the message to the engine to the engine's first event about the session, the reply's first output and its first text. One line per reply goes to the Output log (`Claude Code: first text after 412 ms (process reused; CLI ready after 3 ms; engine answered after 1 ms)`), and `/doctor` shows the last reply and the average of the last five per engine. The part in the middle is the engine's own note (`Engine.turnNote`, optional); only Claude Code has one. The lines hold numbers only.

## Data flow of one message

1. The webview posts `{ type: 'send', text }`.
2. `ChatController.send` handles built-in slash commands itself; otherwise it makes sure the engine is running, creates a session if needed and calls `engine.sendPrompt` (or `runCommand` for engine commands).
3. The engine emits `message.updated`, `part.updated`, `part.delta`, `session.status` and finally `usage`.
4. The controller applies message events with `applyMessageEvent` (`src/shared/reducer.ts`) and forwards the event itself to the webview, which runs the same reducer. Streaming therefore never re-sends whole messages.
5. `usage` events go to the `UsageLedger`, which is idempotent per message id: history reloads and repeated stream updates only apply the difference.

## Data flow, drawn

![What happens when you send a message](images/message-flow.png)

## Usage accounting

`TokenUsage` has exclusive buckets: uncached input, output, reasoning, cache read, cache write, and cost. Each engine normalizes its provider's numbers into those buckets (for example OpenAI's `prompt_tokens` includes cached tokens, Anthropic's `input_tokens` does not). The ledger keeps totals per engine/provider/model, per day and per session in VS Code's global state.

What an engine reports is per reply, never a running total. Two CLIs count part of their report from the start of the conversation, and their engines subtract what the conversation had reached before the turn (`src/engines/cli/usageRepair.ts`): `codex exec resume` reports the thread's token counters, `claude --resume` the conversation's `total_cost_usd` (a process that is kept open counts on from reply to reply in the same way). Both were measured against a model server that bills every call the same (`test/e2e/cli.test.ts`). Sessions saved before that was known are rewritten when they are opened.

A reply also carries `contextTokens` (what the last model call read and wrote) and `calls` (how many model calls it took) when the engine can tell. One reply of several calls reads its context once per call, so its usage says nothing about the size of the context; the context ring uses `contextTokens`. The webview shows new input, cache reads and output separately and leaves cache reads out of totals (`webview/src/format.ts`, `usedTokens` in `src/shared/types.ts`).

When a local engine (`LocalEngine`) finishes a turn with tokens but no cost, it asks its `listPricing(model)` hook for a price and estimates the cost. Direct BYOK answers with the price from settings or, for providers recognised by their API host, from `src/core/prices.json`; Codex answers with OpenAI's list price. The table is generated by `scripts/update-prices.mjs` from a checkout of models.dev, the open model catalogue opencode uses, so the extension never downloads prices.

## Prices and what a reply costs

`ModelInfo.pricing` is USD per million tokens (`src/shared/pricing.ts`), with an optional `long` tier for prompts over `long.above` tokens, and `pricingSource` says where it is from. Every engine fills it from what it really knows; none invents one. `costOf` turns tokens into dollars. The tier is chosen per model call, so an engine that sees each call prices each call (`{ tiered: true }`); the sum of a whole reply is never compared with the threshold.

Copilot is the special case (`src/engines/vscodeLm/copilot.ts`). The documented `vscode.lm` API has neither prices nor usage, but VS Code gives both at run time, and the engine takes them when they are there in the expected shape:

- a `LanguageModelChat` carries `inputCost`, `outputCost`, `cacheCost`, `cacheWriteCost` and their `longContext…` twins, in AI credits per million tokens;
- a response ends with a data part of type `usage`: the provider's token counts and, from Copilot's server, `copilot_usage.total_nano_aiu`, the request's bill in billionths of a credit.

A bill is the cost. Without one the reported tokens are priced at the model's prices. Without usage at all the tokens are counted with the model's tokenizer and the reply's usage is marked `estimated`, which the chat shows as ≈. `src/core/copilotPrices.json` is GitHub's published table (`npm run prices:copilot -- <checkout of github/docs>`), used when VS Code reports no prices and for the long-context thresholds, which VS Code does not give. Costs are stored in USD like everywhere else; the webview shows them in credits for the `copilot` vendor.

Effort and context size for Copilot are per-model settings of VS Code's own picker. VS Code merges them into every request for that model, including an extension's, and exposes them to no extension, so the engine neither shows nor sends a level.

## Steps and the accent

`webview/src/components/Messages.tsx` draws a reply's reasoning and tool parts as quiet one-line steps between the reply's prose: parts that follow one another form one timeline (`groupSteps`), and each is a `Step` (icon, what it did, what it was about, how long it took) that opens to its details. Within a timeline, two or more finished tool calls of the same kind in a row fold into one line (`foldSteps`, drawn by `StepGroup`: "Wrote 3 files a.py, b.py, c.py"); opening it shows the single steps, each of which still opens to its complete output. A failed step, a running step, thinking and sub-agent calls never fold. Which icon a tool gets, the plain verb for it (`stepPhrase`, `groupPhrase`), what it acted on (`stepTarget`: a path relative to the project folder via `shortPath`, a command, an address) and how much of a long output is drawn at first is decided in `src/shared/steps.ts` from the tool's name and input alone, so it works for every engine's naming; it only affects how a step looks. Steps have no per-step transitions: they made streaming measurably slower. `clipOutput` there is the one limit on a tool output (500,000 characters), applied by the opencode mappings and by `AssistantWriter` for the engines that keep their own sessions.

**Turns.** Engines report a turn differently: Claude Code sends one reply that holds every step, opencode a reply per model call. The chat shows both the same way (`src/shared/turns.ts`, drawn by `Turn` in `Messages.tsx`). `messageRows` groups the conversation into rows: a message of the user, a message of the extension (`local_…`), or the consecutive replies of one turn. While a turn runs, its replies are drawn one under the other with no footer. Once it is over, `splitTurn` separates the work (steps, and the text written between them) from the answer (what the last reply wrote after its last step); a turn with at least `FOLD_MIN_LINES` (3) steps and notes, an answer and no error folds the work into a `WorkLine` ("Worked for 3m 42s · 4 agents, 3 commands", from `turnDuration` and `workSummary`), which draws the steps only when opened. The footer (copy, bookmark, details) is drawn once, under the turn's last reply, from `turnReply`: the answer's text and the usage and model calls of every reply of the turn added up. `Turn` keeps one tree shape in every state and keys the replies by id, so the answer keeps its elements when the work folds. Each reply that is drawn is still a `.msg[data-message-id]`; a reply folded into the work line is found through its turn (`.turn[data-turn]`, used by the bookmarks list), and the work line lists its parts in `data-parts` so find-in-chat (`FindBar.tsx`, `noteMatches` in `src/shared/find.ts`) can count what a closed line holds and open it. A sub-agent's call is drawn with its task as the name (`agentTask`) and opens to its report (`AgentStepDetails`), which links to the agent map through `webview/src/agentOpen.ts`. A long step output shows `OUTPUT_PREVIEW_LINES` (10) lines; "Open in editor" posts `openText`, which `ControllerHost.openText` shows in an unsaved editor tab.

The accent is `--oh-accent`. `App.tsx` puts the colour of the model's maker (`src/shared/providerColors.ts`) into `--oh-provider`, and `.app.branded` makes it the accent (darkened on light themes), so everything that used the accent follows. The companion gets the same colour through `AvatarHandle.setAccent`.

## Sub-agents

A sub-agent is not a message of its own. It lives on the tool call that started it: `ToolPart.sub` (`SubAgentRun` in `src/shared/types.ts`) holds what the agent is for, its state, the tokens in its context, its latest tool calls and its report. It therefore streams, is saved and is reloaded like any other part, and neither the controller nor the view state knows anything about it. The agent's state is its own, not the call's: an agent launched in the background keeps running after the call has returned.

Each engine fills it in from what its backend reports:

| Engine | Where it comes from |
|---|---|
| Claude Code | `ClaudeStreamTranslator`: the `Agent` / `Task` tool call, the `system` events `task_started`, `task_progress`, `task_updated` and `task_notification`, and the agent's own model and tool calls (`parent_tool_use_id`), which stay in the reply with `parentCallId` set |
| opencode | `SubAgentTracker` (`src/engines/opencode/subagents.ts`), for both APIs. An agent runs in a child session, so its tool calls and tokens arrive as events of that session; the tracker puts them onto the parent's call and emits `part.updated` for it. OpenCode 1's `task` call waits for the agent; OpenCode 2's `subagent` call returns at once, and the child session's `execution.*` events say when the agent is done. `hydrateAgents` reads the child sessions back when a conversation is opened |
| Codex | `CodexStreamTranslator`: `collab_tool_call` items. `spawn_agent` starts an agent; the `agents_states` of later calls say how it ended |

An agent started by an agent is a call like any other: its part has both `sub` and `parentCallId` (the call that started the agent it was made by). Only Claude Code reports these. `agentTurn` turns that into `AgentNode.parentId`, and `agentRows` lays the agents out as the lines of a tree.

The transcript of one agent (`agentTranscript` in `src/shared/subagents.ts`, drawn by `AgentTranscriptView`) is a list of parts with one of three sources. `reply`: the agent's calls are in the reply (`parentCallId`) and what it wrote between them is in `SubAgentRun.notes`, each with the number of calls made before it (Claude Code). `session`: the webview asks the host (`agentTranscript` message), the controller calls the engine's optional `agentTranscript(childSessionId)` and sends the messages back clipped, without touching the view state (opencode). `summary`: neither is known, so the calls are listed by name with the report (Codex).

The webview reads the agents of the latest turn out of the messages with `agentTurn` (`src/shared/subagents.ts`), which also decides that an agent still marked running in an idle session is shown as stopped. The pill in the composer and the agent map (`webview/src/components/AgentMap.tsx`) are drawn from that; the map's connectors are CSS borders, so nothing is measured.

A turn is over when its agents are. An engine may call the session idle while agents of the turn work on in the background, and wake the model when they report. `ChatController` does not pass that idle on while `agentsAtWork` (`src/shared/subagents.ts`) finds a call of the latest turn that still runs with its agent (`waitingForAgents`): the view state stays busy, so the turn is not folded and gets no footer in between. It ends when the last agent has reported and no new reply has started within `agentReportMs`, when the user stops it, or when the session has not been heard from for `agentQuietMs`. Claude Code needs none of this: its process reports background tasks itself (`TurnEndTracker`).

## Long conversations in Direct BYOK

`src/engines/direct/context.ts` keeps a request inside the model's context window. The whole transcript stays in `session.meta.wire`; `session.meta.wireStart` is where sending starts. When a provider rejects a request as too long (`isContextOverflow`), `dropOldestTurns` moves the start forward by whole turns, so a tool call is never separated from its result, and the request is sent again. `opencodeHub.direct.maxContextTokens` applies a budget before sending instead.

## Feedback, diagnostics and context from other sessions

- `src/shared/feedback.ts` builds a link to a pre-filled GitHub issue form (`.github/ISSUE_TEMPLATE/*.yml`; the query parameters are the field ids) and the diagnostics text. The controller opens the link in the browser; the extension sends nothing itself. `/doctor` prints the same facts, plus engine details, into the chat as a local message.
- Messages the controller writes itself have ids starting with `local_`. They are shown as closable cards, are never sent to an engine and are left out of exports and digests.
- `src/core/sessionDigest.ts` condenses a saved session without calling a model. `ChatController.attachSession` attaches the digest to the next message as an ordinary text attachment, so every engine handles it the same way.

## Dropped files

The chat is drawn where the window is; the extension reads files where the workspace is. In a window connected to WSL, SSH or a container these are two machines, and a drop names its files the way the one they came from does. The webview sends every name it finds (`droppedPaths` in `Composer.tsx`: `resourceurls`, `codefiles`, `text/uri-list`) and, for a drop from outside VS Code, the files' content too (`addPaths` with `files`). `droppedPath` (`src/core/dropPaths.ts`, pure, tested for every host) turns a name into a path of the extension's machine: a `vscode-remote://` address is its path, a Windows path in WSL goes through the drive mount (`wslMountRoot` reads `/etc/wsl.conf`), a `\\wsl.localhost\<distribution>\…` path is the Linux path. `ChatController.addPaths` attaches by path what it can read and falls back to the dropped content for the rest. VS Code delivers no drag events to a webview until `Shift` is held, which is why the drop frame cannot appear earlier.

## Where the chat is shown

`ChatViewProvider` (`src/ui/chatView.ts`) can show the same chat on two surfaces at once: the side bar view `opencodeHub.chat` and an editor tab (`WebviewPanel` of type `opencodeHub.chatPanel`, restored after a reload through a `WebviewPanelSerializer`). Every message from the controller is posted to all open surfaces, and the controller is told the webview is gone only when the last one closes.

The view is contributed to an activity bar container (`opencodeHub`) and a second, empty container in the secondary side bar (`opencodeHubSecondary`). Moving left or right is `vscode.moveViews` with the container as destination. VS Code registers a command named `workbench.view.extension.<containerId>` for every contributed container, which is how the extension detects at run time whether the editor supports secondary side bar contributions; where it does not, it falls back to VS Code's own *Move View* picker.

## Webview

- `webview/src/store.ts` mirrors `ViewState`; the host sends a full `state` once, then `patch`es and streaming `event`s. Stream events are queued on the host for up to 16 ms and sent as one `events` message; the store notifies subscribers at most once per animation frame.
- `webview/src/markdown.ts` splits a reply into top-level blocks and caches the rendered HTML of each, so a streaming reply re-parses only its last block. `Messages.tsx` memoizes messages and blocks, so finished ones are not rendered again.
- The text a reply is writing is revealed at an even pace, however the provider chunks it (`useReveal` in `webview/src/reveal.ts`). The view state always holds everything that was received; only what is drawn runs behind, and only for the text part that is being written. `src/shared/streamPacing.ts` decides how fast: about as fast as the stream delivers, faster as a backlog builds up, and all of it within 180 ms once the turn has ended. `src/shared/streamMarkdown.ts` keeps what is shown in its final shape: a line whose kind cannot be told yet (a table row, a fence, a bare list marker) waits, and unfinished emphasis, code spans and links are closed. While it streams, only the unsettled tail of the text is lexed (`streamRenderer` in `markdown.ts`, `webview/src/blocks.ts`). There is no pacing with `prefers-reduced-motion`, while the view is hidden, or for a conversation that is opened in the middle of a reply.
- The list follows the end of a reply with a short glide (`useFollowEnd` in `Messages.tsx`) and is drawn in groups of 40 messages, so a reply that grows many times a second does not make the browser walk a long conversation each time.
- `node test/ui/stream-bench.mjs` (after `npm run build`) replays streams as providers chunk them and prints how evenly the text appeared and what it cost. It asserts nothing; use it to compare two builds on the same machine.
- Markdown is rendered with marked and sanitized with DOMPurify. Links never navigate: clicks are posted to the host, which opens files in the editor or URLs in the browser.
- The content security policy allows only the extension's own scripts and styles and `data:`/`blob:` images.
- `webview/src/avatar/` is a separate bundle (Three.js) loaded after the chat is interactive, and only when the companion is on (the store's start-up state has it off until the host's first state arrives).

### The message box, the `/` menu and the model popup

The header holds only the session title, History and New session. Everything else is on the bottom row of the message box (`Composer.tsx`): `+` (attach, mention, current file), `/` (`CommandMenu.tsx`), the model chip (`ModelPopup.tsx`), the agent button, and on the right the sub-agents pill, the context ring, Ask/Auto, Send later and Send. `Pickers.tsx` has what the two popups share: the effort slider (`EffortSlider`; its stops are "Default", sent as `setEffort` with `null`, and then the model's `efforts`), the engine list and the agent list.

- Every row of the `/` menu is an action that already existed: a webview message (`pickFiles`, `newSession`, `manageProviders`, `setAvatar`, `openFeedback`, …), a panel of the webview (History, MCP servers), or a built-in slash command sent as a message (`/usage`, `/bookmarks`, `/export`, `/doctor`), which the host answers by opening a panel through `ViewState.panel`. The menu keeps the keyboard focus in its filter and marks the row the arrow keys are on (`aria-activedescendant`); typing also searches the slash commands. Something that needs the user now (an MCP server that failed or wants a sign-in) puts a dot on the `/` button itself (`menuNeedsAttention`).
- The model popup lists the model in use, the models picked lately and then the newest of every provider in turn (`shortList` in `src/shared/modelOrder.ts`), five in all; "More models" opens the whole list in place. `ViewState.panel.name === 'models'` (from `/model`) opens this popup. A model's details are still a sheet (`ModelDetailsSheet` in `Panels.tsx`).
- The narrow-width rules are media queries at the end of `styles.css`: labels go before icons do (effort, "Ask", the agent's name, the context percentage), and the model's name is cut short last.

## The companion

Agent Smith stands on the top edge of the message box (`webview/src/components/Roamer.tsx`): a 60 px canvas in a layer over the chat that takes no pointer events itself, moved with a CSS transform. He follows the edge when the box grows (a `ResizeObserver`), strolls along it after 45 s of idle, can be picked up and dropped (he floats back down to the edge at 180 px/s), and remembers his place along the edge in the webview's own state (`vscode.setState`). The avatar bundle animates him on the spot (`setWalk`, `setCarried`, `setFalling`) and says where his feet are and how fast he walks (`window.OkiAvatar.layout`, `walkSpeed`); the roamer moves the canvas, and only while the avatar reports that it is walking (`data-walk`). Nothing runs while he stands: one timer waits for the next stroll, and an animation frame loop exists only while he walks or falls. With `prefers-reduced-motion` he neither strolls nor floats. What the old status strip said is `statusLine` in `hooks.ts`: one dim line above the message box, only while the agent is doing something, waits for an answer or something went wrong.

`webview/src/hooks.ts` turns the view state into a mood (`deriveMood`): it watches tool parts change status during a turn, and when the activity returns to idle it looks at the whole turn (every assistant message after the last user message) to decide between happy, excited and sad. One-off reactions (a tool finished, a tool failed, a poke) are queued separately and played on top of the current mood.

`webview/src/avatar/index.ts` builds the character in code (a body of revolution from `blobGeometry`, plus spheres for ears, hands and feet), draws the face on a canvas texture (`face.ts`) and animates everything with springs towards per-mood pose targets. `particles.ts` is a fixed pool of sprites for sparks, confetti, tears and the like. Rendering is demand-driven: a frame budget per mood, no frames while the document is hidden, the canvas is off screen or the host reports the view as hidden, and a 2D canvas fallback when WebGL is missing. `test/ui/gallery.html` shows every mood side by side. `test/ui/gallery.html?set=moves` shows what he does on the message box: walking, carried, floating down, and his small size. The UI tests shorten the wait before a stroll with `data-roam-idle-ms` on `#root` (`strollAfter` in `Roamer.tsx`); the extension never sets it.

## Tests

| Layer | Location | Notes |
|---|---|---|
| Unit | `test/unit` | Parsers, reducers, mapping, ledger, translators, feedback links, list prices, context trimming |
| End to end | `test/e2e` | Real `opencode` (1.x in `opencode.test.ts`, 2.x in `opencodeV2.test.ts`), `claude`, `codex` processes against `test/fixtures/mock-llm.mjs` and `mock-mcp.mjs` (`slow-mcp.mjs` is the same server started late, for what a kept Claude Code process saves). Signing in to a provider needs an account, so `opencodeSignIn.test.ts` runs the chat against `test/fixtures/fake-opencode2.mjs`, which answers OpenCode 2's sign-in routes |
| UI | `test/ui` | Real webview bundle in headless Chrome with a mocked `acquireVsCodeApi` |
| Integration | `test/integration` | Inside VS Code through `@vscode/test-electron`, on Linux, macOS and Windows in CI |

## Send later

Scheduled messages belong to the controller (`ChatController.schedule`, `deliverDue`), not to an engine. They are part of the view state (`ViewState.scheduled`) and are saved through `ControllerHost.state`, which is VS Code's storage scoped to the workspace folder. One timer waits for the next message that is due. Delivering a message opens its conversation (engine and session) and calls the same code path as the Send button, so approvals, questions, slash commands and usage accounting need nothing of their own. Nothing is delivered while the conversation on screen is busy; the end of a reply (`session.status` going idle) calls `deliverDue` again, which is what turns "send when this reply is done" into a queue. Reading a time the user typed, the presets and the labels are pure functions in `src/shared/sendLater.ts`, shared with the webview.

## HTML previews

A fenced block with the language `html-preview` is drawn instead of shown as code (`webview/src/preview.ts`); `/preview <request>` asks a model for one by appending instructions after a marker (`src/shared/htmlPreview.ts`), which the chat hides when it shows the request. The markup goes through DOMPurify with a stricter configuration than Markdown, its stylesheets are scoped, and it is mounted in a shadow root inside an element with `contain: content`, so neither its CSS nor a positioned element can reach the chat around it. A block that is still streaming stays code until its fence is closed.

## The model list after a start

`ChatController.refreshCatalog` asks the active engine for its models, agents and commands. `ViewState.modelList` (`src/shared/modelList.ts`) says where that stands, so the picker can say what it is waiting for: `loading` (no list yet), `checking` (the engine answered with no models and is asked again), `failed` (it could not be asked) or `ready`.

A list that could not be fetched is not an empty list. What is on screen stays (usually the copy from `CatalogCache`), nothing is saved, and the engine is asked again after 1, 2, 4, 8, 15 and 30 seconds. An engine that answers with no models is asked three more times, because a server that has only just started may answer before it has read its providers. After that, opening the picker or "Try again" in it asks again; "Try again" also starts an engine that did not start. `opencode serve` gets two minutes to start, and after ten seconds its status says that the start is slow.

`test/e2e/modelList.test.ts` runs this against the real server on both opencode APIs, with a proxy that fails or empties the catalogue requests (`test/helpers/faultProxy.ts`) and a launcher that starts the CLI late.
