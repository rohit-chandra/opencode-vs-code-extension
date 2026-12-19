# OpenHub features, in pictures

Every feature OpenHub has shipped so far, each with a picture of how it looks. The [README](../README.md) is the short tour and the [full guide](GUIDE.md) has every detail; each feature below links to its part of the guide.

The pictures are the real chat view, taken by the UI tests (`npm run test:ui`) with sample conversations. Versions say when a feature first arrived; the [changelog](../CHANGELOG.md) has the rest.

## Contents

- 🚀 [Getting started](#start)
- 🧠 [Models and effort](#models)
- 💬 [Reading a reply](#replies)
- 🔍 [Review and steer](#review)
- ⚖️ [Compare and worktrees](#compare)
- 📝 [Plans and forms](#plans)
- ➕ [More context and follow-ups](#context)
- 🤖 [Sub-agents](#agents)
- 🔐 [Secrets and safety](#secrets)
- ✋ [Approvals and questions](#approvals)
- 🗂️ [Sessions](#sessions)
- 🔄 [Reloads, states, math and links](#carry-on)
- ⌨️ [The message box](#message-box)
- 🎙️ [Dictation](#dictation)
- 💰 [Spend, debugger, tests and goals](#workflow)
- 📊 [Usage, MCP, skills and help](#usage)
- 🎨 [Look and feel](#look)

<a name="start"></a>

## 🚀 Getting started

<table>
<tr>
<td width="50%" valign="top">

#### Five engines, one chat
<sub>Since v0.1 · <a href="GUIDE.md#engines">In the guide</a></sub>

Pick **opencode**, **Claude Code**, **Codex (ChatGPT)**, **Copilot / VS Code models** or **Direct BYOK** from the model popup. Each shows its version and whether it is ready; switching keeps the chat, the commands and the shortcuts.

<img src="images/features/engine-menu.png" alt="The engine list in the model popup: opencode, Claude Code, Codex, Copilot and Direct BYOK, each with its version or status">

</td>
<td width="50%" valign="top">

#### Your subscription first
<sub>Since v0.3 · <a href="GUIDE.md#step-4-connect-an-engine">In the guide</a></sub>

Claude Code and Codex offer **Sign in with your Claude / ChatGPT account** before anything else. An API key is the last option, kept in VS Code Secret Storage, and the chat tells you when a key is billing you per token.

<img src="images/features/sign-in.png" alt="Sign in to Claude Code with your Claude account, with Use an API key instead underneath">

<img src="images/features/api-key.png" alt="A bar saying Claude Code is set to use an API key, with Sign in with Claude instead">

</td>
</tr>
<tr>
<td width="50%" valign="top">

#### Back to where you were
<sub>Since v0.17 · <a href="GUIDE.md#sessions">In the guide</a></sub>

A new chat shows your recent sessions of this project, from every engine. One click opens one.

<img src="images/features/welcome.png" alt="The start screen: the OpenHub name and three recent sessions">

</td>
<td width="50%" valign="top">

#### When an engine is missing
<sub><a href="GUIDE.md#if-something-does-not-work">In the guide</a></sub>

If an engine's CLI is not installed or not signed in, the chat says what is wrong and offers **Try again** or another engine. `/doctor` lists versions and the state of every engine.

<img src="images/features/engine-unavailable.png" alt="Codex (ChatGPT) is not available: Codex CLI not found, with Try again and Switch engine">

</td>
</tr>
</table>

<p align="right"><sub><a href="#contents">Back to the contents</a></sub></p>

<a name="models"></a>

## 🧠 Models and effort

<table>
<tr>
<td width="50%" valign="top">

#### Every model, newest first
<sub>Since v0.6 · <a href="GUIDE.md#retry-and-recent-models">In the guide</a></sub>

Click the model's name: a small popup lists the model in use, the ones you picked lately and the newest of each provider. **More models** has the full list by provider, with search. Lists come live from the engine and your account, so a model released today shows up today.

<img src="images/features/model-popup.png" alt="The model popup over the message box with five models and More models">

<img src="images/features/more-models.png" alt="More models: every model grouped by provider, with a search box">

</td>
<td width="50%" valign="top">

#### Which provider, which account
<sub>Since v0.23 · <a href="GUIDE.md#the-message-box">In the guide</a></sub>

The message box says where the model runs ("Sonnet 5.5 · Copilot"). Point at it for the engine and its version, the provider and how you are signed in.

<img src="images/features/model-card.png" alt="The hover card on the model button: engine opencode 1.19.6, provider Anthropic, signed in with a subscription">

</td>
</tr>
<tr>
<td width="50%" valign="top">

#### Every Claude version by name
<sub>Since v0.7 · <a href="GUIDE.md#retry-and-recent-models">In the guide</a></sub>

With Claude Code the picker lists the models your account has, then every other Claude version with its real name. Nothing is called "latest".

<img src="images/features/claude-models.png" alt="The Claude Code model list: Default (Opus 5.5), Opus 5.5, Fable 5.2, Sonnet 5.5, Haiku 5.5, Opus Plan Mode">

</td>
<td width="50%" valign="top">

#### Effort as a slider
<sub>Since v0.6 · <a href="GUIDE.md#effort">In the guide</a></sub>

Models that can think harder or lighter get a slider from **Default** to the levels that model has (Low, Med, High, XHigh, Max). The line under it says what the level trades.

<img src="images/features/effort.png" alt="The effort slider under the model list, set to Default, with stops up to Max">

</td>
</tr>
<tr>
<td width="50%" valign="top">

#### Know what a model costs before you pick it
<sub>Since v0.11 · <a href="GUIDE.md#model-details">In the guide</a></sub>

The **ⓘ** on a model's row opens its effort levels, context size and prices per million tokens, with where each figure comes from. Copilot's are in AI credits.

<img src="images/features/model-details.png" alt="Details of a Copilot model: effort set in VS Code, 1M token context, prices in credits">

<img src="images/features/model-details-effort.png" alt="Details of Opus 5.5: effort levels, 200K context, prices in dollars">

</td>
<td width="50%" valign="top">

#### Models that don't load say why
<sub>Since v0.11.1 · <a href="GUIDE.md#retry-and-recent-models">In the guide</a></sub>

If an engine is slow to answer, the picker says what it is waiting for and retries by itself; **Try again** and **Connect provider** are right there. No reload needed.

<img src="images/features/models-failed.png" alt="The model popup saying the models of opencode could not be loaded, with Try again and Connect provider">

</td>
</tr>
</table>

<p align="right"><sub><a href="#contents">Back to the contents</a></sub></p>

<a name="replies"></a>

## 💬 Reading a reply

<table>
<tr>
<td width="50%" valign="top">

#### Every step, one quiet line
<sub>Since v0.10 · <a href="GUIDE.md#steps-of-a-reply">In the guide</a></sub>

Thinking, reads, searches, edits and commands are one small line each, with an icon in the provider's colour. A failed step is always red.

<img src="images/features/steps.png" alt="A reply's steps: Thought, Read, Ran 2 commands, Edited, a docs search and a failed command in red">

</td>
<td width="50%" valign="top">

#### Steps fold and open
<sub>Since v0.21 · <a href="GUIDE.md#steps-of-a-reply">In the guide</a></sub>

Finished steps of the same kind fold into one line ("Wrote 3 files"). Click any line for its complete input and output; commands keep an IN / OUT box like a terminal.

<img src="images/features/steps-folded.png" alt="Folded steps such as Wrote 3 files and Ran 2 commands between short notes">

<img src="images/features/step-open.png" alt="An opened Read step with its input and output, and a command with its IN and OUT box">

</td>
</tr>
<tr>
<td width="50%" valign="top">

#### One turn, one answer, one footer
<sub>Since v0.22 · <a href="GUIDE.md#one-turn-one-answer-one-footer">In the guide</a></sub>

While the agent works you see every step. When the turn is over, its work folds into one line ("Worked for 3m 41s · 4 agents, 2 commands") and the answer stands under it, with one row of icons.

<img src="images/features/turn-running.png" alt="A turn still running: a skill, commands, searches and agents with their times">

<img src="images/features/turn-folded.png" alt="The same turn finished: Worked for 3m 41s in one line, the answer under it">

</td>
<td width="50%" valign="top">

#### Long output, shortened
<sub>Since v0.22 · <a href="GUIDE.md#steps-of-a-reply">In the guide</a></sub>

A long output shows 10 lines; the rest is one click away, or in an editor tab.

<img src="images/features/long-output.png" alt="An agent's long output shortened, with Show prompt and Open transcript">

</td>
</tr>
<tr>
<td width="50%" valign="top">

#### What answered, and what it cost
<sub>Since v0.22 · <a href="GUIDE.md#token-usage">In the guide</a></sub>

The **ⓘ** under an answer shows the model that produced it, the turn's tokens in, cached and out, and the cost.

<img src="images/features/reply-details.png" alt="The reply details card: claude-sonnet-5-5, 8.2k in, 15k cached, 852 out, $0.04">

</td>
<td width="50%" valign="top">

#### Days and model switches
<sub>Since v0.23 · <a href="GUIDE.md#your-messages-days-and-model-switches">In the guide</a></sub>

Your messages span the chat. A dated line marks where a session carries over to a new day, and "Switched to …" where you changed the model.

<img src="images/features/day-lines.png" alt="A conversation with a Wed, Dec 16 line and Switched to Claude Opus 5.5 lines">

</td>
</tr>
<tr>
<td width="50%" valign="top">

#### Diagrams, drawn in the reply
<sub>Since v0.16 · <a href="GUIDE.md#search-diagrams-math-and-bookmarks">In the guide</a></sub>

A `mermaid` block becomes a diagram in your theme's colours, with **Code**, **Expand** and **Copy**. Nothing is fetched from the network.

<img src="images/features/diagram.png" alt="A mermaid flowchart drawn in a reply, with Code, Expand and Copy">

</td>
<td width="50%" valign="top">

#### The line says what is happening
<sub>Since v0.29 · <a href="GUIDE.md#what-the-agent-is-doing-right-now">In the guide</a></sub>

*Thinking* only while the model thinks. Otherwise *Working*, *Running* with the command, *Waiting for agents*, a retry in the engine's words, or *No word from Claude Code for 40s*. Each state has its own icon and a timer that starts when the state does.

<img src="images/features/status-states.png" alt="The line above the message box: Running npm test, 1m 05s, with a spinner">

</td>
</tr>
<tr>
<td width="50%" valign="top">

#### Waiting for a background task
<sub>Since v0.29 · <a href="GUIDE.md#when-a-turn-waits-for-something-in-the-background">In the guide</a></sub>

The reply has ended and `gh run watch` still runs: a strip says what the turn waits for, for how long, the command's last output, and that nothing is needed from you. Agent Smith looks up at it and waits too. Claude Code reports this; other engines never show it.

<img src="images/features/waiting-strip.png" alt="A strip under the reply: Waiting for 1 background task, 4m 18s, gh run watch, its last output, and Claude carries on when it finishes">

</td>
<td width="50%" valign="top">

#### Everything in the background, and stopping one task
<sub>Since v0.29 · <a href="GUIDE.md#when-a-turn-waits-for-something-in-the-background">In the guide</a></sub>

**Details** lists each background command with its recent output and **Open full output**, and each agent with its current step. **Stop this task** (Claude Code) ends one command and leaves the turn running.

<img src="images/features/waiting-details.png" alt="Running in the background: Watch the CI run with its output, a Monitor, and an agent with Open in agent map">

</td>
</tr>
</table>

<p align="right"><sub><a href="#contents">Back to the contents</a></sub></p>

<a name="review"></a>

## 🔍 Review and steer

<table>
<tr>
<td width="50%" valign="top">

#### See what a turn changed
<sub>Since v0.26 · <a href="GUIDE.md#review-changes">In the guide</a></sub>

"Changed 16 files +415 −15" under the answer, on every engine, folded to one line with **Keep all** and **Review** (since v0.30). Open it for the files, each with **Keep** and **Undo**; click one for a VS Code diff of it before and after the turn. **Undo all…** asks in the card's last row and keeps your own later edits. A turn you have decided on becomes a quiet "✓ Kept 16 files" line.

<img src="images/features/changes-card.png" alt="Changed 16 files +415 −15 · 13 to review, with Keep all and Review, opened: three files kept and dimmed, the others with Keep and Undo, and Undo all at the bottom">

<img src="images/features/changes-undo-all.png" alt="The card's last row asking: Undo all 16 files? They go back as they were before this turn. Cancel, Undo all">

</td>
<td width="50%" valign="top">

#### Session changes
<sub>Since v0.26 · <a href="GUIDE.md#review-changes">In the guide</a></sub>

Every file the agent changed in the session, the turns that touched it, and whether you kept or undid it. **Review** steps through the files left, with Keep and Undo in the diff editor's title bar.

<img src="images/features/changes-sheet.png" alt="The Session changes sheet: Whole session, Last turn and To review, three files with their turns and line counts, and Review 3 files, Keep all, Undo all">

</td>
</tr>
<tr>
<td width="50%" valign="top">

#### An editable queue
<sub>Since v0.26 · <a href="GUIDE.md#queue-and-steering">In the guide</a></sub>

Messages sent during a reply wait under **Queued**. Edit one where it is, drag it to another place, remove it (with Undo) or send it later.

<img src="images/features/queue.png" alt="The Queued list over the message box with three messages, one hovered with Steer now, edit, send later, remove and a drag handle">

<img src="images/features/queue-edit.png" alt="A queued message being edited in place, with Save and Cancel">

</td>
<td width="50%" valign="top">

#### Steer now
<sub>Since v0.26 · <a href="GUIDE.md#queue-and-steering">In the guide</a></sub>

**Steer now** (`Ctrl+Enter`) hands a message to the agent while it works: it reads it after its current step, in the same reply, on Claude Code, OpenCode 2, Direct BYOK and Copilot. Engines that cannot take it mid-reply offer **Stop and send**.

<img src="images/features/steered.png" alt="A message marked Steered in after 2 steps, and another waiting with Reaches the agent after its current step">

<img src="images/features/stop-and-send.png" alt="A card explaining that opencode cannot take a message during a reply, with Stop and send, Keep it queued and Don't ask again">

</td>
</tr>
</table>

<a name="compare"></a>

## ⚖️ Compare and worktrees

<table>
<tr>
<td width="50%" valign="top">

#### Compare two models
<sub>Since v0.27 · <a href="GUIDE.md#compare-models">In the guide</a></sub>

**Compare with…** in the model popup sends your next message to a second model too, of any engine, then turns itself off. A card shows both answers with time and cost: keep either one, ask both again, or open them side by side.

<img src="images/features/compare-card.png" alt="Compared 2 models: Sonnet 5.5 and GPT-5.6 Terra, each with time, cost and the start of its answer, a Both and Differ line, and Keep buttons">

</td>
<td width="50%" valign="top">

#### Two agents, two worktrees
<sub>Since v0.27 · <a href="GUIDE.md#compare-models">In the guide</a></sub>

In build mode in a git repository both models work as agents, each in a worktree of its own, and your folder stays as it was. Review each agent’s changes, keep one (it is merged and the other removed), or discard both.

<img src="images/features/compare-agents.png" alt="Compared 2 agents, each in its own worktree: files and lines per agent, Review changes, Keep Sonnet’s changes, Keep GPT-5.6’s and Discard both">

</td>
</tr>
<tr>
<td colspan="2" valign="top">

#### Side by side
<sub>Since v0.27 · <a href="GUIDE.md#compare-models">In the guide</a></sub>

The answers as columns in an editor tab, with **Continue with …**, **Copy** and **Add a model**. **Highlight differences** makes one small call, only when you click it, and marks what only one answer says.

<img src="images/features/compare-side-by-side.png" alt="An editor tab with the question, a Both and Differ line, and the answers of Sonnet 5.5 and GPT-5.6 Terra in two columns with time, cost and tokens">

</td>
</tr>
<tr>
<td width="50%" valign="top">

#### Worktree sessions
<sub>Since v0.27 · <a href="GUIDE.md#worktree-sessions">In the guide</a></sub>

**New session in a worktree** gives a session its own branch and folder next to the project, so two agents can change files at once. The header shows the branch.

<img src="images/features/worktree-menu.png" alt="The + menu at the top of the chat: New session, and New session in a worktree">

</td>
<td width="50%" valign="top">

#### Merge, open a PR, or discard
<sub>Since v0.27 · <a href="GUIDE.md#worktree-sessions">In the guide</a></sub>

When a worktree session has changed files: **Merge into main** (a conflict is taken back and named), **Open PR**, **Open folder**, **Review** as one diff, or **Discard**.

<img src="images/features/worktree-done.png" alt="Refund rounding is done, +42 −7 in 3 files, with Merge into main, Open PR, Open folder, Review and Discard">

</td>
</tr>
</table>

<a name="plans"></a>

## 📝 Plans and forms

<table>
<tr>
<td colspan="2" valign="top">

#### Plans as documents
<sub>Since v0.27 · <a href="GUIDE.md#plans-as-documents">In the guide</a></sub>

The agent’s plan opens in its own tab, numbered like a file. Comment on any line, send the comments back for a revision, edit it yourself, or **Approve and build**.

<img src="images/features/plan-document.png" alt="plan.md in an editor tab: five numbered steps, two commented lines, and the comments for the agent beside them">

</td>
</tr>
<tr>
<td width="50%" valign="top">

#### Plan waiting for you
<sub>Since v0.27 · <a href="GUIDE.md#plans-as-documents">In the guide</a></sub>

In the chat, a card says a plan waits, opens it, or approves it in one click.

<img src="images/features/plan-card.png" alt="Plan waiting for you: Plan: keep money in cents, 9 lines, 2 comments, with Open plan and Approve and build">

</td>
<td width="50%" valign="top">

#### Forms for MCP servers
<sub>Since v0.27 · <a href="GUIDE.md#forms-for-mcp-servers">In the guide</a></sub>

An MCP server that needs details in the middle of a call gets a form with the right fields. **Send** checks them first; only what you type goes to that server.

<img src="images/features/mcp-form.png" alt="jira needs a few details: Project, Type, Summary, Your email and Story points, with Send, Decline and Cancel the call">

</td>
</tr>
</table>

<a name="context"></a>

## ➕ More context and follow-ups

<table>
<tr>
<td width="50%" valign="top">

#### Terminal, GitHub and PDF
<sub>Since v0.27 · <a href="GUIDE.md#more-context-terminal-github-and-pdf">In the guide</a></sub>

The **+** menu adds the last terminal command with its output, a terminal selection, a GitHub issue or pull request (or paste its link), or a PDF’s text. Each becomes a chip that goes with your next message.

<img src="images/features/context-menu.png" alt="The + menu: Attach file, Mention file, Terminal output, Terminal selection, GitHub issue or PR, and PDF">

<img src="images/features/context-chips.png" alt="Three chips over the message box: npm run build, exit 2, 38 lines; #212 Refunds off by 1¢; VAT-rules-2026.pdf, 14 pages">

</td>
<td width="50%" valign="top">

#### Suggested next
<sub>Since v0.27 · <a href="GUIDE.md#suggested-next">In the guide</a></sub>

After a turn that did work and left something undone, one suggested task under the answer: start it in a new session, send it here, or dismiss it.

<img src="images/features/suggested-next.png" alt="Under the answer, Suggested next: Fix the same rounding in the CSV invoice export, with Start in new session, Here and Dismiss">

</td>
</tr>
<tr>
<td width="50%" valign="top">

#### Drafts that survive a reload
<sub>Since v0.27 · <a href="GUIDE.md#the-message-box">In the guide</a></sub>

What you typed but did not send comes back after the view reloads or VS Code restarts. Prompts never take the keyboard: a stray Enter cannot answer one, and **Alt+1/2/3** answers on purpose.

<img src="images/features/draft-restored.png" alt="A Run a command prompt with Alt+1, Alt+2 and Alt+3 on its buttons, and Draft restored from before the reload over the message box">

</td>
<td width="50%" valign="top"></td>
</tr>
</table>

<a name="agents"></a>

## 🤖 Sub-agents

<table>
<tr>
<td width="50%" valign="top">

#### A live count of agents
<sub>Since v0.9 · <a href="GUIDE.md#sub-agents">In the guide</a></sub>

When the model hands work to sub-agents, each is named by its task, and a pill in the message box says how many are running.

<img src="images/features/agents-pill.png" alt="A reply with three agents named by their task and a pill showing 2 running">

</td>
<td width="50%" valign="top">

#### The agent map
<sub>Since v0.13 · <a href="GUIDE.md#sub-agents">In the guide</a></sub>

Who started whom (Claude Code nests agents started by agents), how long each has run and how big its context is.

<img src="images/features/agent-map.png" alt="The agent map: seven agents, some nested under the agent that started them">

</td>
</tr>
<tr>
<td width="50%" valign="top">

#### An agent's details
<sub>Since v0.13 · <a href="GUIDE.md#sub-agents">In the guide</a></sub>

Who spawned it, how long it ran, its context and model, the full prompt with a copy button, and every tool call.

<img src="images/features/agent-details.png" alt="An agent's details: running for 3m 48s, 119,600 tokens of context, its prompt and tool calls">

</td>
<td width="50%" valign="top">

#### Open any agent's transcript
<sub>Since v0.14 · <a href="GUIDE.md#sub-agents">In the guide</a></sub>

The prompt it was given, then every step it took with its output, exactly like a reply in the chat.

<img src="images/features/transcript.png" alt="The transcript of one sub-agent: its prompt, then its steps with input and output">

</td>
</tr>
</table>

<p align="right"><sub><a href="#contents">Back to the contents</a></sub></p>

<a name="secrets"></a>

## 🔐 Secrets and safety

<table>
<tr>
<td width="50%" valign="top">

#### A secret check before sending
<sub>Since v0.28 · <a href="GUIDE.md#tokens-and-passwords-in-messages">In the guide</a></sub>

When a message or its attachments hold a token, key or password, a card opens before anything is sent, with the token marked in the message box. **Save for the agent to use** (Recommended), **Mask it** or **Send anyway**; **×** or `Esc` closes it without sending. The check runs on your computer.

<img src="images/features/secret-card.png" alt="Your message has a personal access token, with a close button: Save for the agent to use, Recommended, with a name, the one site it is for and how long to keep it; Mask it; Send anyway. The token is marked in the message box">

</td>
<td width="50%" valign="top">

#### Send anyway, knowing what it means
<sub>Since v0.28 · <a href="GUIDE.md#tokens-and-passwords-in-messages">In the guide</a></sub>

**Send anyway** says plainly where the token ends up: in the model's context, this chat's history and the CLI's history files. Rotate it once you're done.

<img src="images/features/send-anyway.png" alt="Send anyway chosen: the model will see the token, and it stays in the chat history and the CLI&#x27;s history files, with a tip to revoke or rotate it">

</td>
</tr>
<tr>
<td width="50%" valign="top">

#### Saved secrets
<sub>Since v0.28 · <a href="GUIDE.md#saved-secrets">In the guide</a></sub>

Each secret with the one site it works on, how long it is kept and when an agent last used it, never the value. **Copy** clears the clipboard after 30 seconds; **Replace…**, **Remove** and **Add secret…**. Also **OpenHub: Manage Saved Secrets**.

<img src="images/features/saved-secrets.png" alt="The Saved secrets panel: wiki-pat, jira-token and grafana-key, each with its site, how long it is kept and when it was last used, with Copy, Replace and Remove">

</td>
<td width="50%" valign="top">

#### The agent uses it, you approve
<sub>Since v0.28 · <a href="GUIDE.md#what-the-agent-does-with-a-saved-secret">In the guide</a></sub>

The agent calls `openhub_request` and OpenHub adds the token itself: HTTPS only, the exact site, no redirects. The first read asks, and every change asks with a summary and **See change**.

<img src="images/features/saved-secret-ask.png" alt="Agent wants to change the wiki: PUT wiki.example.com/rest/api/content/48213, updates the page Release notes +34 −6 lines, with Allow once, Deny and See change">

</td>
</tr>
<tr>
<td width="50%" valign="top">

#### Engines start without your secrets
<sub>Since v0.28 · <a href="GUIDE.md#engines-start-without-your-secrets">In the guide</a></sub>

Engines and their MCP servers start without `GITHUB_TOKEN`, AWS keys and other secret-looking variables. **Allow** one per project, and when a tool fails for want of one, a card says which.

<img src="images/features/clean-env.png" alt="Started Claude Code without 3 secrets: GITHUB_TOKEN, AWS_SECRET_ACCESS_KEY and NPM_TOKEN, each with Allow, and later a card saying gh needs GITHUB_TOKEN with Allow for this project and Not now">

</td>
<td width="50%" valign="top">

#### Kept from the agent
<sub>Since v0.28 · <a href="GUIDE.md#protected-files">In the guide</a></sub>

An agent's file tool that reaches for `.env` or a key is refused: "Blocked: read .env (protected file)", with **Allow once** where the engine can take it.

<img src="images/features/protected-blocked.png" alt="Blocked: read .env (protected file), and a card Kept .env from the agent with Allow once and Protected files">

</td>
</tr>
<tr>
<td width="50%" valign="top">

#### Protected files
<sub>Since v0.28 · <a href="GUIDE.md#protected-files">In the guide</a></sub>

The list the agents may not open, with **Add pattern…**, **Reset to defaults** and how each engine is held to it. A shell command can still read a file: the command guard warns about common ones.

<img src="images/features/protected-files.png" alt="The Protected files panel: .env, .env.*, *.pem, *.key, id_rsa*, ~/.ssh/* and more, each with a remove button, Add pattern and Reset to defaults, and By engine: Claude Code Blocked">

</td>
<td width="50%" valign="top">

#### Dangerous commands ask first
<sub>Since v0.28 · <a href="GUIDE.md#command-guard">In the guide</a></sub>

A recursive delete outside the project, a force push, `DROP TABLE` or `curl | sh` turns the request red: the reason, **Deny** first, no "always". Asked in Auto mode too.

<img src="images/features/dangerous-command.png" alt="Dangerous command: rm -rf ./dist ../shared/cache, deletes files outside this project with no way back, with Deny, Allow once and No always for this one">

</td>
</tr>
<tr>
<td width="50%" valign="top">

#### Stopped as it starts
<sub>Since v0.28 · <a href="GUIDE.md#command-guard">In the guide</a></sub>

Engines that don't ask first (Codex) have the reply stopped as the command starts, and the card says it may already have run. Keep Codex's sandbox on.

<img src="images/features/codex-stop.png" alt="Reply stopped: dangerous command, git push --force origin main; Codex runs commands without asking, it may already have run; Leave stopped and Let it continue, and a note to keep the sandbox on workspace-write">

</td>
<td width="50%" valign="top">

#### No AI co-author on commits
<sub>Since v0.32 · <a href="GUIDE.md#no-ai-co-author-on-commits-and-pull-requests">In the guide</a></sub>

Commits and pull requests an agent makes from OpenHub carry only your name, for every engine. `/` → **AI co-author** says how each engine keeps the line out, and switches it back on per workspace.

<img src="images/features/ai-coauthor-sheet.png" alt="Commits and pull requests: Off (default) and On, how it stays off per engine (opencode, Claude Code, Codex, GitHub Copilot, your own endpoint), the git hook with 3 lines removed in this workspace, the pull request check, Outside OpenHub, and VS Code's own Add AI co-author setting">

</td>
</tr>
<tr>
<td width="50%" valign="top">

#### A pull request that still has the line
<sub>Since v0.32 · <a href="GUIDE.md#no-ai-co-author-on-commits-and-pull-requests">In the guide</a></sub>

A quiet line under the turn names the commit the hook cleaned. When an agent's pull request text still ends with "Generated with …", a card offers **Remove it** (`gh pr edit`) or **Keep it**.

<img src="images/features/ai-coauthor-pr-card.png" alt="Under a turn: Commit 3f2a91c, removed Co-Authored-By: Claude Sonnet 5.5 struck through, and a card Pull request #42 has an AI line with the Generated with Claude Code line struck through, Remove it, Keep it and Don't check pull requests">

</td>
<td></td>
</tr>
</table>

<p align="right"><sub><a href="#contents">Back to the contents</a></sub></p>

<a name="approvals"></a>

## ✋ Approvals and questions

<table>
<tr>
<td width="50%" valign="top">

#### Ask or Auto
<sub>Since v0.4 · <a href="GUIDE.md#ask-or-auto">In the guide</a></sub>

In **Ask** mode the agent waits for you before commands, file edits and tool calls: **Allow once**, **Always allow** or **Deny**. **Auto** lets it go ahead. The switch is in the message box.

<img src="images/features/permission.png" alt="An approval card for rm -rf dist && npm run build with Allow once, Always allow and Deny">

<img src="images/features/approvals.png" alt="The approvals menu: Ask before acting, or Auto">

</td>
<td width="50%" valign="top">

#### Questions from the agent
<sub>Since v0.6 · <a href="GUIDE.md#questions-from-the-agent">In the guide</a></sub>

When the agent asks clarifying questions, they come one at a time, each with its options and room for your own answer.

<img src="images/features/question.png" alt="Question 1 of 3: Which database should the service use? Postgres, SQLite, or your own answer">

</td>
</tr>
</table>

<p align="right"><sub><a href="#contents">Back to the contents</a></sub></p>

<a name="sessions"></a>

## 🗂️ Sessions

<table>
<tr>
<td width="50%" valign="top">

#### One history for every engine
<sub>Since v0.17 · <a href="GUIDE.md#sessions">In the guide</a></sub>

History lists your sessions newest first, each tagged with its engine in that engine's colour. A chat started in the terminal with `claude`, `codex` or `opencode` is here too, and continues from here.

<img src="images/features/history.png" alt="The session history: This project, All projects, search and an engine filter">

</td>
<td width="50%" valign="top">

#### All projects
<sub>Since v0.18 · <a href="GUIDE.md#sessions">In the guide</a></sub>

Switch to **All projects** to find anything, grouped by folder. A session of another project opens to read; **Open <folder>** continues it there, **Use as context here** brings it into this chat.

<img src="images/features/all-projects.png" alt="All projects: sessions grouped by folder, the open project first">

<img src="images/features/other-project.png" alt="A session from another project, with Open docs-site and Use as context here">

</td>
</tr>
<tr>
<td width="50%" valign="top">

#### Sessions name themselves
<sub>Since v0.22 · <a href="GUIDE.md#session-names">In the guide</a></sub>

A new session is named once after what the chat is about. A name you gave it is never replaced, and `opencodeHub.sessions.autoName` turns it off.

<img src="images/features/engine-tags.png" alt="Session history with engine tags in each engine's colour">

</td>
<td width="50%" valign="top">

#### Know when a session needs you
<sub>Since v0.24 · <a href="GUIDE.md#when-a-session-needs-you">In the guide</a></sub>

Run several sessions at once. A banner over the message box names the ones waiting for you, and lets you allow a short, ordinary command once. History lists **Needs you** first, and since v0.28 has [tabs](#carry-on) for each state.

<img src="images/features/attention-banner.png" alt="A banner: 2 sessions need you, Why is the CI job flaky wants to run npm test, with Deny, Allow once and View">

<img src="images/features/attention-history.png" alt="History with Needs you, Working and Recent sections">

</td>
</tr>
<tr>
<td width="50%" valign="top">

#### You choose how far each event goes
<sub>Since v0.24 · <a href="GUIDE.md#notification-settings">In the guide</a></sub>

For approvals, questions, finished and failed sessions: off, in OpenHub only, a VS Code notification, or a desktop notification too. A sound and a test button are there as well.

<img src="images/features/notifications.png" alt="Notification settings with Off, In OpenHub, + VS Code and + Desktop for each event">

</td>
<td width="50%" valign="top">

#### Fork and rewind from any message
<sub>Since v0.15 · <a href="GUIDE.md#fork-and-rewind">In the guide</a></sub>

Four actions on every message you sent: **Fork session**, **Rewind code**, **both**, or **Rewind session**. Full support on opencode and Claude Code.

<img src="images/features/rewind.png" alt="The message actions menu: Fork session from here, Rewind code to here, Fork session and rewind code, Rewind session to here">

</td>
</tr>
<tr>
<td width="50%" valign="top">

#### Search everything, even inside steps
<sub>Since v0.16 · <a href="GUIDE.md#search-diagrams-math-and-bookmarks">In the guide</a></sub>

`Ctrl+F` marks every match and steps through them, including matches hidden in a closed step's output.

<img src="images/features/search.png" alt="Searching for VERIFY: 1 of 3, 2 inside an open step">

<img src="images/features/search-step.png" alt="The search stopped on a step and opened it">

</td>
<td width="50%" valign="top">

#### Bookmarks
<sub>Since v0.16 · <a href="GUIDE.md#search-diagrams-math-and-bookmarks">In the guide</a></sub>

Bookmark a reply to keep it within reach; **Bookmarks** in the `/` menu takes you back to it. They stay on your machine with the session.

<img src="images/features/bookmarks.png" alt="Bookmarks in this session, with one saved reply">

</td>
</tr>
<tr>
<td width="50%" valign="top">

#### Waiting is not "needs you"
<sub>Since v0.29 · <a href="GUIDE.md#when-a-session-needs-you">In the guide</a></sub>

A session whose turn only waits for a background command gets a grey hourglass in History, under **Working** after the busy ones. No badge, no banner, no notification: there is nothing for you to do.

<img src="images/features/waiting-history.png" alt="History: Rename the ledger columns is working, Ship the VAT fix has an hourglass and Waiting for 1 background task, gh run watch">

</td>
<td></td>
</tr>
</table>

<p align="right"><sub><a href="#contents">Back to the contents</a></sub></p>

<a name="carry-on"></a>

## 🔄 Reloads, states, math and links

<table>
<tr>
<td width="50%" valign="top">

#### Pick up after a reload
<sub>Since v0.28 · <a href="GUIDE.md#pick-up-after-a-reload">In the guide</a></sub>

A reply cut off by a VS Code reload leaves a card with **Continue** (opencode, Claude Code, Codex), **Try again from start** and **Dismiss**, and the session shows under Needs you.

<img src="images/features/resume-reload.png" alt="Stopped when VS Code reloaded at 02:31 PM: Claude Code kept what it did so far, 2 files changed, with Continue, Try again from start and Dismiss">

</td>
<td width="50%" valign="top">

#### Asked you a question
<sub>Since v0.28 · <a href="GUIDE.md#when-a-session-needs-you">In the guide</a></sub>

A reply that ends by asking you something gets a blue tag and joins Needs you. Spotted on your computer from the last paragraph; no extra model call.

<img src="images/features/asked-question.png" alt="A reply ending with Which do you prefer?, and a blue Asked you a question tag next to its icons">

</td>
</tr>
<tr>
<td width="50%" valign="top">

#### History tabs, stars and holds
<sub>Since v0.28 · <a href="GUIDE.md#states-and-priority">In the guide</a></sub>

**All · Needs you · Working · On hold · Done**, with counts. Star a session to keep it on top, put one on hold, or mark it done.

<img src="images/features/history-tabs.png" alt="History on the Needs you tab: a starred session waiting for approval and two that asked a question, with star, hold and done on the hovered row">

</td>
<td width="50%" valign="top">

#### Math in replies
<sub>Since v0.28 · <a href="GUIDE.md#search-diagrams-math-and-bookmarks">In the guide</a></sub>

LaTeX drawn with KaTeX, loaded only when a reply has math, with **LaTeX** to copy the source. Dollar amounts and code stay as written.

<img src="images/features/math.png" alt="A reply with an annuity formula drawn as a block with a LaTeX copy button, inline math, dollar amounts left as text and a broken formula shown as red code">

</td>
</tr>
<tr>
<td width="50%" valign="top">

#### File links where you want them
<sub>Since v0.28 · <a href="GUIDE.md#steps-of-a-reply">In the guide</a></sub>

File links in replies open to the side by default; `/` → **Open file links**: Here, To the side or Preview. Ctrl/Cmd-click always opens to the side.

<img src="images/features/file-links.png" alt="The / menu with While agents work, Options (Protected files, Environment) and View, where Open file links offers Here, To the side and Preview">

</td>
<td width="50%" valign="top">

#### Paste a link over words
<sub>Since v0.28 · <a href="GUIDE.md#the-message-box">In the guide</a></sub>

Select words in the message box and paste a web address: they become a Markdown link instead of being replaced. Undo takes it back.

<img src="images/features/paste-link.png" alt="The message box reading Follow [the rounding rules](https://tax.example.gov/vat/rounding) from the tax office">

</td>
</tr>
</table>

<p align="right"><sub><a href="#contents">Back to the contents</a></sub></p>

<a name="message-box"></a>

## ⌨️ The message box

<table>
<tr>
<td width="50%" valign="top">

#### Everything is one `/` away
<sub>Since v0.21 · <a href="GUIDE.md#slash-commands">In the guide</a></sub>

`/` opens one menu for the companion, context, session, model, MCP servers, usage, bookmarks, providers, Doctor and Feedback. Type to filter; it finds slash commands too, including the engine's own commands and skills.

<img src="images/features/slash-menu.png" alt="The / menu: Agent Smith switch, Context, Session and Model sections">

<img src="images/features/slash-commands.png" alt="Typing / lists commands such as /new, /sessions, /model, /mcp and /usage">

</td>
<td width="50%" valign="top">

#### Attach files, selections and images
<sub>Since v0.1 · <a href="GUIDE.md#attachments">In the guide</a></sub>

`@` searches files, `+` attaches from your computer or the project, the file you have open waits as a dashed chip, and images can be pasted.

<img src="images/features/attachments.png" alt="Attachment chips for a file, a selection and a pasted screenshot, and an @ mention">

<img src="images/features/current-file.png" alt="The current file offered as a dashed chip above the message box">

</td>
</tr>
<tr>
<td width="50%" valign="top">

#### Send later
<sub>Since v0.7 · <a href="GUIDE.md#send-later">In the guide</a></sub>

The clock next to Send schedules the message: in 30 minutes, tomorrow at 9, a date you pick, or **when this reply is done**. Waiting messages are listed with a countdown and can be sent now, edited, moved or cancelled.

<img src="images/features/send-later.png" alt="The send later menu: In 30 minutes, In 1 hour, In 3 hours, Tomorrow at 9:00, Choose date and time">

<img src="images/features/scheduled.png" alt="Scheduled messages above the message box, one not sent with the reason">

</td>
<td width="50%" valign="top">

#### Type while it works
<sub>Since v0.16.1 · <a href="GUIDE.md#the-message-box">In the guide</a></sub>

A message sent while a reply is being written is never lost: Enter and Send always do something.

<img src="images/features/send-while-busy.png" alt="A follow-up typed in the message box while the agent is thinking">

</td>
</tr>
<tr>
<td width="50%" valign="top">

#### `!` runs a command
<sub>Since v0.25 · <a href="GUIDE.md#-commands">In the guide</a></sub>

`!npm test` runs in your project, not through the model. The card folds repeats and shows the errors; **Send to agent** hands the output over, shortened when it is long, with the full log saved.

<img src="images/features/shell.png" alt="Command cards for git status and a failing npm test, with Send to agent and the token count">

</td>
<td width="50%" valign="top">

#### Quote and side questions
<sub>Since v0.25 · <a href="GUIDE.md#quote-and-side-questions">In the guide</a></sub>

Select text in a reply for **Quote** (it goes in your next message) or **Side question**: answered from the conversation but not added to it.

<img src="images/features/selection.png" alt="Selected text in a reply with the Quote and Side question bar">

<img src="images/features/side-question.png" alt="The side question sheet, marked Not added to this session, with its answer">

</td>
</tr>
<tr>
<td width="50%" valign="top">

#### Quote one line of output
<sub>Since v0.25 · <a href="GUIDE.md#-commands">In the guide</a></sub>

Point at an error line in a command card and quote just that line.

<img src="images/features/quote.png" alt="A quoted line from npm test waiting above the message box">

</td>
<td width="50%" valign="top">

#### The computer stays awake
<sub>Since v0.25 · <a href="GUIDE.md#keep-the-computer-awake">In the guide</a></sub>

While agents work, OpenHub keeps the computer from sleeping (on mains power), and the header says **Awake**. Choose **Never**, **While agents run** or **While any reply runs**.

<img src="images/features/keep-awake.png" alt="The Keep computer awake menu: Never, While agents run, While any reply runs, Give up after, Also keep the screen on">

<img src="images/features/awake-chip.png" alt="The Awake chip in the chat's header">

</td>
</tr>
</table>

<p align="right"><sub><a href="#contents">Back to the contents</a></sub></p>

<a name="dictation"></a>

## 🎙️ Dictation

<table>
<tr>
<td width="50%" valign="top">

#### Talk instead of typing
<sub>Since v0.31 · <a href="GUIDE.md#dictation">In the guide</a></sub>

Click the mic next to Send, or press `Ctrl+Shift+Space` (hold it to talk). Words go in at the cursor, grey while they may still change; the aurora ribbon swells with your voice and the box's edge glows. Click the pill to keep the text, `Esc` to put the box back.

<img src="images/features/dictation-recording.png" alt="The message box while dictating: Please refactor, then the token check in grey, and a pill with a red dot, an orange-to-violet ribbon, 0:06 and Stop">

</td>
<td width="50%" valign="top">

#### Asked first, never installed by itself
<sub>Since v0.31 · <a href="GUIDE.md#the-openhub-voice-add-on">In the guide</a></sub>

Recording needs the small OpenHub Voice add-on, which runs on your own computer, also in WSL or SSH. OpenHub offers it and installs it only when you click **Install OpenHub Voice**.

<img src="images/features/dictation-addon.png" alt="A card over the message box: Dictation needs one more piece, with Install OpenHub Voice, See it on the Marketplace and Cancel">

</td>
</tr>
<tr>
<td width="50%" valign="top">

#### A free speech model on your computer
<sub>Since v0.31 · <a href="GUIDE.md#speech-models">In the guide</a></sub>

A one-time download of 464 MB: your voice never leaves the machine, and no key or account is needed. Or use your own OpenAI or Groq key. The model's licence is shown under the button.

<img src="images/features/dictation-model.png" alt="A card: Dictation needs a speech model, A one-time download of 464 MB, with Download, Use my own API key and Not now, and the model's licence">

</td>
<td width="50%" valign="top">

#### Dictation settings
<sub>Since v0.31 · <a href="GUIDE.md#dictation-settings">In the guide</a></sub>

Where speech becomes text, the model with Download and Remove, the light model when the computer can't keep up, the language, what happens when you stop, the shortcut and a test recording.

<img src="images/features/dictation-settings.png" alt="The Dictation sheet: OpenHub Voice installed, On this computer chosen, Nemotron English ready, two more models to download">

</td>
</tr>
</table>

<a name="workflow"></a>

## 💰 Spend, debugger, tests and goals

<table>
<tr>
<td width="50%" valign="top">

#### This month's spend
<sub>Since v0.28 · <a href="GUIDE.md#monthly-spend-and-a-budget">In the guide</a></sub>

`/usage` opens on **Month**: what is billed to your API keys against a budget, by provider, what your subscriptions covered, and where the month is heading. **Export CSV** too.

<img src="images/features/month-spend.png" alt="Usage, Month tab: $34.10 of a $50 budget, warnings at 70% and 85%, at this pace about $62 by 31 Dec, API keys billed by provider and subscriptions not billed per use">

</td>
<td width="50%" valign="top">

#### A budget that warns
<sub>Since v0.28 · <a href="GUIDE.md#monthly-spend-and-a-budget">In the guide</a></sub>

Set an amount and warning levels; a card warns once per level a month, and past 100% the chat asks before each send. An estimate, kept on this computer.

<img src="images/features/budget-warning.png" alt="86% of this month&#x27;s $50 budget used, with Open usage, Change budget and Dismiss, and the Monthly budget popup: budget, warn at 70 and 85, count subscription value, ask at 100%">

</td>
</tr>
<tr>
<td width="50%" valign="top">

#### The debugger as context
<sub>Since v0.28 · <a href="GUIDE.md#the-debugger-as-context">In the guide</a></sub>

While the debugger is paused, `+` adds one chip with where and why it stopped, the call stack, the local variables and the exception.

<img src="images/features/debug-chip.png" alt="A chip over the message box: Paused · refund.ts:42 · TypeError · 6 variables">

</td>
<td width="50%" valign="top">

#### Failing tests
<sub>Since v0.28 · <a href="GUIDE.md#failing-tests">In the guide</a></sub>

After a test command fails in the terminal, a card offers **Fix with OpenHub**; the Testing view has it on each test too. The message waits for you to press Enter.

<img src="images/features/tests-card.png" alt="2 tests failed in the terminal run, with Fix with OpenHub and Dismiss">

</td>
</tr>
<tr>
<td width="50%" valign="top">

#### Goal mode
<sub>Since v0.28 · <a href="GUIDE.md#goal-mode">In the guide</a></sub>

`/goal Make the refund tests pass` works in rounds: after each reply OpenHub runs the check and sends the failure back, until it passes or a limit is reached. Not on Copilot or Direct BYOK, which can't edit files.

<img src="images/features/goal-running.png" alt="Goal round 3 of 5 until npm test passes, 4m 13s and $0.38: round 1 7 failing, round 2 2 failing, round 3 fixing, with Stop goal and Steer">

<img src="images/features/goal-copilot.png" alt="/goal greyed out with Copilot / VS Code models: they can&#x27;t edit files or run commands">

</td>
<td></td>
</tr>
</table>

<p align="right"><sub><a href="#contents">Back to the contents</a></sub></p>

<a name="usage"></a>

## 📊 Usage, MCP, skills and help

<table>
<tr>
<td width="50%" valign="top">

#### Tokens and cost, without the noise
<sub>Since v0.1 · <a href="GUIDE.md#token-usage">In the guide</a></sub>

**Usage and cost** shows this session, every session, each provider and model, and tokens per day. Per reply on request.

<img src="images/features/usage.png" alt="The usage panel: this session, all sessions, by provider and model, and tokens per day">

<img src="images/features/usage-reply.png" alt="This session's usage with the per-reply table open">

</td>
<td width="50%" valign="top">

#### The context ring and Retry
<sub>Since v0.2 · <a href="GUIDE.md#token-usage">In the guide</a></sub>

A ring in the message box fills as the context window does. A failed or stopped reply gets **Retry** and **Report a problem**.

<img src="images/features/context-ring.png" alt="The context ring next to the model button">

<img src="images/features/retry.png" alt="Retry and Report a problem under a failed reply">

</td>
</tr>
<tr>
<td width="50%" valign="top">

#### MCP servers
<sub>Since v0.1 · <a href="GUIDE.md#mcp-servers">In the guide</a></sub>

Every MCP server with its status, its tool count and a toggle each. A server that failed says why.

<img src="images/features/mcp.png" alt="MCP servers: github connected with 26 tools, postgres off, sentry failed with ENOENT, linear needs sign-in">

</td>
<td width="50%" valign="top">

#### Feedback and help
<sub>Since v0.5 · <a href="GUIDE.md#feedback">In the guide</a></sub>

`/feedback` opens a pre-filled GitHub issue in your browser; nothing is sent until you submit it. `/help` and `/doctor` show a card that is never sent to the model.

<img src="images/features/feedback.png" alt="The Send feedback form: Bug, Idea or Other, a title, details and the diagnostics to include">

<img src="images/features/help.png" alt="The /help card with a close button">

</td>
</tr>
<tr>
<td width="50%" valign="top">

#### Skills and MCP servers, set up once
<sub>Since v0.34 · <a href="GUIDE.md#skills-and-mcp-servers-agent-setup">In the guide</a></sub>

An optional sheet installs skills and MCP servers for every engine at once, from a short catalog the maintainers read and pinned to a commit. Token savers are ticked for everyone, a role pre-ticks a small bundle, and each item shows its publisher, licence and token cost. Missing something? Request it as a GitHub issue.

<img src="images/features/agent-setup.png" alt="Set up your agents: role chips, All my projects or This project, the Safety in OpenHub card, and the Token saving group with token-efficiency, caveman and ponytail ticked">

</td>
<td width="50%" valign="top">

#### What each engine sees, and what OpenHub installed
<sub>Since v0.34 · <a href="GUIDE.md#skills-and-mcp-servers-agent-setup">In the guide</a></sub>

Each skill is checked against its pinned checksum, scanned, and installed once in `~/.agents/skills` (linked for Claude Code). The result says what each engine now sees and what still needs you. **Manage** lists what OpenHub installed, reviewed updates, and the skills it found but never touches.

<img src="images/features/agent-setup-result.png" alt="Your agents are set up: 6 skills and 1 MCP server installed, a line per engine, and Serena under Needs you with Run in terminal">

<img src="images/features/agent-setup-manage.png" alt="Skills and MCP servers: caveman with Update · reviewed, ponytail and Context7 with the engines that see them, and two skills found on this computer, one with Link to Claude Code">

</td>
</tr>
</table>

<p align="right"><sub><a href="#contents">Back to the contents</a></sub></p>

<a name="look"></a>

## 🎨 Look and feel

<table>
<tr>
<td width="50%" valign="top">

#### The provider's colour
<sub>Since v0.10 · <a href="GUIDE.md#steps-of-a-reply">In the guide</a></sub>

The accent follows the model's maker: orange for Claude, green for OpenAI, yellow for opencode, pink for Grok. Nothing is left colourless; toolbar icons stay neutral.

<img src="images/features/accent-claude.png" alt="The chat in Claude's orange accent">

<img src="images/features/accent-openai.png" alt="The chat in OpenAI's green accent">

</td>
<td width="50%" valign="top">

#### Agent Smith
<sub>Since v0.19 · <a href="GUIDE.md#agent-smith-the-companion">In the guide</a></sub>

The companion thinks while the model thinks, puts on his shades and types at a laptop while tools run, and celebrates when things work. Pick him up and he floats back down. Prefer quiet? `/avatar dots` or `/avatar off`.

<img src="images/features/moods.png" alt="Agent Smith's moods: idle, listening, thinking, speaking, waiting, working, happy, excited, sad and sleepy">

<img src="images/features/carried.png" alt="Agent Smith being carried over a reply">

</td>
</tr>
<tr>
<td width="50%" valign="top">

#### Agent Smith's moves
<sub>Since v0.33 · <a href="GUIDE.md#his-moves">In the guide</a></sub>

Short moves for the moments worth noticing: a power-up when a big job starts, a see-through copy of him for each running sub-agent and an aura on the floor when many run, a victory shuffle when tests pass and a pratfall when they fail, a commit graph, a packet thrown for a push or a pull request, a shield when the command guard stops something, a key pocketed when a secret is saved, a deep breath when the conversation is compacted, a colour sweep when you switch models, a rewind spin, a sweat drop at a budget warning, and a dance when you double-click him. While you dictate he sings into a mic that glows with your voice. **Agent Smith moves** in the `/` menu cycles **All**, **Subtle** (no dances, aura or copies) and **Off**.

<img src="images/features/avatar-moves.png" alt="Agent Smith's sixteen moves, each caught at its key moment">

<img src="images/features/avatar-moves-menu.png" alt="The Agent Smith moves row in the / menu, with a NEW tag and the value All">

</td>
<td width="50%" valign="top">

#### Or just dots
<sub>Since v0.2 · <a href="GUIDE.md#agent-smith-the-companion">In the guide</a></sub>

The same moods as a row of dots, for a quieter chat.

<img src="images/features/moods-dots.png" alt="The dots companion in each mood">

</td>
</tr>
<tr>
<td width="50%" valign="top">

#### Light themes and narrow side bars
<sub>Since v0.1 · <a href="GUIDE.md#where-the-chat-lives">In the guide</a></sub>

The chat follows your VS Code theme and reflows down to a narrow side bar.

<img src="images/features/light-theme.png" alt="The chat in a light theme in a narrow side bar">

</td>
<td width="50%" valign="top">

#### Left, right or an editor tab
<sub>Since v0.2 · <a href="GUIDE.md#where-the-chat-lives">In the guide</a></sub>

Put the chat in the side bar on either side, or open it as a full editor tab you can split or move to its own window. `/move` and `/zoom` do it from the keyboard.

<img src="images/features/editor-tab.png" alt="The chat as a wide editor tab">

</td>
</tr>
</table>

<p align="right"><sub><a href="#contents">Back to the contents</a></sub></p>

---

Something missing or out of date? `/feedback` in the chat, or [open an issue](https://github.com/rohit-chandra/openhub/issues).
