# Contributing

Thanks for helping. A few things make changes easy to review.

## Setup

```bash
npm ci
npm run watch      # then press F5 in VS Code to launch an Extension Development Host
```

### Secret scan before each commit

`.pre-commit-config.yaml` runs [ggshield](https://github.com/GitGuardian/ggshield) on every commit and stops it if the staged changes hold a real-looking API key, token or private key. Set it up once per clone:

```bash
pip install pre-commit ggshield
ggshield auth login   # free GitGuardian account
pre-commit install
```

On Windows, if PowerShell says `ggshield` or `pre-commit` is not recognized, Python's Scripts folder is not on your PATH: run `py -m ggshield auth login` and `py -m pre_commit install` instead. The installed hook remembers where Python is, so commits are checked either way. The hook scans only staged changes, so `pre-commit run --all-files` does not check the whole repository. To scan every file once, run `ggshield secret scan path -r -y .` (or `py -m ggshield secret scan path -r -y .`); `ggshield secret scan repo .` scans the whole git history.

A blocked commit names the file and line. Move the value out (an environment variable, or VS Code Secret Storage) and commit again. Tests that need a fake key build it at run time, for example `'gh' + 'p_' + r(36)` or `'wkp' + '_8fK2…'`, so no scanner sees a whole token in the file; don't add folder-wide ignores. If ggshield flags a value you are sure is fake, `ggshield secret ignore --last-found` ignores that one value only. GitGuardian also scans what reaches GitHub, so a commit made without the hook is still caught there.

Before opening a pull request, run `npm run lint`, `npm run typecheck` and `npm test`. If you touched an engine, also run `npm run test:e2e`; if you touched the chat view, `npm run test:ui` and look at the screenshots in `test-results/ui/`. A failing UI test also leaves `FAILED-<test>.png` there and prints the page's console errors and the start of its DOM; on CI they are in the `ui-screenshots` artifact.

### OpenHub Voice (`voice/`)

The dictation add-on is its own extension in `voice/`, built and tested from the repository root: `npm ci --prefix voice` once for its native modules, then `npm run build:voice`, and `npm run test:voice:e2e` with `VOICE_MODELS` pointing at unpacked models (see `voice/README.md`, *Development*). Its unit tests run in `npm test`. Only `voice/src/extension.ts` may import `vscode`, and only `voice/src/download.ts` and `voice/src/byok.ts` may make network requests (a test checks both).

### The skills catalog

`src/core/harnessCatalog.json` is curated: a new skill or MCP server is reviewed and pinned as *Skills catalog* in `docs/MAINTAINING.md` describes (`npm run catalog:pin -- --only <id>`). Don't edit a pin by hand. A change users of the add-on see raises `voice/package.json`'s version and adds a dated heading to `voice/CHANGELOG.md`, not OpenHub's.

## Ground rules

- `src/core`, `src/engines/{opencode,direct,cli}`, `src/mcp`, `src/shared` and `src/ui/controller.ts` must not import `vscode`. They get what they need through `EngineContext` and `ControllerHost`, which is what lets the end-to-end tests run without an editor. ESLint enforces this.
- The webview and the extension host share only `src/shared`.
- Every engine maps its backend onto the types in `src/shared/types.ts`. The UI and the usage ledger never look at engine-specific data.
- Secrets go through `SecretStore`. Nothing sensitive is written to settings or logs.
- Dictation talks to the separate OpenHub Voice add-on only through VS Code commands. The contract (commands, arguments, events) is `src/shared/voice.ts`; a change there needs the same change in the add-on. OpenHub never lists the add-on as a dependency or installs it unasked (see *Dictation and the OpenHub Voice add-on* in `docs/ARCHITECTURE.md`).
- A change users will notice carries its own version: run `npm version patch --no-git-tag-version` (or `minor` for a feature) and put the notes under a `## vX.Y.Z - YYYY-MM-DD` heading (the date it ships) at the top of `CHANGELOG.md`. Once it is merged and CI is green, the release happens by itself. Changes users do not see need neither.
- Tests for an engine should talk to the real CLI or API shape. `test/fixtures/mock-llm.mjs` speaks OpenAI chat completions, Anthropic messages and OpenAI responses, so the real `opencode`, `claude` and `codex` binaries can run against it without an account.

## Adding an engine

1. Implement `Engine` from `src/core/engine.ts`. If your backend has no session storage, extend `LocalEngine` and implement `runTurn`; you get sessions, persistence, aborts, permissions, questions (`askQuestions`) and usage events for free. Optional parts of the interface: `efforts` on each `ModelInfo` when the backend has thinking levels (the chosen one arrives as `PromptInput.effort`), and `refreshModels()` when you keep a copy of the model list, so new models show up while VS Code stays open.
2. Add its id to `EngineId` and `ENGINE_LABELS` in `src/shared/types.ts`, and register it in `src/extension.ts`.
3. Add an end-to-end test next to the others in `test/e2e/`.
4. Report `session.status`, `permission.asked` and `question.asked` for every session the engine runs, not only the one on screen, with the session's own id (a sub-agent's session announced with `session.updated` and its `parentId`). That is how the chat knows which sessions need the user (see *Sessions that need you* in `docs/ARCHITECTURE.md`). `LocalEngine` does this for you.
5. Optional: `suggestTitle`, one small model call that returns a name for a session without adding to its conversation or leaving a session behind. Without it a new session is named after the user's first message (see *Session names* in `docs/ARCHITECTURE.md`). Side questions use it too, with `maxTokens` set: honour it, so the answer has room.
6. Optional: `askAside`, when the backend can answer a question from a session without adding to it (a fork it does not save, or a call like OpenCode 2's `session.generate`). Return `branched: true`. Without it, side questions send a copy of the conversation through `suggestTitle` (see *Side questions* in `docs/ARCHITECTURE.md`), and the chat tells the user that this costs more.
7. Optional: `steer` with `capabilities.steer`, when the backend can take a message while it works ("Steer now"). Place the message where the agent read it. A `LocalEngine` gets the inbox for free: call `landSteering(turn)` between steps and put what it returns in the next request (see Direct BYOK), or pass the message on at once in `onSteer` and land it when the backend says it read it (see Claude Code). Without it the chat offers Stop and send. Nothing is needed for *Review changes*: the chat compares snapshots of the folder itself (see *Queue and steering* and *Review changes* in `docs/ARCHITECTURE.md`).
8. Optional: `takeSuggestion`, when the backend suggests a next prompt itself at the end of a turn (Claude Code's `prompt_suggestion`). Return it once. Without it, "Suggested next" asks the model through `suggestTitle` (see *Suggested next* in `docs/ARCHITECTURE.md`). Attachments from the + menu's terminal, GitHub and PDF items carry their text in `Attachment.text`; a PDF also has its `path`, so an engine whose agent reads PDFs (Claude Code) may pass the file instead.
9. Worktree sessions: `createSession(title, { directory })` gives a session a folder of its own (a git worktree). Run every turn, side question and rewind of that session there: `LocalEngine` keeps it as `meta.directory`, and `cwdOf(session)` returns it while the folder exists. A backend that lists or streams sessions per folder implements the optional `useDirectories(dirs)`, which the chat calls with every worktree folder of the project (opencode: OpenCode 1 opens an event stream per folder and lists each one). `suggestTitle` may get a `system` instruction for calls that are not about a name (Compare models' copies and "Highlight differences"): an engine that sends its own naming instruction must use that one instead (see *Worktree sessions* and *Compare models* in `docs/ARCHITECTURE.md`).
10. Optional: `replyPlan` and `replyForm`, when the backend asks the user to approve a plan or an MCP server asks for input. Emit `question.asked` with `plan` (the plan's text) or `form` (a `FormRequest` from `formRequest` in `src/shared/elicitation.ts`) and an empty `questions`; the chat answers through these methods. A `LocalEngine` gets both for free: `askPlan` and `askForm` (an MCP client of your own: pass `askForm` to `McpManager.call` as `elicit`). An engine whose plan agent only answers needs nothing: the chat takes the answer of a turn of the `plan` agent as the plan (see *Plans and MCP forms* in `docs/ARCHITECTURE.md`).
11. Optional: background work. When the backend says that a turn has left something running in the background (a command, a watch, an agent) and when the model's reply ended with it still running, emit `background.changed` with the whole list of `BackgroundTask`s and `replyEndedAt`, and an empty list when the last has finished; implement `background(sessionId)` so a session opened in the middle of a wait shows it. The chat then says "Waiting for 1 background task" instead of "Working" (see *What a turn is doing* in `docs/ARCHITECTURE.md`). Set `canStop` and implement `stopBackgroundTask` only when the backend has a real way to stop one task; fill `output` or `outputPath` only with what the backend gives. An engine without such a signal emits nothing: don't guess from a command's text or from silence.
12. Secrets and safety (see *Secret check and saved secrets* and *Clean environment, protected files and the command guard* in `docs/ARCHITECTURE.md`):
    - **Sends go through the gate.** Register the engine in `src/extension.ts` like the others; the controller wraps every engine with `SecretGate.guard`, so `sendPrompt`, `runCommand`, `steer`, `askAside` and `suggestTitle` are checked last. Don't send text to a model by any other path.
    - **Processes start through `safety.env`.** Build every spawn environment (the engine, its title and aside processes, servers it starts) with `ctx.safety.env(engine, env, { signIn })`, passing the variables the engine signs in with and those its own config names, so the user's other secrets stay out. Call `safety.external(engine)` when you attach to something you did not start. The same environment carries the git hook that removes AI co-author lines from the agent's commits.
    - **No AI co-author.** While `opencodeHub.git.aiAttribution` is `off`, turn the backend's own attribution setting off for the launch if it has one (never in the user's own config), and give the agent `ATTRIBUTION_INSTRUCTION` (`src/shared/gitAttribution.ts`) the way it takes instructions. Say how in the sheet's engine list (`ENGINES` in `webview/src/components/GitAttribution.tsx`) and add the engine to `test/e2e/gitAttribution.test.ts` (a commit with a trailer through the real CLI has none).
    - **Add the saved-secrets tool server.** Add what `ctx.vaultServer?.(engine)` returns to the agent's MCP servers (only while it returns one) and let OpenHub do the asking, so the user isn't asked twice. If that can't work for a setup, implement `vaultSupport()` with the reason. A `LocalEngine` on `McpManager` gets the tools built in.
    - **Report protected-file status.** Hold the engine's file tools to `safety.activePatterns()` where the backend allows it (its own deny rules, or refusing a tool call whose arguments name a protected path with `safety.blockedArg`), pass the request's paths on `PermissionRequest.paths`, and say how with `safety.noteProtection(engine, …)` so the Protected files panel tells the truth, including "Can't block".
    - Report commands on `permission.asked` (or as tool parts as they start) so the command guard can ask or stop them.
13. Skills. Agent setup installs skills into `~/.agents/skills` and the project's `.agents/skills` (see *Agent setup* in `docs/ARCHITECTURE.md`). A new engine must read installed skills: if its backend reads one of those folders (or `.claude/skills`, where OpenHub links them), say which in `ENGINE_SKILLS` (`src/shared/agentSetup.ts`) and in the installer's engine checks (`src/ui/agentSetup.ts`), and add it to `test/e2e/agentSetup.test.ts`. If it has no skills of its own, add `ctx.skillsPrompt?.(cwd)` to its system prompt and serve the `skill` tool like Direct BYOK and Copilot do (a `LocalEngine` on `McpManager` gets the tool built in). MCP servers from the catalog go to each engine's own configuration through `src/core/mcpInstall.ts`: add the engine's way there too.
