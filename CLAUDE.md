# OpenHub

A VS Code extension: one chat view in front of five interchangeable engines (opencode, Direct BYOK, Claude Code, Codex, Copilot / VS Code models). TypeScript, bundled with esbuild. The chat view is a Preact app in a webview; Agent Smith, the 3D companion, is a separate Three.js bundle.

Read `docs/ARCHITECTURE.md` before a change that crosses layers, and `CONTRIBUTING.md` for how to add an engine.

## Commands

```bash
npm ci
npm run lint          # ESLint, including the import rules below
npm run typecheck     # extension host and webview
npm test              # unit tests (vitest), fast, no editor needed
npm run build         # bundles into dist/
npm run test:e2e      # real opencode / claude / codex CLIs against a local mock model server; suites skip when a CLI is missing
npm run test:ui       # the real webview bundle in headless Chrome; needs `npm run build` first and a Chrome install (UI_ONLY=agents runs the tests whose name contains that)
npm run test:integration   # inside a real VS Code (Linux: xvfb-run -a ...)
npm run test:voice:e2e     # OpenHub Voice end to end; needs `npm ci --prefix voice` and VOICE_MODELS (voice/README.md)
```

Run lint, typecheck and unit tests before every commit. Run `test:e2e` after touching an engine, `test:ui` after touching `webview/`.

## Layout

| Path | What lives there |
|---|---|
| `src/extension.ts` | The only place that wires VS Code APIs into `EngineContext` and `ControllerHost` |
| `src/ui/controller.ts` | `ChatController`: owns the view state, runs slash commands, talks to engines |
| `src/ui/chatView.ts` | The webview host (side bar view and editor tab) |
| `src/core/` | Engine interface, local sessions, usage ledger, process helpers, slash commands |
| `src/engines/` | One folder per engine |
| `src/mcp/` | MCP client used by Direct BYOK and Copilot |
| `src/shared/` | Types, protocol and pure helpers shared with the webview |
| `webview/src/` | The chat UI and the companion |
| `test/` | `unit`, `e2e`, `ui`, `integration`, plus fixtures (mock model server, mock MCP server) |
| `src/core/harnessCatalog.json` | The curated, pinned catalog of skills and MCP servers for agent setup. Pins come from `npm run catalog:pin`, never by hand (`docs/MAINTAINING.md`, *Skills catalog*) |
| `voice/` | OpenHub Voice, the separate dictation add-on (`extensionKind: ui`), its own version, changelog and release (`release-voice.yml`). See `voice/README.md` |

## Rules that are easy to break

- `src/core`, `src/engines/{opencode,direct,cli}`, `src/mcp`, `src/shared` and `src/ui/controller.ts` must not import `vscode`. They get what they need through `EngineContext` and `ControllerHost`, so the tests run without an editor. ESLint enforces it.
- The webview and the host share only `src/shared`, and `src/shared` imports neither `vscode` nor Node modules.
- A new field in `ViewState` needs a default in three places: the controller's constructor, `webview/src/store.ts` and `test/ui/fixtures.mjs`. A new `ControllerHost` method needs an implementation in `src/extension.ts` and in `test/helpers/fakeHost.ts`.
- opencode has two server APIs and both are supported: OpenCode 1 (`src/engines/opencode/engine.ts`, `mapping.ts`) and OpenCode 2 (`v2.ts`, `mappingV2.ts`, everything under `/api/`). `server.ts` detects which one runs. A change to what the opencode engine does needs both, and both e2e suites (`opencode.test.ts`, `opencodeV2.test.ts`; set `OPENCODE2_BIN` to an `@opencode/cli` install, see the README).
- Every engine maps its backend onto `src/shared/types.ts`. The UI and the usage ledger never look at engine-specific data.
- A sub-agent lives on the tool call that started it (`ToolPart.sub`), filled in by the engine; the agent map reads it with `agentTurn` (`src/shared/subagents.ts`). Its `status` is the agent's, not the call's: a background agent runs on after its call has returned. See *Sub-agents* in `docs/ARCHITECTURE.md`.
- Secrets go through `SecretStore` (VS Code Secret Storage). Nothing sensitive goes into settings, logs or diagnostics.
- Privacy is a feature: no telemetry, and no network request other than to the engine and model the user chose. Do not add either. The exceptions are context the user adds on purpose (a GitHub issue or pull request from the + menu), read only at that moment, and saved secrets: OpenHub sends a request to the one site the user saved a secret for, only when an agent calls `openhub_request` and the user's approval rules allow it (`src/ui/secrets.ts`). Agent setup downloads GitHub's archive of a commit pinned in the shipped catalog (`src/core/skillDownload.ts`), only when the user clicks Install or Update, and checks it against the pinned checksum before anything is written; it never runs a skill's files. Feedback and catalog requests open a pre-filled GitHub issue in the user's browser and send nothing by itself.
- Every text that reaches a model goes through the secret gate (`SecretGate` in `src/ui/secrets.ts`): the controller holds every engine through `gate.guard`, so `sendPrompt`, `runCommand`, `steer`, `askAside` and `suggestTitle` are checked last. Never call an engine the controller did not hand you, and never store a message, a draft or a queued item before `gate.prepare` has run on it.
- Every process an engine starts (the CLI, its server, title and aside runs, MCP servers) gets its environment from `safety.env(engine, env, { signIn })` (`src/core/safety.ts`), so the user's secret variables stay out and git runs OpenHub's hooks that remove AI co-author lines (`src/core/gitHooks.ts`). Every engine also gets `ATTRIBUTION_INSTRUCTION` while `opencodeHub.git.aiAttribution` is off. A new engine also adds `EngineContext.vaultServer` to its MCP servers and reports how it holds protected files (`safety.noteProtection`). See `CONTRIBUTING.md`.
- It must work on Windows, macOS and Linux. Spawn CLIs through `spawnCli` and find them with `findExecutable` (`src/core/process.ts`); build paths with `node:path`; never assume a POSIX shell.
- Model output is untrusted: it is rendered through marked and DOMPurify, and links are posted to the host instead of navigating.
- User-facing text is plain and specific. Say what happened and what to do next.

## Tests

- Put a unit test next to the others in `test/unit` for parsers, reducers and other pure code.
- Engine tests talk to the real CLI or API shape through `test/fixtures/mock-llm.mjs`, not to hand-written fakes of the engine.
- Controller behaviour is tested in `test/e2e/controller.test.ts` with `FakeHost`, which mirrors what the webview would show.

## Changelog and versions

Releases are automatic: when CI is green on `main` and `version` in `package.json` has no release yet, the **Release** workflow tags `vX.Y.Z`, builds the `.vsix`, creates the GitHub release from the changelog section and publishes to the stores. Nobody tags or drafts releases by hand.

So a user-visible change carries its own version:

- Raise the version with `npm version patch --no-git-tag-version` (a fix or a small change) or `minor` (a new feature). That edits `package.json` and `package-lock.json`.
- Put the notes under a `## vX.Y.Z - YYYY-MM-DD` heading at the top of `CHANGELOG.md`, with the `v` and the date it ships (the day it is merged to `main`, US Eastern), for example `## v0.29.0 - 2026-12-18`. If the topmost section is a version that is not released yet (no tag), add to it instead of raising the version again, and set its date to the day it now ships.
- Unit tests fail when the topmost changelog heading and `package.json` disagree, when a heading has no date or an impossible one, or when a date is later than the date of a newer version above it.

## Docs follow every change

After any change, user-visible or not, read `README.md`, `docs/GUIDE.md`, `docs/FEATURES.md` (a new feature gets a cell with a screenshot there), `docs/ARCHITECTURE.md`, `docs/MAINTAINING.md` and `CONTRIBUTING.md` again and update whatever the change made wrong or incomplete: install steps and store links (Marketplace: `https://marketplace.visualstudio.com/items?itemName=rohit-chandra.openhub`; Open VSX not listed yet), where prices and models come from, settings, commands, screenshots' captions, diagrams, and the README's *New lately* table (the five most recent minor versions, newest first, one row each). Do it in the same branch as the change, not later. The README is also the Marketplace page, so it changes there with the next release.

Changes users do not see (tests, CI, docs for contributors) need neither a version nor a changelog line, and release nothing.
