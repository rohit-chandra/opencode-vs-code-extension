<p align="center">
  <a href="https://github.com/rohit-chandra/openhub/releases/latest">
    <img src="docs/images/readme/hero.png" alt="OpenHub: one chat for every coding agent. opencode, Claude Code, Codex, Copilot or any model with your own key, inside VS Code" width="100%">
  </a>
</p>

<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=rohit-chandra.openhub"><img src="https://img.shields.io/badge/VS%20Code-Marketplace-007acc?style=for-the-badge&logo=visualstudiocode&logoColor=white" alt="On the Visual Studio Marketplace"></a>
  <a href="https://github.com/rohit-chandra/openhub/releases/latest"><img src="https://img.shields.io/github/v/release/rohit-chandra/openhub?style=for-the-badge&label=latest&color=d97757" alt="Latest release"></a>
  <a href="https://github.com/rohit-chandra/openhub/releases"><img src="https://img.shields.io/github/downloads/rohit-chandra/openhub/total?style=for-the-badge&color=e8c547&label=downloads" alt="Downloads"></a>
  <a href="https://github.com/rohit-chandra/openhub/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/rohit-chandra/openhub/ci.yml?branch=main&style=for-the-badge&label=CI" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/licence-MIT-10a37f?style=for-the-badge" alt="MIT licence"></a>
  <img src="https://img.shields.io/badge/telemetry-none-22d3ee?style=for-the-badge" alt="No telemetry">
</p>

<br>

<p align="center">
  <a href="https://github.com/rohit-chandra/openhub/releases/latest/download/openhub.vsix">
    <img src="docs/images/readme/install.png" alt="Download OpenHub: the latest .vsix for Windows, macOS, Linux and WSL" width="520">
  </a>
  <br>
  <sub><b><a href="https://marketplace.visualstudio.com/items?itemName=rohit-chandra.openhub">Install from the VS Code Marketplace</a></b> &nbsp;·&nbsp; <a href="https://github.com/rohit-chandra/openhub/releases/latest/download/openhub.vsix">⬇ or download the .vsix</a> &nbsp;·&nbsp; <a href="https://github.com/rohit-chandra/openhub/releases/latest">release notes</a> &nbsp;·&nbsp; free and open source &nbsp;·&nbsp; VS Code 1.98+, Cursor, VSCodium, Devin Desktop, Antigravity IDE</sub>
</p>

<br>

## 👋 What is OpenHub?

**OpenHub is a free, open-source chat panel for VS Code that puts every AI coding agent you use in one place.** Instead of one extension per vendor, each with its own window, history and habits, you get a single chat that talks to opencode, Claude Code, Codex, GitHub Copilot, or any model you bring a key for.

- **One chat, any model.** Pick an engine and a model, ask for a change, and watch it read, edit and run commands in your workspace. Switch to another engine at any time; the chat, the commands and the shortcuts stay the same.
- **Use what you already pay for.** Sign in with your Claude, ChatGPT, Copilot or OpenCode subscription. An API key is only needed if you want one, and local models (Ollama, LM Studio) need neither.
- **Nothing in between.** OpenHub has no server and no account of its own. Your prompts go straight from your editor to the engine you chose, and your sessions and keys stay on your machine.

It is for developers who use more than one AI tool, or who want to try a new one without learning a new interface.

<br>

## ⚡ Install in under a minute

> [!TIP]
> **1.** In VS Code open the Extensions view (`Ctrl+Shift+X`, `Cmd+Shift+X` on macOS), search for **OpenHub** and click **Install**. Or open its **[Marketplace page](https://marketplace.visualstudio.com/items?itemName=rohit-chandra.openhub)** and click *Install* there.
>
> **2.** Press **`Ctrl+Alt+O`** (`Cmd+Alt+O` on macOS) and say hello. 👋

Prefer a terminal? `code --install-extension rohit-chandra.openhub`. VS Code then keeps it up to date by itself. It works on **Windows, macOS, Linux**, and in **WSL, SSH and dev-container** windows.

**Cursor, VSCodium, Devin Desktop (formerly Windsurf) or Antigravity IDE?** These editors search Open VSX, where OpenHub is not listed yet. Download **[openhub.vsix](https://github.com/rohit-chandra/openhub/releases/latest/download/openhub.vsix)** (the link always fetches the newest version), then in the Extensions view click **⋯** → **Install from VSIX…**, or run `cursor --install-extension openhub.vsix` (`codium` or `antigravity` for those editors). The **Copilot / VS Code models** engine shows only models that another installed extension provides, so outside VS Code it may have none; the other four engines work the same everywhere. Antigravity 2.0, the agent app, is not a VS Code editor and can't run extensions: use Antigravity IDE.

Then connect the engine you already use, with the subscription you already pay for: see [Connect an engine](#-connect-an-engine) below.

<br>

> **Coming from an older `.vsix`?** OpenHub was called *OpenCode Hub* until v0.19.0, and its extension ID changed to `rohit-chandra.openhub` in v0.20.0. Install OpenHub from the Marketplace, then uninstall the old one (OpenHub offers **Uninstall old version**). Sessions, sign-ins and settings carry over; API keys have to be entered once more. Details in the [v0.20.0 notes](CHANGELOG.md#v0200).

<br>

## ✨ Why OpenHub

<table>
<tr>
<td width="33%" valign="top">

### 🔀 Five engines, one chat
**opencode** first, plus **Claude Code**, **Codex**, **GitHub Copilot** and **Direct BYOK** (OpenAI, Anthropic, OpenRouter, Gemini, Hugging Face, Ollama, LM Studio…). Switch with `/engine`; every feature works on all of them.

</td>
<td width="33%" valign="top">

### 💳 Your subscription first
Sign in with Claude Pro/Max, ChatGPT Plus/Pro, Copilot or your OpenCode account **from the chat**. API keys are always the last option, and they live in VS Code Secret Storage.

</td>
<td width="33%" valign="top">

### 🔒 Private by design
**No telemetry.** Sessions stay on your machine, in your CLI's own store. Your prompts go only to the model you picked, after a check for tokens and passwords. Nothing else leaves your computer unless you ask for it.

</td>
</tr>
<tr>
<td valign="top">

### 🧭 See what the agent does
Every thought, read, edit and command is one quiet line you can open for its **complete output**. Sub-agents get a live **agent map**, and each one has a full **transcript**.

</td>
<td valign="top">

### ⏪ Undo with confidence
**Fork** or **rewind** from any message you sent: the session, the code, or both. Try another path without losing the first.

</td>
<td valign="top">

### 🎨 Always know who's talking
The chat takes the colour of the model's maker: <b>Claude orange</b>, OpenAI green, opencode yellow, Gemini blue, Grok pink, Copilot purple, local cyan. The message box names the model and who serves it ("Sonnet 5.5 · OpenRouter"), and pointing at it shows the engine, the full model name and how you are signed in. And **Agent Smith**, a small 3D companion on the message box, acts out how the work is going.

</td>
</tr>
</table>

<br>

## 🆕 New lately

| Version | What you get |
|---|---|
| **v0.34** | 🧰 **Set up your agents**: optional skills and MCP servers from a catalog OpenHub checks and pins (security reviews, PR and code review, diagrams, token savers, Databricks, official Anthropic, OpenAI, Google and Cloudflare skills; Context7, GitHub, Playwright and more), installed once for opencode, Claude Code, Codex, Copilot and your own endpoint. Each shows its token cost; checksum and secret checks before anything is written. Missing something? Request it from the sheet |
| **v0.33** | 🕺 **Agent Smith has moves**: a power-up when a big job starts, a see-through copy of him for each sub-agent (and a glowing floor at 3+ and 6+ agents), a shuffle when tests pass and a pratfall when they fail, a new dot on a branch for a commit, a packet thrown for a push, a shield when the guard steps in, and he sings into a mic while you speak during dictation. Double-click him to dance. `/` › Agent Smith moves: All, Subtle or Off |
| **v0.32** | ✍️ **Commits and pull requests carry only your name**: no `Co-Authored-By: Claude …` and no "Generated with …" line, whichever engine did the work. Each engine's own switch, one instruction and a git hook for the agent's own git commands keep it off; your repo's hooks still run, and a card offers to remove an AI line from a pull request. Turn it back on in `/` › Options › AI co-author |
| **v0.31** | 🎙️ **Dictation**: talk instead of typing. A mic next to Send (or `Ctrl+Shift+Space`, hold to talk) puts your words in the message box as you speak, with an aurora ribbon while it listens. Speech becomes text on your computer with a free model (464 MB, nothing sent anywhere) or with your own OpenAI or Groq key, through the optional **OpenHub Voice** add-on that OpenHub offers and never installs by itself |
| **v0.30** | 🗂️ **The changed-files card folds to one line**: "Changed 16 files +415 −15" with **Keep all** and **Review**; click it for the files, each with **Keep** and **Undo** always in view, and **Undo all…** asking in the card's last row. A turn you have decided on becomes a quiet "✓ Kept 16 files" line. `opencodeHub.changes.cardStartsOpen` keeps the old open card |

Full history in the [changelog](CHANGELOG.md).

<br>

## 🖼️ A quick tour

<table>
<tr>
<td width="50%" valign="top">

#### Talk instead of typing
Click the mic next to Send (or hold `Ctrl+Shift+Space`) and your words appear in the message box as you speak, with an aurora ribbon while it listens. Speech becomes text on your computer with a free model, or with your own OpenAI or Groq key. It needs the small **OpenHub Voice** add-on, which OpenHub offers the first time and never installs by itself.

<img src="docs/images/readme/dictation.png" alt="The message box while dictating: the words so far in the box, and an orange-to-violet aurora ribbon with a 0:06 timer and a stop button in the bottom row">

</td>
<td width="50%" valign="top">

#### Waiting, not thinking
The status line says what a turn is doing: *Thinking*, *Running* with the command, *Writing*. When the reply has ended but a background command or agents still run, a strip says what it is waiting for, with the command, its last output and **Details**.

<img src="docs/images/readme/waiting.png" alt="A turn waiting on CI: the reply says it is watching the run, and a strip above the message box reads Waiting for 1 background task, 4m 18s, with gh run watch, its last output and Details">

</td>
</tr>
<tr>
<td width="50%" valign="top">

#### Every step, one quiet line
Thinking, reads, searches, edits and commands are one small line each. Finished steps of the same kind fold into one ("Wrote 3 files"). Click a line for its input and output; a long output shows 10 lines, the rest on request or in an editor tab. A failed step is always red and on its own line.

<img src="docs/images/readme/steps.png" alt="A reply's steps: folded lines such as Wrote 3 files and Ran 2 commands, a failed command in red, a read that is still running, and Agent Smith at his laptop on the message box">

</td>
<td width="50%" valign="top">

#### A live map of sub-agents
When the model hands work to sub-agents, a pill says how many are running. The **agent map** shows who started whom (Claude Code nests agents started by agents), how long each has run and how big its context is.

<img src="docs/images/readme/agent-map.png" alt="The agent map with nested sub-agents, opened from the agents pill in the message box">

</td>
</tr>
<tr>
<td valign="top">

#### Open any agent's transcript
The prompt it was given, then every step it took with its output, exactly like a reply in the chat.

<img src="docs/images/readme/transcript.png" alt="The transcript of one sub-agent">

</td>
<td valign="top">

#### Fork and rewind from any message
**Fork session**, **Rewind code**, **both**, or **Rewind session**: four actions on every message you sent. Full support on opencode and Claude Code.

<img src="docs/images/readme/rewind.png" alt="The message actions menu with fork and rewind">

</td>
</tr>
<tr>
<td valign="top">

#### Search everything, even inside steps
`Ctrl+F` marks every match and steps through them, including matches hidden in a closed step's output.

<img src="docs/images/readme/search.png" alt="Searching the conversation">

</td>
<td valign="top">

#### Diagrams, drawn right in the reply
A `mermaid` block becomes a diagram in your theme's colours, with **Code**, **Expand** and **Copy**. Nothing is fetched from the network.

<img src="docs/images/readme/diagram.png" alt="A mermaid flowchart in a reply">

</td>
</tr>
<tr>
<td valign="top">

#### One history: every engine, every project, your terminal
Sessions come from each CLI's own store, so a chat started in the terminal is here too. Switch to **All projects** to find anything. A new session **names itself** after what the chat is about, once; a name you give it is never replaced.

<img src="docs/images/readme/history.png" alt="Session history across all projects">

</td>
<td valign="top">

#### Every model, newest first
The model's name says where it runs ("Claude Code / Opus 5.5"); point at it to see the provider and how you are signed in. Click it: a small popup lists the five newest models, **More models** has the rest with search, and the engine switch is in its header. Effort is a slider where the model has levels. Models come live from the engine and your account, so a model released today shows up today.

<img src="docs/images/readme/models.png" alt="The model popup over the message box: five models, More models, the engine switch, an effort slider from Default to Max, and the agent">

</td>
</tr>
<tr>
<td valign="top">

#### Know what a model costs before you pick it
Context size, effort levels and prices per million tokens, with where each figure comes from. Copilot's in AI credits. The price table is refreshed every week from [models.dev](https://github.com/anomalyco/models.dev) and ships as an update.

<img src="docs/images/readme/model-details.png" alt="Model details with context size and prices">

</td>
<td valign="top">

#### Send later
Schedule a message for in 30 minutes, tomorrow at 9, or **when this reply is done**. It is kept on your machine and sent exactly as if you pressed Send. Messages sent during a reply wait under **Queued**, where you can edit, reorder or remove them, or **Steer now** to hand one to the agent mid-reply.

<img src="docs/images/readme/send-later.png" alt="The send later menu">

</td>
</tr>
<tr>
<td valign="top">

#### One turn, one answer, one footer
When a turn has finished, its steps fold into one line ("Worked for 3m 41s · 4 agents, 2 commands…") and the answer stands under it; click the line to see the steps again. Copy, Bookmark, Quote, Side question and **ⓘ** stand once, under the answer. **ⓘ** holds the model that answered and the turn's tokens in / cached / out, calls and cost.

<img src="docs/images/readme/turn.png" alt="A finished turn: its work folded into the line Worked for 3m 41s, the answer under it, and one row of icons: copy, bookmark and details">

</td>
<td valign="top">

#### Every changed file, on one line
A turn that edited files ends with one line: "Changed 16 files +415 −15" with **Keep all** and **Review**. Click it for the files, each with **Keep** and **Undo**. Once you have decided, it becomes a quiet "✓ Kept 16 files".

<img src="docs/images/readme/changes.png" alt="A finished turn with one folded line under the answer: Changed 16 files +415 −15, Keep all and Review">

</td>
</tr>
<tr>
<td valign="top">

#### `!` runs a command
Type `!npm test` and it runs in your project, not through the model. The card folds repeats and shows the errors; **Send to agent** hands over the output with your next message, shortened to the first lines, every error and the last lines when it is long, with the full log saved for the agent to read.

<img src="docs/images/readme/shell.png" alt="Two command cards: git status, and npm test failing with one test, the error lines in red and a Send to agent button with about 912 tokens">

</td>
<td valign="top">

#### Side questions
Select text in a reply, or use the row under it, to ask a **side question**: it is answered from the conversation but not added to it. **Quote** puts the text in your next message instead.

<img src="docs/images/readme/side-question.png" alt="A side question sheet over the chat, marked Not added to this session, with the quoted text, the question and the answer">

</td>
</tr>
<tr>
<td valign="top">

#### Your computer stays awake while agents work
A long run no longer stops because the laptop went to sleep. Choose **While agents run** or **While any reply runs**, give up after a few hours, and keep the screen on if you like; an **Awake** chip in the header shows when it is on. Only on mains power.

<img src="docs/images/readme/keep-awake.png" alt="The Keep computer awake menu over the message box: Never, While agents run (chosen), While any reply runs, Give up after 3 hours, and Also keep the screen on">

</td>
<td valign="top">

#### Ask two models, keep the better answer
Send the next message to two models, from any engines, and see both answers with their time and cost, then **Keep** the one you prefer or open them **Side by side**. Two agents can also each work in a worktree of their own, and you keep the better change.

<img src="docs/images/readme/compare.png" alt="A Compared 2 models card: Sonnet 5.5 on Claude Code and GPT-5.6 Terra on Codex, each answer with its time and cost, a line saying where they agree and differ, and Keep Sonnet's and Keep GPT-5.6's buttons">

</td>
</tr>
<tr>
<td valign="top">

#### Tokens and cost, without the noise
**Usage and cost** in the `/` menu (or `/usage`) shows this month's spend against an optional budget, this session, every session, each provider and model, and tokens per day. A ring in the message box fills as the context window does.

<img src="docs/images/readme/usage.png" alt="The Usage panel: this month's spend of $34.10 against a $50 budget, spend per API key, and the subscriptions that are not billed per use">

</td>
<td valign="top">

#### Secrets stay out of the model
Paste a token by mistake and a card stops it before anything is sent: **save it for the agent to use** (it calls the site through `openhub_request` and never sees the token), mask it, or send anyway. Engines also start without your secret environment variables, and `.env` files and keys are protected.

<img src="docs/images/readme/secrets.png" alt="A card over the message box: Your message has a personal access token, with Save for the agent to use (recommended), Mask it and Send anyway">

</td>
</tr>
<tr>
<td valign="top">

#### Everything else is one `/` away
The header has the session title, History and New session. The rest is in the message box: `+` adds context, and `/` opens one menu for the session, model, MCP servers, usage, bookmarks, providers, Doctor and Feedback. Type to filter; it finds slash commands too.

<img src="docs/images/readme/slash-menu.png" alt="The / menu over the message box: the Agent Smith switch first, then the sections Context and Session">

</td>
<td valign="top">

#### Back to where you were
A new chat shows your recent sessions of this project, from every engine. One click opens one.

<img src="docs/images/readme/welcome.png" alt="The welcome screen: the OpenHub name, three recent sessions, and Agent Smith standing on the message box">

</td>
</tr>
<tr>
<td valign="top">

#### Skills and MCP servers for every engine, if you want them
Optional: pick skills and MCP servers from a short catalog the maintainers read and pinned, and one install works in opencode, Claude Code, Codex, Copilot and your own endpoint. Token savers come ticked, a role pre-ticks a small bundle, and every item shows its licence and token cost. Each skill is checked against its pin before anything is written; MCP servers start read-only where they can. Missing something? Request it in one click.

</td>
<td valign="top">

<img src="docs/images/features/agent-setup.png" alt="Set up your agents: role chips, All my projects or This project, the Safety in OpenHub card, and the Token saving group with three skills ticked">

</td>
</tr>
</table>

<p align="center">
  <img src="docs/images/moods.png" alt="Agent Smith's moods: idle, listening, thinking, speaking, waiting, three kinds of working, happy, excited, sad and sleepy" width="88%">
  <br>
  <sub><b>Meet Agent Smith.</b> He thinks while the model thinks, puts on his shades and types at a laptop while tools run, and celebrates when things work.</sub>
</p>

<p align="center">
  <img src="docs/images/readme/agent-smith.png" alt="Agent Smith standing on the top edge of the message box, strolling along it, being carried over a reply, and floating back down with his antenna spinning" width="88%">
  <br>
  <sub>He stands on the message box, strolls along it when nothing happens, and falls asleep after two minutes (then he stops drawing and uses no CPU). Pick him up with the mouse and he floats back down under his antenna. Prefer quiet? The Agent Smith switch in the <code>/</code> menu, <code>/avatar dots</code> or <code>/avatar off</code>.</sub>
</p>

<p align="center">
  <img src="docs/images/features/avatar-moves.png" alt="Agent Smith's sixteen moves: power-up, afterimages, aura levels, victory shuffle, big dance, commit, launch, pratfall, halt, pocket the key, deep breath, colour sweep, rewind, sweat, random dance and singing" width="88%">
  <br>
  <sub><b>His moves.</b> A power-up when a big job starts, a copy of himself for each running sub-agent, a shuffle when tests pass and a pratfall when they fail, a packet thrown for a push, a shield when the command guard steps in, a mic while you dictate, and a dance when you double-click him. One at a time and never while you type; <b>Agent Smith moves</b> in the <code>/</code> menu makes them subtle or turns them off.</sub>
</p>

And there is more: **no AI co-author** on the commits and pull requests agents make, a **secret check** before every send and **saved secrets** an agent uses without seeing them, **protected files** and a **command guard**, a **status line that tells thinking from waiting** for a background command, a **monthly budget**, the **debugger** and **failing tests** as context, **`/goal`**, **Compare with…** (your next message to two models, or two agents in worktrees of their own), **worktree sessions**, **plans as documents** you comment on, forms for MCP servers that need details, optional **skills and MCP servers** for every engine from a pinned catalog, terminal output, GitHub issues and PDFs as context, `/` commands (engine commands and skills included), `@` file mentions and image paste, **Ask / Auto** approvals, questions from the agent, MCP servers with a toggle each, HTML previews, LaTeX math, a line in the log that says how soon each reply started, **Explain / Fix Selection** and a lightbulb fix, the chat on the left, the right or in an editor tab, and `/doctor` when something is off. All of it is in the **[full guide](docs/GUIDE.md)**, and every feature has a picture in the **[feature gallery](docs/FEATURES.md)**.

<br>

## 🔌 Connect an engine

You need just one. `/doctor` in the chat shows which are installed and ready.

| | Engine | Install | Sign in |
|:-:|---|---|---|
| 🟡 | **opencode** (default) | `npm i -g @opencode/cli` (OpenCode 2) or `npm i -g opencode-ai` (OpenCode 1) | Already signed in with `opencode auth login`? Nothing to do. Otherwise `/providers` → **Sign in with a subscription** |
| 🟠 | **Claude Code** | `npm i -g @anthropic-ai/claude-code` | `/engine` → Claude Code → **Sign in with Claude** (Pro / Max) |
| 🟢 | **Codex** | `npm i -g @openai/codex` | `/engine` → Codex → **Sign in with ChatGPT** (Plus / Pro / Team) |
| 🟣 | **GitHub Copilot** | The Copilot Chat extension | `/engine` → Copilot, then **Allow** on the first message |
| 🔵 | **Direct BYOK** | Nothing | `/engine` → Direct BYOK → `/providers`, paste a key. Ollama and LM Studio need none |

Step-by-step instructions for each engine are in the guide: **[Connect an engine](docs/GUIDE.md#step-4-connect-an-engine)**.

<br>

## 🛡️ The privacy promise

- **No telemetry**, and no network request other than to the engine and model you chose (and to GitHub, only when you add an issue or pull request as context or click **Install** in agent setup, which downloads the pinned skill, and to a site you saved a secret for, only when an agent asks and your approval rules allow it).
- **Tokens in your messages are caught before they are sent**, engines start without your secret variables, and agents' file tools are kept from `.env` and keys. These help a lot but are not a wall: read [what OpenHub protects, and what it doesn't](SECURITY.md#what-openhub-protects-and-what-it-doesnt).
- **Sessions stay on your computer**, in each CLI's own store or your VS Code profile.
- **Keys go to VS Code Secret Storage** (your OS keychain), never to settings files.
- **Dictation sends no audio from OpenHub.** The optional OpenHub Voice add-on (installed only when you click Install) records on your computer while you dictate; speech becomes text there, or with the service of your own key if you choose that.
- **Model output is sanitized** before it is shown; previews cannot run scripts or load anything remote.
- **Untrusted folders start no engine.**
- **Only your name on an agent's commits.** No `Co-Authored-By` or "Generated with" line goes on a commit or pull request an agent makes from OpenHub, whichever engine it is (`opencodeHub.git.aiAttribution`, off by default; switch it on per workspace from **/ → AI co-author**). Commits you make yourself are never touched.

Details: [Security and privacy](docs/GUIDE.md#security-and-privacy).

<br>

## 📚 Learn more

<p align="center">
  <a href="docs/GUIDE.md"><img src="docs/images/readme/guide.png" alt="Read the full guide: every engine, command and setting" width="420"></a>
</p>

| Where | What's there |
|---|---|
| 📖 [**The full guide**](docs/GUIDE.md) | Install, every engine, every feature, settings, troubleshooting |
| 🖼️ [**Feature gallery**](docs/FEATURES.md) | Every feature shipped so far, each with a screenshot |
| 🏗️ [**Architecture**](docs/ARCHITECTURE.md) | How the webview, the controller and the five engines fit together |
| 📝 [**Changelog**](CHANGELOG.md) | What changed in each release |
| 🤝 [**Contributing**](CONTRIBUTING.md) | Build, test, and add an engine of your own |
| 🐞 [**Feedback**](https://github.com/rohit-chandra/openhub/issues) | `/feedback` in the chat opens a pre-filled GitHub issue; nothing is sent until you submit it |

<br>

<p align="center">
  <a href="https://github.com/rohit-chandra/openhub/releases/latest/download/openhub.vsix"><img src="docs/images/readme/install.png" alt="Download OpenHub" width="420"></a>
  <br>
  <sub><b><a href="https://marketplace.visualstudio.com/items?itemName=rohit-chandra.openhub">Get it on the VS Code Marketplace</a></b></sub>
  <br><br>
  <sub>If OpenHub saves you time, a ⭐ on GitHub helps others find it.</sub>
  <br>
  <sub>MIT licence. An independent community project, not built by or affiliated with the opencode team, Anthropic, OpenAI, GitHub or Microsoft.</sub>
</p>
