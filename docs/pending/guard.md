# Pending docs: clean environment, protected files, command guard (branch `feat/guard`)

For the lead to fold into GUIDE, ARCHITECTURE, README and FEATURES.

## GUIDE

### Engines start without your secrets

OpenHub starts every engine it launches (opencode's server, Claude Code, Codex, and the MCP servers Copilot and Direct BYOK use) without environment variables that look like secrets: names with TOKEN, SECRET, PASSWORD/PASSWD/PWD, API_KEY, ACCESS_KEY, PRIVATE_KEY, CREDENTIAL(S), AUTH and the like, plus known ones such as `GITHUB_TOKEN`, `GH_TOKEN`, `AWS_SECRET_ACCESS_KEY`, `NPM_TOKEN`, `NODE_AUTH_TOKEN`, `HF_TOKEN`, `DOCKER_PASSWORD`, `DATABASE_URL`. An agent can print its environment or pass it to a tool, so a token set for something else is otherwise one command away from the model.

What is kept:

- What the engine signs in with. Claude Code: `ANTHROPIC_API_KEY` (and `ANTHROPIC_AUTH_TOKEN`) in API-key mode, `CLAUDE_CODE_OAUTH_TOKEN`, the `AWS_*` variables when `CLAUDE_CODE_USE_BEDROCK` is set, `GOOGLE_APPLICATION_CREDENTIALS` with `CLAUDE_CODE_USE_VERTEX`. Codex: `CODEX_API_KEY` / `OPENAI_API_KEY` in API-key mode. opencode: the provider variables it reads that are set (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`/`GOOGLE_*`, `OPENROUTER_API_KEY`, `XAI_API_KEY`, `GROQ_API_KEY`, `MISTRAL_API_KEY`, `DEEPSEEK_API_KEY`, `AWS_*` for Bedrock, `AZURE_*`, …), each listed as "Kept: X (opencode uses it for <provider>)". `GITHUB_TOKEN` is not kept for opencode (GitHub Models): allow it if you use that provider.
- Variables the engine's own config names: opencode's `{env:NAME}` in `opencode.json(c)` (project, `.opencode/`, global, `OPENCODE_CONFIG`, `OPENCODE_CONFIG_CONTENT`); Codex's `env_key`, `env_vars` and `bearer_token_env_var` in `config.toml`; Claude Code's `${NAME}` in the project's `.mcp.json` and its `settings.json` files. An MCP server's own `env` in `opencodeHub.mcp.servers` is always passed as written.
- Never taken out: `PATH`, `HOME`, `PWD`, proxies (`HTTP(S)_PROXY`, `NO_PROXY`), certificates (`SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE`), `SSH_AUTH_SOCK`, `XAUTHORITY` and other sockets, `TOKENIZERS_PARALLELISM`.
- Anything you allowed for the project.

The first time an engine starts with variables removed, a green card at the top of the chat says "Started Claude Code without 3 secrets", lists them with **Allow** next to each, and names what was kept. Allow adds the name to this project's list (kept in VS Code's workspace storage, not in settings, so it is never committed) and restarts the engine so the agent gets it (if a reply is running, it applies from the next start). The card can be closed; `/` › Options › **Environment…** shows it again.

When a command fails and its output names a removed variable, or a known tool that signs in with one says it could not sign in (`gh`/`hub` → `GITHUB_TOKEN`, `GH_TOKEN`; `npm`/`yarn`/`pnpm` → `NPM_TOKEN`, `NODE_AUTH_TOKEN`; `aws`, `terraform`, `cdk` → `AWS_*`; `huggingface-cli`/`hf` → `HF_TOKEN`; `docker` → `DOCKER_*`; `az`, `vercel`, `netlify`, `heroku`, `cargo`, `twine`, `psql`, `mysql`, `sentry-cli`, `stripe`, `gcloud`…), a blue card says "gh needs GITHUB_TOKEN, which OpenHub kept from the agent." with **Allow for this project** and **Not now**. Allowing lets the agent read the token too.

If you point OpenHub at an opencode server you started yourself (`opencodeHub.opencode.serverUrl`), the card says that OpenHub didn't start it and can't remove variables from it.

### Protected files

Agents' own file tools are refused when they try to open a protected file. Defaults: `.env`, `.env.*`, `*.pem`, `*.key`, `id_rsa*`, `id_ed25519*`, `~/.ssh/*`, `~/.aws/credentials`, `~/.config/gh/hosts.yml`, `.npmrc`, `.netrc`, `.pypirc`. `.env.example`, `.env.sample`, `.env.template`, `.env.dist`, `.env.defaults` and public keys (`*.pub`) are never protected. A name without `/` matches in any folder; a path starts at the project folder, or at your home with `~/`; `*` matches within a name, `**` across folders.

`/` › Options › **Protected files** (or the command *OpenHub: Protected Files*) opens the panel: switch it on or off, remove a pattern with ×, **Add pattern…**, **Reset to defaults**, and *By engine*, which says how each engine is held to it. A shell command such as `cat .env` can still read a file: the command guard warns about those but cannot catch every way.

In the chat, a refused attempt is a green line "Blocked: read .env (protected file)" with a card "Kept .env from the agent. It's a protected file. The agent was told it can't open it." **Allow once** (opencode, Copilot, Direct BYOK) lets the agent open that file one time and sends a short message telling it so; Claude Code's refusal cannot be lifted for one read, so its card only has **Protected files…**.

| Engine | Protected files | How |
|---|---|---|
| Claude Code | Blocked | Deny rules in a settings file given with `--settings` (`Read(**/.env)`, `Edit(**/.env)`, …), added to the user's own settings. Its Read, Grep, Glob, Edit and Write tools refuse ("File is in a directory that is denied by your permission settings"). Verified with claude 2.1.352. Deny rules have no exceptions, so `.env.*` also covers `.env.example` there. No Allow once. |
| opencode 1.x | Blocked | `OPENCODE_PERMISSION` (merged over the user's own rules by opencode) makes `read` and `edit` of a protected path ask; OpenHub answers those requests itself: refused, or allowed once. Verified with 1.19.6 (`.env` and `server.pem`; the project's own `bash: ask` still holds). |
| OpenCode 2 | Blocked | The same rules as `permissions` in `OPENCODE_CONFIG_CONTENT` (added to any the user put there). Verified with 2.6.3 (`server.pem`; the project's own `shell` rule still holds). |
| opencode attached (`serverUrl`) | Can't block | OpenHub did not start it, so its rules are its own. Said in the panel. |
| Copilot / Direct BYOK | Blocked | Their tools are MCP tools run by OpenHub: a call whose arguments name a protected path (`path`, `file`, `filePath`, `file_path`, `uri`, `paths`, … up to three levels deep) is refused with a tool error before anyone is asked. |
| Codex | Can't block | Codex doesn't ask OpenHub before it reads a file. Keep its sandbox on. |

### Command guard

Before a command runs, OpenHub checks it against destructive or leaking patterns, each with a plain reason: recursive deletes outside the project, of home or of the root (`rm -rf ../x`, `rm -r -f ~`, `Remove-Item -Recurse -Force C:\…`, `rmdir /s`, `del /s`, `find … -delete`), `git push --force`/`-f`/`+ref`/`--delete`/`--mirror`, `git reset --hard`, `git clean -f…`, `git checkout -- .` / `git restore .`, `DROP TABLE/DATABASE/SCHEMA`, `TRUNCATE`, `curl|wget|iwr … | sh/bash/iex/python`, `chmod -R 777`, `mkfs`, `dd of=/dev/…`, writes to disk devices, `shutdown`/`reboot`, a fork bomb, printing the environment (`env`, `printenv`, `set`, `export -p`, `Get-ChildItem env:`, `/proc/self/environ`), and reading protected files (`cat .env`, `type .env`, `Get-Content .env`, `source .env`, `cmd < .env`…). It looks inside `bash -c`/`-lc`, `pwsh -Command` and through `sudo`, `env A=b`, `nohup`. Deleting inside the project (`rm -rf ./dist`, `rm -rf node_modules`) and an ordinary `git push` are fine. Add your own with `opencodeHub.commandGuard.extraPatterns`.

Engines that ask OpenHub before a command (opencode, Claude Code, Copilot and Direct BYOK's shell-like MCP tools): a match turns the request into a red **Dangerous command** card: the command, the reason ("Deletes files **outside this project** (../shared/cache) with no way back."), **Deny** first, **Allow once** in red, no "Always allow" (Alt+1/Alt+2 do nothing on it, Alt+3 denies), and "Rules: … · Edit in settings". It is asked in Auto mode too, an earlier "Always allow" for the tool does not skip it, and the attention banner never offers to allow it.

Engines that do not ask (Codex; Claude Code when the user's own Claude settings allow Bash, or with `bypassPermissions`): OpenHub watches the commands as they start and stops the reply on a match, with a card "Reply stopped: dangerous command": the command, "Codex runs commands without asking OpenHub, so this was stopped as it started. **It may already have run.**", **Leave stopped** and **Let it continue** (sends a short message asking it to go on; the same command is let through once). Codex sessions show a blue note the first time: "With Codex the guard can only stop, not ask first. Keep its sandbox on 'workspace-write'". With `opencodeHub.codex.sandbox` set to `danger-full-access` the note turns into a warning, the `/` menu shows "Codex sandbox: full access" under Options, and the setting's description in VS Code's settings warns too.

Your own `!` commands are never guarded.

| Engine | Command guard |
|---|---|
| Claude Code | Yes: the approver shows the red card (also after "Always allow" and in Auto mode). Partly when its own settings allow Bash or with `bypassPermissions`: stopped as it starts (OpenHub waits 1.5 s for Claude Code to ask before deciding it will not). |
| opencode 1 / 2 | Partly: only commands opencode asks about (its `bash`/`shell` permission set to `ask`). opencode allows commands by default, and OpenHub does not change the user's `bash` rules (adding rules there could replace or weaken the user's own `deny`), so with opencode's defaults the guard does not see commands. The panel says so under "Command guard". |
| Copilot / Direct BYOK | Yes, for MCP tools whose arguments carry a `command`/`cmd`/`script`. |
| Codex | Partly: stopped as it starts; it may already have run. |

### Settings

| Setting | Default | |
|---|---|---|
| `opencodeHub.environment.clean` | `true` | Start engines and MCP servers without secret-looking variables. |
| `opencodeHub.protectedFiles.enabled` | `true` | Refuse protected files to the agents' file tools. |
| `opencodeHub.protectedFiles.patterns` | the list above | Files the agents may not open. |
| `opencodeHub.commandGuard.enabled` | `true` | Check commands before they run. |
| `opencodeHub.commandGuard.extraPatterns` | `[]` | More commands (regular expressions, case-insensitive; plain text when not valid). |

All five are restricted in untrusted workspaces. `opencodeHub.codex.sandbox` got `enumDescriptions` and a warning for `danger-full-access`.

Command: **OpenHub: Protected Files** (`opencodeHub.protectedFiles`).

## ARCHITECTURE

- `src/core/cleanEnv.ts` (pure): `cleanEnv(env, { signIn, allowed, explicit })` → `{ env, removed, kept }`; `secretKind(name)`; `signInVars(engine, env, mode)`. `src/core/configVars.ts` reads the variable names an engine's own config refers to.
- `src/shared/protectedFiles.ts` (pure, shared with the webview): `protectedBy(path, patterns, { cwd, home })`, `protectedArg(args)`, `claudeDenyRules`, `opencodeV1Permission`, `opencodeV2Rules`, `blockedMessage`.
- `src/shared/commandGuard.ts` (pure): `checkCommand(command, { cwd, home, extra, protectedPatterns })` → `CommandDanger { rule, reason, emphasis }`; `commandOf(kind, detail, input)`.
- `src/shared/guard.ts`: `GuardState` (`ViewState.guard`), `GuardAction` (webview message `{ type: 'guard', guard }`), `envHintFor(part, removed)`, `blockedFile(part, patterns, ctx)`.
- `src/core/safety.ts`: `Safety`, one instance made in `extension.ts` and shared through `EngineContext.safety` and `ControllerHost.safety` (the controller makes its own from `host.state` when the host has none). It holds the per-project allow list (`environment.allowed` in the folder-scoped workspace state), the latest `EnvReport` per engine, one-time passes for protected files (per session, in memory), each engine's `EngineProtection` for the panel, and the guard's options. Engines call `safety.env(engine, env, { signIn })` where they build a spawn environment: `startOpencodeServer` (before it sets its own server password; `external()` when attaching), `ClaudeCodeEngine.runEnv` and `CodexEngine.runEnv` (so `exec`, `app-server`, title and aside processes too), and `McpManager` through `McpHost.cleanEnv` (quiet: the MCP SDK's default environment already holds only PATH, HOME and the like).
- opencode: `protectFiles` in `server.ts` runs `opencode --version` (≈0.5 s, only when protected files are on) to pick `OPENCODE_PERMISSION` (1.x) or `OPENCODE_CONFIG_CONTENT.permissions` (2.x): each refuses the other's format. `mapPermission`/`mapV2Permission` now fill `PermissionRequest.paths` for read and edit requests.
- Claude Code: `protectArgs()` writes `claude-protect-<hash>.json` to the storage folder and adds `--settings <file>` to the `LaunchSpec`, so changing the patterns restarts a kept process. `TurnCallbacks.dangerous` makes the approver ask about a dangerous Bash call even when the tool is in the session's "always" set, and never adds it there.
- `LocalEngine.askPermission` does not auto-approve a dangerous request in Auto mode. Direct BYOK and Copilot refuse a protected path before asking (`safety.blockedArg`, which uses up a pass) and do not remember "always" for a dangerous call.
- `src/ui/guardKeeper.ts` (`controller.guardKeeper`): `permission(engine, request)` runs first for every `permission.asked`: a read/edit of a protected path is answered by OpenHub (`reject`, or `once` with a pass) and never shown; a dangerous command gets `request.danger` (the controller's Auto mode skips it; `permissionReply` ignores `always` for it; `quickCommand` never offers it on the banner). `event()` sees every engine event: `envHintFor` for the hint card, and the stop watch for Codex and Claude Code (`ASK_GRACE_MS`). Its state is published as `ViewState.guard`; `onGuardConfigChanged` re-reads settings (wired in `extension.ts` for `environment`, `protectedFiles`, `commandGuard`, `codex.sandbox`). Changing protected files restarts opencode when it is idle.
- Webview: `components/Guard.tsx` (`EnvNoticeCard` at the top of the message list and on the welcome screen, `EnvHintCard` and `GuardStopCards` at its end, `BlockedStep` in place of a refused file step in `ToolCard`, `DangerCard` from `Requests.tsx`, `ProtectedPanel` as panel `protected`), styles in `styles/guard.css`. `/` menu section **Options**: Protected files, Environment…, and the Codex full-access warning.

## Tests

- `test/unit/guard.test.ts`: cleanEnv (removed, kept, never-removed), signInVars, protected paths and templates, tool arguments, the engines' rule formats, the command guard's true and false positives, hints and Blocked detection.
- `test/e2e/guard.test.ts` (real CLIs + mock model): opencode 1 and OpenCode 2 through the controller (no fake `GITHUB_TOKEN` in `printenv`, notice lists it, project rules kept, `.env`/`server.pem` refused without a card, Allow once then refused again, dangerous command asked in Auto mode with no "always"); Claude Code (token gone, API key kept, Read of `.env` refused by deny rules, dangerous command asked after "Always allow"); Codex through the controller (token gone, `env_key` variable kept, `git push --force` stopped with the card); Direct BYOK (protected MCP argument refused before asking, then allowed once).
- `test/ui/suites/guard.mjs`: screenshots `g-env-notice` (A1), `g-blocked` and `g-protected-panel` (A2), `g-protected-light`, `g-danger` (board 3), `g-codex-stop` (3b) and `g-codex-full-access`.

## Caveats

- The guard reads commands at a glance; variables, scripts and aliases hide what they do.
- With Codex (and Claude Code when it does not ask) a stopped command may already have run.
- opencode's default `bash` permission is allow, so the guard sees opencode's commands only when the user's opencode config asks.
- Protected files do not stop shell commands; the command guard warns about common readers.
