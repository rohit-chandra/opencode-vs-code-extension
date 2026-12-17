# Pending docs: sessions builder (v0.28.0)

Everything below is for the lead to fold into `docs/GUIDE.md`, `docs/ARCHITECTURE.md`, `README.md` and `docs/FEATURES.md`. Screenshots from `test/ui/suites/sessions.mjs`: `r-resume-claude-code`, `r-resume-copilot`, `r-asked-question`, `r-history-needs-you`, `r-history-all`, `r-math`, `r-file-links-menu`, `r-paste-link`.

## GUIDE

### Sessions: states and priority (new subsection under *Sessions*, after the list of bullets)

The History panel has tabs: **All · Needs you · Working · On hold · Done**, each with its count.

- **Needs you**: sessions waiting for an approval or an answer, replies that ended by asking you something, and replies a reload cut off. Each row says why in colour: amber "Waiting for approval", blue "Asked you a question" or "Stopped when VS Code reloaded".
- **Working**: a reply is running.
- **On hold**: sessions you put aside. They stay out of Needs you, the badges and the banner until you take them back (the card in the chat still shows when you open one).
- **Done**: sessions you marked done. Sending a new message in one brings it back.
- **All**: everything, with sessions that need you and those at work first.

Hover a row (or move to it with the keyboard) for **star**, **hold** and **done**. A star means high priority: it stays at the top of every tab. Marking a session done also clears its "Asked you a question" and "Stopped when VS Code reloaded".

States are kept by OpenHub on this computer, per folder (VS Code's storage for the workspace, at most 500 sessions). The CLI's own history (opencode, `claude`, `codex`) does not show them. Under **All projects**, the other projects' sessions are listed on the All tab without state actions: their states live in their own folder.

### When a session needs you: two more reasons (add to that section)

- **Asked you a question.** When a reply ends by asking you something, it gets a small blue **Asked you a question** tag next to its footer icons, and the session joins Needs you: the dot in History, the badge, the banner and a notification, under the same setting as questions (**Asks a question or shows a plan**). OpenHub spots it on your computer from the reply's last paragraph (code left out): it ends with a question mark, or its last sentence says "which do you prefer", "should I", "do you want me to", "want me to", "let me know if/which"… A question in the middle of a reply does not count. There is no extra model call and no cost. Sending a message in that session, or marking it done, clears it.
- **Stopped when VS Code reloaded.** See below.

Add to the marks table: Blue "?" flag | The last reply asked you something.

### Pick up after a reload (new section, after *When a session needs you*)

When VS Code closes or reloads while a reply is running, OpenHub remembers it. When VS Code comes back, that session has a dot in History (Needs you, "Stopped when VS Code reloaded") and, when you open it, a card at the end of the conversation: **Stopped when VS Code reloaded at 14:31**.

| Engine | The card |
|---|---|
| opencode, Claude Code, Codex | "<Engine> kept what it did so far (2 files changed). Continue asks it to pick up from there." **Continue** sends *"Continue where you left off. Your last step may have been cut off part-way: check its result before doing it again."* as a normal message. **Try again from start** sends your last message again. **Dismiss** hides the card. "A step that was cut off may run again." |
| Copilot / VS Code models, Direct BYOK | "The reply was cut off and can't be continued: Copilot / VS Code models don't keep a half-finished reply." **Try again** and **Dismiss** only |

- The number of changed files comes from Review changes' snapshot of the turn; when it cannot be told (no git in the folder, the turn had not started its snapshot), the count is left out. The files the turn changed show under Review changes like any turn's.
- The time is when VS Code closed, or the last time OpenHub saw the reply running (it notes that every 30 seconds) if VS Code did not close normally.
- **opencode server you started yourself** (`opencodeHub.opencode.serverUrl`): that server keeps running the reply while VS Code reloads. When OpenHub finds the session still busy, it simply follows it again: no card. A server OpenHub started itself stops with VS Code, so its reply is cut off like the others.
- Sending any message in the session, or **Done** in History, removes the card.

### Math in replies (add to *Search, diagrams and bookmarks*, or a new *Math* subsection)

Replies draw LaTeX: `$…$` and `\(…\)` inline, `$$…$$` and `\[…\]` as blocks. A block has **LaTeX** (copy) at its top right, which copies the formula's source. Only clear math is drawn: dollar amounts stay text (`$5 and $10`, `$5-$10`, `US$5`), and nothing inside code spans or code blocks changes. A formula KaTeX cannot read shows as code, in red, with the reason on hover. The renderer (KaTeX, about 260 KB plus 250 KB of fonts) loads only when a reply has math, like the diagram renderer. Formulas are model output: KaTeX runs with `trust` off (no `\href`, `\url`, `\includegraphics`, `\htmlClass`), sizes and macro expansion are capped, and what it draws is sanitized again before it is shown.

### File links (add to *Steps of a reply* or *The message box*)

A file link in a reply (`src/vat.ts:57`, `src/vat.ts#L57`) opens the file at that line. Where it opens is your choice: `/` → **Open file links**: **Here** (the editor in front, a tab of its own), **To the side** (the default) or **Preview** (the editor in front, in the preview tab the next file you open replaces). **Ctrl-click** (Cmd-click on macOS) always opens to the side. The setting is `opencodeHub.fileLinks.open`.

### The message box: paste a link over words (add a bullet)

- **Paste a web address over selected words** and they become a Markdown link, `[the rounding rules](https://…)`, instead of being replaced. The message box is plain text, so the link shows as Markdown there; the model reads it as a link. Without a selection, or when the clipboard holds more than one address, a paste is an ordinary paste. Undo takes the link back.

### Settings (add a row)

| `opencodeHub.fileLinks.open` | `side` | Where file links in replies open: `here`, `side` or `preview`. Ctrl/Cmd-click always opens to the side |

No new commands.

## Engine support

| Feature | opencode (1 and 2) | Claude Code | Codex | Copilot / VS Code models | Direct BYOK |
|---|---|---|---|---|---|
| Card after a reload | Yes: Continue, Try again from start, Dismiss; a server OpenHub did not start that still runs the turn is followed again with no card | Yes: Continue (the CLI's conversation holds the partial turn; `--resume`) | Yes: Continue (`exec resume`) | Partly: Try again and Dismiss only, the card says why (no half-finished reply is kept) | Partly: same as Copilot |
| Files changed count | Yes when the folder is a git-snapshot-able workspace (Review changes works) | Yes | Yes | Yes (MCP tools' edits, if any) | Yes |
| Asked you a question | Yes | Yes | Yes | Yes | Yes |
| States (star, hold, done, tabs) | Yes | Yes | Yes | Yes | Yes |
| Math | Yes (rendering, any engine) | Yes | Yes | Yes | Yes |
| File link modes, link paste | Yes (webview and host only) | Yes | Yes | Yes | Yes |

## ARCHITECTURE

### Session states (new section after *Sessions that need you*)

`SessionMarks` (`src/ui/sessionMarks.ts`, owned by the controller as `controller.marks`) keeps OpenHub's own state of each session by `engine|sessionId` (`SessionMark` in `src/shared/sessionStates.ts`): `star`, `hold`, `done`, `asked` (the reply that asked, and when) and `stopped` (a turn a reload cut off). They are saved in the workspace's state under `sessions.marks` (at most `MAX_MARKS`, 500, starred and held first) and sent as `ViewState.sessionMarks`. The pure reducers (`applyMark`, `markSent`, `setAsked`, `setStopped`) and the History's tabs (`inTab`, `tabRows`, `tabCounts`, `rowFlag`) are in `src/shared/sessionStates.ts`, shared with the webview. The webview posts `sessionMark` (star/unstar, hold/unhold, done/undone, dismissStopped).

The attention list carries the marks too: `withMarks` turns `asked` and `stopped` into `needs` items (event `question` and `failed`, so the existing notification levels apply), unless the engine already reports an approval, question or running turn for that session. `notHeld` leaves held sessions out of what `showAttention` gets (badges, status bar, editor tab) and of the banner and History count in the webview; the attention list itself keeps them, so On hold still shows their flags.

**Asked you a question.** When a turn ends (`AttentionTracker` returns a `finished` signal), `ChatController.checkAsked` reads the turn's answer (`finalAnswer`: the last reply's text after its last tool call; the open session's from the view state, another's through `engine.getMessages`) and tests it with `endsWithQuestion` (pattern test of the last paragraph without code; no model call). A hit sets `asked` and tells the signal as `question` instead of `finished`. `turnStarted` (from `handOver`) clears `asked`, `done` and `stopped`.

**Turns in flight.** `handOver` calls `marks.turnStarted` once the turn is handed to the engine; the marker (`TurnInFlight`: engine, session, start, the user's message id once its `message.updated` arrives, and the `ChangeTracker` snapshot it started from, from `ChangeTracker.beforeOf`) is saved under `sessions.inFlight` and refreshed every 30 s (`alive`). It is removed when the turn ends however it ends: the tracker's finished or failed signal, an idle the tracker did not see start, the engine stopping (`engineStopped`), or `sendPrompt` throwing. `deactivate` (and the extension's disposable) call `controller.windowClosing()` first, which stamps the time and freezes the markers, so the engines' shutdown does not count as the turns ending. A new controller that finds markers turns each into a `stopped` mark (`leftovers`); `recoverCutTurns` (after the first activation) asks a ready engine `sessionActivity` and drops the mark when the session is still busy (an opencode server OpenHub did not start), and otherwise runs `ChangeTracker.resume` with the saved snapshot to record the turn's changes and count its files. `openSession` and any `session.status` busy event for a stopped session drop the mark too. The card's buttons post `resumeTurn`: `continue` sends `CONTINUE_TEXT` through `send` (refused with a notice for engines where `keepsPartialTurn` is false), `retry` is `retry()`, `dismiss` clears the mark.

### Math (add to *The webview* bullets, next to Mermaid)

`webview/src/mathMarkdown.ts` adds marked extensions (`mathBlock`: `$$…$$`, `\[…\]` on their own lines; `mathInline`: `$$…$$`, `\[…\]`, `\(…\)`, `$…$`) that render a placeholder holding the escaped source and `data-tex`. `$…$` counts only when `isInlineMath` agrees: no space just inside either `$`, not an amount followed by words, and no digit right after the closing `$`. Code spans and code blocks are lexed before the extensions see them. `MdBlock` calls `mountMath` (`webview/src/math.ts`) for a block whose HTML has `data-tex`: it loads `dist/katex.js` and `dist/katex.css` once (the location is `data-katex-src` on `#root`, set by `chatView.ts`), renders each formula with `trust: false`, `maxSize` 20 and `maxExpand` 500, sanitizes the output with DOMPurify (HTML, MathML and SVG profiles; no links, images, styles or scripts) and caches it per formula. A formula that throws is shown as code with the reason in its title. The KaTeX bundle is its own esbuild entry (`webview/src/katex/index.ts`); a small plugin drops the woff and ttf fonts from KaTeX's stylesheet so only the woff2 files are shipped (`dist/katex-fonts/`, listed in `.vscodeignore`, allowed by the privacy test). `copy-tex` on the block's button posts `copy` with the source.

Bundle sizes (production): `katex.js` 262 KB, `katex.css` 22 KB, fonts 254 KB (20 woff2 files), all loaded only on demand. `webview.js` 424 KB → 437 KB, `webview.css` 90 KB → 94 KB, `extension.js` 805 KB → 816 KB. The third-party notices already listed `katex@0.18.10` (Mermaid bundles it); it is now a direct dev dependency, and the fonts are part of the same MIT-licensed package.

### File links

`openFile` carries `to: 'side'` on Ctrl/Cmd-click; otherwise the controller passes `ViewState.fileLinks` (`opencodeHub.fileLinks.open`) to `ControllerHost.openFile(file, how)`. The host reads a trailing `:57`, `:57:3` or `#L57` with `fileTarget` (only when no file of the whole name exists) and opens: `here` in `ViewColumn.Active` as a pinned tab, `side` in `ViewColumn.Beside` as a preview tab, `preview` in the active column as a preview tab; without `how`, as before. The `/` menu's **Open file links** row posts `setFileLinks`, which updates the setting.

### Paste a link over words

`Composer.onPaste` asks `linkPaste` (`src/shared/sessionStates.ts`) whether the paste links the selection (one `http(s)` address on the clipboard, a one-line selection that is not itself an address) and inserts `[words](url)` with `execCommand('insertText')`, so Undo works; a pasted GitHub link without a selection still becomes a context chip as before.

## Notes for README / FEATURES

- *New lately* row for v0.28.0 could say: "Pick up after a reload, \"Asked you a question\", History tabs with star / hold / done, LaTeX math, file links open where you choose".
- FEATURES cells: History tabs (`r-history-all`), card after a reload (`r-resume-claude-code`), asked pill (`r-asked-question`), math (`r-math`), file links menu (`r-file-links-menu`).
