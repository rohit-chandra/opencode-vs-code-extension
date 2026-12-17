# Pending docs: secret check, saved secrets (vault), `openhub_request`

Written by the "secrets" builder for the lead to fold into GUIDE, ARCHITECTURE, README and FEATURES. Screenshots (UI suite, prefix `s-`): `s-secret-card` (board 2), `s-send-anyway` (A4), `s-secret-card-many`, `s-saved-secrets` and `s-saved-secrets-copy` (2b), `s-vault-ask` (A3).

## GUIDE: Tokens and passwords in messages

When you press Send, OpenHub looks for tokens, keys and passwords in the message, in quoted text and in everything attached to it (terminal output, a selection, a GitHub issue, a PDF's text, `!` command output). This happens on your computer, before anything is sent. When it finds one, a card opens above the message box and the message stays where it is, with the token marked:

- **Save for the agent to use** (Recommended). The token is kept encrypted by VS Code on this computer, never in `.env` or the chat. The message is sent with `[saved as wiki-pat: use the openhub_request tool]` in its place. The agent can then make HTTPS requests to the one site you name in **Only for**, and OpenHub adds the token to each request itself: the agent never sees it. **Keep**: *This session* (removed when the session is deleted or VS Code starts again) or *Until I remove it*.
- **Mask it.** The token is replaced with `[SECRET: <kind> removed]`. The agent can't use it.
- **Send anyway.** The model sees the token. It stays in this chat's history on your computer and in the CLI's own history files, where agents in later sessions can read it. Revoke or rotate it once you're done.

**Edit message** closes the card and selects the token in the message box. With several secrets each gets its own row of choices.

Save is greyed, with the reason, when it can't work: for private keys, AWS keys and Azure storage keys (they sign requests rather than travel as a header), database passwords (not web requests), webhook addresses (the secret is the address), and on opencode when OpenHub is attached to a server it did not start (`opencodeHub.opencode.serverUrl`).

What is found: about 40 known formats (GitHub, GitLab, OpenAI, Anthropic, Google, Slack, Stripe, Twilio, SendGrid, npm, PyPI, Hugging Face, AWS, Azure, JWTs, PEM private keys, passwords in connection strings, Bearer and Basic headers, and more), and values under a label such as `token:`, `API_KEY=` or `"password": "…"` when the value looks random. Placeholders (`<your-key>`, `xxxx`, `changeme`, `${TOKEN}`), UUIDs, git hashes and AWS's documented example keys are left alone.

Messages that are not sent from the message box are checked too: queued and Send later messages (when they are queued or scheduled, so no token is written to disk; a "Send anyway" token waits in VS Code's secret storage until the message goes), steering messages, side questions, comparisons, session names, "Suggested next" and plan comments. Where there is no card (an edit of a queued message, a side question), a secret is masked and the chat says so. Unsent drafts are kept with `[SECRET]` instead of the value, and a restored draft says "A token was removed from this draft".

Messages to models that run on this computer (a provider at `localhost`, `127.0.0.1` or `::1`, or opencode's Ollama, LM Studio and llama.cpp providers) are not checked.

### Saved secrets

`/` → Options → **Saved secrets**, or **OpenHub: Manage saved secrets** in the Command Palette. Each row shows the name, the one site it works on, how long it is kept and when an agent last used it; values are never shown. **Copy** asks first, copies the value and clears the clipboard after 30 seconds (if it still holds the value). **Replace…** asks for a new value in a VS Code password box. **Remove** stops every agent from using it at once. **Add secret…** saves one without pasting it in the chat (name, site, value in VS Code's input boxes; the value box is a password box).

### What the agent does with a saved secret

The agent calls the `openhub_request` tool (`secret`, `method`, `url`, optional `headers` and `body`); `openhub_saved_secrets` lists names and sites. Rules, all enforced by OpenHub, not the agent:

- HTTPS only, and only the exact host saved for the secret (`wiki.example.com` does not cover `api.wiki.example.com` or another port).
- Redirects are never followed: the agent gets the status and the `Location`.
- Only OpenHub sets the credential: `Authorization`, `Cookie`, `X-Api-Key` and similar headers the agent passes are dropped (the answer says which).
- The answer is cut at 1 MB and the value is removed from it (as is, base64, URL-encoded, and the Basic `user:value`). 30-second time limit.
- The first read (GET/HEAD) of a secret in a conversation asks ("Agent wants to read wiki.example.com"); later reads don't; they show as a step "Used a saved secret · host/path · name" whose output starts with "(allowed: …)". Every change (POST, PUT, PATCH, DELETE) asks, with the method, host, path and a summary: the page title when the body has one, and the size of the change (+lines/−lines) against an earlier read of the same address, else its size in bytes. **See change** opens a diff (or the body) in an editor tab.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `opencodeHub.secrets.check` | `true` | Check messages for secrets before they are sent. |
| `opencodeHub.secrets.extraPatterns` | `[]` | More formats, as regular expressions (the match, or its first group, is the secret). |
| `opencodeHub.secrets.ignore` | `[]` | Text not to report: an exact value, or `/regex/`. Settings are not encrypted: no real secrets here. |

## Command

`OpenHub: Manage saved secrets` (`opencodeHub.manageSecrets`): opens the Saved secrets panel.

## Engine support

| Engine | Secret check | Save / `openhub_request` |
|---|---|---|
| Claude Code | Yes | Yes: the tool server is added to the `--mcp-config` file and allowed with `--allowedTools` (OpenHub asks itself, so Claude Code does not ask twice). Part of the kept process's launch spec: saving the first secret starts the process again with `--resume`. |
| Codex | Yes | Yes: `-c mcp_servers.openhub_vault.*` overrides per turn, with `default_tools_approval_mode=approve` (`codex exec` cannot ask; it cancels MCP calls that need approval). |
| opencode (OpenCode 1 and 2) | Yes | Yes when OpenHub starts the server: the tool server is added to `OPENCODE_CONFIG_CONTENT` (merged with the user's own). Saving the first secret starts the server again once, idle, keeping sessions. Not when attached to a server OpenHub did not start (`opencode.serverUrl`): Save is greyed with the reason. |
| Direct BYOK | Yes (not for localhost providers) | Yes: built-in tools of `McpManager`, run in the extension host, no process, no second permission card. |
| Copilot / VS Code models | Yes | Yes, as Direct BYOK. Not covered by an e2e test (needs VS Code). |

The tool server is only added while at least one secret is saved, so sessions without saved secrets start exactly as before.

## ARCHITECTURE: Secret check and saved secrets

- `src/shared/secretScan.ts` (pure, shared with the webview): `scanSecrets` (known formats, then labelled values found in linear time), `scanOutbound` (text and attachments), `maskSecrets`, the card's wording helpers. The webview runs the same scan on Send so the card appears before the message leaves the box; the host runs it again.
- `src/ui/secrets.ts`, owned by the controller:
  - `SecretGate.prepare` runs where a message is sent, queued, scheduled or steered (`ChatController.send`, `schedule`, `steer`, `updateQueued`): it applies the card's `SecretDecision`s (by value), saves to the vault, masks the rest, replaces saved values with their reference, and for a message kept on disk replaces "send anyway" values with markers whose values wait in Secret Storage (`opencodeHub.outbox.<id>`) until `restore` (in `deliver` and `steerItem`).
  - `SecretGate.guard` wraps every engine the controller holds (the constructor does `engines.map(gate.guard)`, and the namer, next-task, compare and worktree helpers get that map), so `sendPrompt`, `runCommand` (args too), `steer`, `askAside` and `suggestTitle` mask anything still secret that the user did not choose to send. `test/e2e/secrets.test.ts` drives every path with a fake token and checks what the mock model server received.
  - `VaultBroker` runs tool calls: name/session checks, the approval cards (`ViewState.secrets.asks`, answered with `vaultAnswer`), `runVaultCall`, last-read cache for the change summary.
- `src/core/vault.ts`: `Vault` — metadata (`vault.entries`) in VS Code's global state (`ControllerHost.globalState`), values in Secret Storage under `opencodeHub.vault.<name>`. "This session" entries carry their window id and `engine:session`; `sweep` at start removes earlier windows' ones, `sessionDeleted` removes a deleted session's.
- `src/core/vaultRequest.ts`: the host rules (`checkCall`, `requestHeaders`, `scrub`, `runVaultCall`).
- `src/core/vaultBridge.ts`: a unix socket in a private temp folder (`0700`/`0600`), a named pipe on Windows, with a random token; `launch(engine)` gives the command, args and env each engine adds (`EngineContext.vaultServer`).
- `src/vault/server.ts` → `dist/vaultServer.js`: a dependency-free stdio MCP server run with VS Code's own Node (`ELECTRON_RUN_AS_NODE=1`). It holds no values and forwards each call (and cancellations) over the channel.
- Webview: `webview/src/components/Secrets.tsx` (`SecretCard`, `SecretMirror` which draws the message box's text with the token marked while the card is open, `SavedSecretsPanel`, `VaultAsks`), styles in `webview/src/styles/secrets.css`. `ViewState.secrets` (`SecretsView`): settings, whether the model is local, whether Save works for this engine (`Engine.vaultSupport`), the saved entries and the waiting asks. `ProviderInfo.local` marks providers that run on this computer.
- New optional `Engine` methods: `vaultSupport()` (opencode), `vaultChanged()` (opencode restarts its own server once when the first secret is saved). New `ControllerHost` members: `readClipboard()`, optional `globalState`.
- Steps: `stepKind` treats `*openhub_request` as a web step ("Used a saved secret", target `host/path · name`).

## Privacy note

The one new network request: to the site of a saved secret, made by the extension host, only when an agent calls `openhub_request` and the approval rules allow it. CLAUDE.md says so.

## Caveats

- A secret the user chose to **Send anyway** is in the model's context and the CLI's history; OpenHub cannot take it back.
- The check sees what OpenHub sends. A file the agent reads with its own tools (a `.env` it opens) is not checked here.
- A file attached by path (not inline text) is read by the engine itself and is not scanned.
- Copy puts the value on the clipboard, where other programs can read it for up to 30 seconds (accepted for now).
- opencode keeps the tool after the last secret is removed until it next starts; the tool then lists nothing.
