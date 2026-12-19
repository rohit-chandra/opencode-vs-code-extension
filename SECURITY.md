# Security

## Reporting a vulnerability

Please report security problems privately, not in a public issue:

1. Open the repository's **Security** tab and choose **Report a vulnerability**, or go straight to <https://github.com/rohit-chandra/openhub/security/advisories/new>.
2. Describe what you found, the version of OpenHub and your operating system, and how to reproduce it.

You will get an answer as soon as the maintainer has looked at it. Please give a fix a reasonable amount of time before publishing details.

## What is in scope

- The extension host code in `src/` and the chat view in `webview/`.
- The way the extension starts and talks to the engines' CLIs, stores API keys and saved secrets (VS Code Secret Storage), decides what reaches a model (the secret check, the clean environment, protected files, the command guard) and renders model output.
- The repository's GitHub Actions workflows.

Problems in opencode, Claude Code, Codex, GitHub Copilot or a model provider belong to those projects.

## How the extension is built to be safe

The short version is in the README under *The privacy promise*: no telemetry, no network requests other than to the engine and model you chose (plus a GitHub issue you add as context, GitHub's archive of a pinned skill when you click Install in agent setup, and the one site you saved a secret for, only when an agent asks and your approval rules allow it), keys in the operating system keychain, sanitized model output, and nothing started in untrusted workspaces. The details are in the guide's [Security and privacy](docs/GUIDE.md#security-and-privacy).

## What OpenHub protects, and what it doesn't

Since v0.28.0 OpenHub tries to keep your secrets away from the agents it runs:

- **A secret check before sending.** Tokens, keys and passwords in a message or its attachments are found on your computer and masked, saved for the agent to use, or sent only if you choose so ([guide](docs/GUIDE.md#tokens-and-passwords-in-messages)).
- **Skills from the catalog.** Agent setup installs only skills pinned to a commit and checksum in the shipped catalog, read by a maintainer before each pin; it checks the download against the checksum, scans it with the secret check and the command guard, and runs nothing from it. A skill is still instructions and scripts your agent may follow and run with your permissions: read SKILL.md first (the sheet links it), especially for skills marked **Has scripts** or **Posts or pushes**.
- **Saved secrets.** The agent calls `openhub_request` and OpenHub adds the token to the request: HTTPS only, the exact site you named, no redirects followed, the token scrubbed from the answer. The first read in a conversation asks, and every change asks ([guide](docs/GUIDE.md#saved-secrets)).
- **A clean environment.** Engines and the MCP servers OpenHub starts get no secret-looking environment variables unless you allow them per project ([guide](docs/GUIDE.md#engines-start-without-your-secrets)).
- **Protected files.** The engines' own file tools are refused `.env`, private keys and similar files ([guide](docs/GUIDE.md#protected-files)).
- **A command guard.** Common destructive or leaking commands are asked about with a red card, or the reply is stopped as they start ([guide](docs/GUIDE.md#command-guard)).

Not a secret, but yours: **no AI co-author** on the commits and pull requests agents make from OpenHub (since v0.32, off by default). The git hooks that remove those lines live in OpenHub's storage folder, never in a repository, and only the processes OpenHub starts for an engine point git at them; your repository's own hooks still run. A pull request is checked from the agent's own tool call, without fetching anything from GitHub ([guide](docs/GUIDE.md#no-ai-co-author-on-commits-and-pull-requests)).

| Feature | opencode | Claude Code | Codex | Copilot / VS Code models | Direct BYOK |
|---|---|---|---|---|---|
| Secret check before sending | Yes | Yes | Yes | Yes | Yes (models on this computer skip it) |
| Save for the agent (`openhub_request`) | Yes when OpenHub started the opencode server; not on your own server (greyed, says why) | Yes | Yes | Yes | Yes |
| Clean environment | Yes; not for a server OpenHub didn't start (the card says so) | Yes | Yes | Yes (the MCP servers it starts) | Yes (the MCP servers it starts) |
| Protected files | Blocked, Allow once (OpenCode 1 and 2) | Blocked (deny rules), no Allow once | Can't block: keep its sandbox on | Blocked (tool arguments checked) | Blocked |
| Command guard | Partly: only commands opencode asks about (OpenHub doesn't add `bash` rules: they would weaken your own deny rules) | Yes; when your Claude settings allow Bash without asking, it stops the reply instead | Partly: stops the reply as the command starts; it may already have run | Yes (MCP tools with a command argument) | Yes |

**What these do not do.** They lower the chance of an accident; they are not a sandbox. Know the limits:

- The secret check protects what you type, paste or attach in OpenHub. It does not see files the agent opens with its own tools, or a file attached by path, which the engine reads itself.
- Detection can miss a secret in a format it doesn't know that has no label such as `API_KEY=` in front of it.
- **Send anyway** puts the token in the model's context. It stays in the chat's history on your computer and in the CLI's own history files, where later sessions can read it. OpenHub cannot take it back: rotate the token.
- Protected files stop the engines' file tools, not the shell: a command such as `cat .env` can still read the file. The command guard warns about common readers only. Codex's file reads can't be blocked at all.
- The command guard matches patterns. It catches common accidents, not a determined agent: variables, scripts and aliases can hide what a command does. With Codex, and with Claude Code when your settings let it run Bash without asking, a command is stopped as it starts and may already have run. With opencode's default permissions the guard sees no commands.
- An agent with a shell runs as you. It can read whatever your user account can read, unless the engine's own sandbox stops it.
- **Copy** in Saved secrets puts the value on the clipboard, where other programs, and an agent with a shell, could read it for up to 30 seconds.
- A saved secret lets the agent do whatever that token allows on that one site, with your approval for the first read in a conversation and for every change. Give it a token with only the rights the task needs.
- An opencode server you started yourself (`opencodeHub.opencode.serverUrl`) is outside all of this: OpenHub can't clean its environment, protect files from it or add the secrets tool to it.
- Models running on this computer (localhost, Ollama, LM Studio, llama.cpp) are not checked, because nothing leaves your machine.

The one network request these features add is to the site of a saved secret, made by the extension, only when an agent calls `openhub_request` and the approval rules allow it.
