# Maintaining OpenHub

For the person who owns the repository: publishing to the stores, keeping the pictures in the docs current, seeing how many people use the extension, the twice-weekly digest of other chat extensions' changelogs, and the Claude agent that works on issues.

## Releasing a version

Releases are automatic. There is nothing to tag or draft.

1. A change that users will see raises `version` (`npm version patch --no-git-tag-version`, or `minor` for a feature) and puts its notes under a `## vX.Y.Z - YYYY-MM-DD` heading at the top of `CHANGELOG.md`, dated the day it ships. Claude does this as part of the change, in a session and in the pull requests of the issue agent.
2. The change reaches `main` (a push, or a merged pull request) and CI runs.
3. When CI is green and that version has no release yet, the **Release** workflow creates the tag `vX.Y.Z` on that commit, builds `openhub-X.Y.Z.vsix`, creates the GitHub release with the changelog section as its notes, attaches the file, its checksum and a copy named `openhub.vsix` (the name the README's Download button fetches from `releases/latest/download/`), and publishes to the stores that are set up (below).

A push that does not change the version releases nothing. To see what happened, open **Actions → Release**; each run says in its summary whether it released, and why not when it did not.

| If | Then |
|---|---|
| CI is red | Nothing is released. Fix `main`; the next green run releases |
| You want to hold a version back | Leave `version` as it is until you are ready; several changes can share one version |
| A release run failed half-way | **Actions → Release → Run workflow** on `main` builds and attaches whatever is missing |
| You created a tag or a release by hand | It still works as long as the tag is `v` plus the `version` on that commit; otherwise the run fails and says which of the two to change |

### OpenHub Voice, the dictation add-on

`voice/` is a second extension with its own version (`voice/package.json`) and changelog (`voice/CHANGELOG.md`, same `## vX.Y.Z - YYYY-MM-DD` headings). It releases the same way, through its own workflow **Release OpenHub Voice** (`release-voice.yml`): when CI is green on `main` and that version has no release yet, it builds six VSIXs (`win32-x64`, `win32-arm64`, `darwin-x64`, `darwin-arm64`, `linux-x64`, `linux-arm64`, each with only its own native libraries) on one Linux runner, creates the GitHub release `voice-vX.Y.Z` (not marked *latest*, so the README's Download button keeps fetching OpenHub) and publishes them to the stores with the same secrets as OpenHub. Raising OpenHub's version does not release the add-on, and the other way round. OpenHub's own Release workflow ignores `voice-v*` tags.

**Status:** listed as [rohit-chandra.openhub-voice](https://marketplace.visualstudio.com/items?itemName=rohit-chandra.openhub-voice) since v0.1.0 (19 December 2026), published by **Release OpenHub Voice** with Trusted Publishing. A policy names one workflow file, so the publisher page has a second policy, *Voice release workflow*, with **Workflow** `release-voice.yml` (the other fields as for `release.yml`, below). The first run failed before that policy existed; the release was sent again with **Run workflow → Publish again**, which publishes an existing release without rebuilding it.

Still to do: try the microphone once on Windows, macOS and from a WSL window. The same goes for v0.1.2's speech gate and options file (`onnxruntime.conf`): tested end to end with the real models on Linux with a WAV in place of the microphone, not yet with a real one; `node voice/scripts/bench.mjs` shows what a second of dictation costs on a machine. Dictation from a real microphone was never run before the first release (see `voice/README.md`).

### Prices that update themselves

Cost estimates use the list prices in `src/core/prices.json`. The **Model prices** workflow regenerates that file every Monday from [models.dev](https://github.com/anomalyco/models.dev), the open model catalogue opencode uses, read from a fresh clone of its repository. When a price changed or a model was added it commits the file to `main` as a patch version with a changelog line and starts CI; the release follows as above. A week without changes does nothing. To pause it, disable the workflow under **Actions → Model prices**; to run it now, **Run workflow** there. By hand: `git clone --depth 1 https://github.com/anomalyco/models.dev ../models.dev`, then `npm run prices -- ../models.dev`. Tests must not name a model from that table (use `listedModels`): the refresh drops retired models, and its own check would then fail and stop it.

Because that workflow commits to `main`, pull before you push after a Monday (`git pull --rebase`).

### Skills catalog

Agent setup installs skills and MCP servers from `src/core/harnessCatalog.json`, which ships with each release. Every copied skill is pinned to a commit and a checksum of its files, so users get exactly what a maintainer read.

**Weekly pins.** The **Skills catalog** workflow (`.github/workflows/catalog.yml`, Tuesdays) runs `npm run catalog:pin`, which checks every pinned folder at its repository's newest commit (`scripts/catalog-pin.mjs`: one shallow, sparse clone at a time; nothing from the repositories is run). A folder whose files changed gets the new commit, date, checksum, sizes and the number of lines the checks before install flag, and the workflow opens a pull request listing each change with a compare link and those lines. It never merges. Before merging, for each changed skill:

1. Read the diff on GitHub (the compare link). SKILL.md and every script: anything that runs commands, reaches the network, posts or pushes, or reads files outside the project needs a note in the entry (`note`, and `flags`: `scripts`, `outward`, `subAgents`, `manual`, `heavy`).
2. Check the licence has not changed (the licence file in the folder or the repository root).
3. Read the flagged lines in the pull request. They are usually examples in reference files; they are pinned as reviewed (`source.findings`), and an install that finds more holds the skill back.
4. Merge. Users see **Update · reviewed** in *Manage* once a release ships the new pin.

To re-pin by hand: `npm run catalog:pin -- --only id,id`.

**Requests.** "Request a skill or MCP server" in the app opens the **Skill or MCP server for the catalog** issue form (`.github/ISSUE_TEMPLATE/catalog-request.yml`, label `catalog-request`). To add one:

1. Licence: an open-source licence that allows redistribution (MIT, Apache-2.0, BSD, CC-BY, CC-BY-SA with attribution kept). "Use only with our service" licences (Databricks) are not mirrored: add them with `install: 'databricks-cli'` or a similar hand-over to the vendor's installer. No licence, non-commercial or "internal use only": decline.
2. Read SKILL.md and every script, and run it once in a throw-away folder. Note what it needs (`needs`), what it sends where, and what it does outside the project.
3. Add the entry to `harnessCatalog.json` (id, kind, name, publisher, publisherType, category, a description of at most 90 characters, licence, `source.repo` and `source.path`; leave out test fixtures with `source.exclude`; for MCP: the server name, transport, URL or command in its safest mode, `inputs`, `envVars`, `signIn`), then `npm run catalog:pin -- --only <id>` to pin it.
4. `npx vitest run test/unit/agentSetup.test.ts` checks the schema. Open a pull request that links the request.

## Pictures in the docs

The README is also the Marketplace page, so its pictures are what people see before they install. After a change to the chat's look, run `npm run build && npm run test:ui` and compare the screenshots in `test-results/ui/` with the pictures below. Replace a picture under its old name, so links keep working, and correct its alt text.

| Picture | Where it comes from |
|---|---|
| `docs/images/readme/*.png` (the tour, and `editor-tab`, `agent-map-wide` in the guide) | UI test screenshots framed as cards by `node scripts/frame-pictures.mjs` (after `npm run build && npm run test:ui`): scaled to 720 px wide (1600 for `editor-tab` and `agent-map-wide`), 24 px corners, a soft shadow, 40 px of transparent margin. `docs/images/readme/sources.json` names each picture's screenshot and the bands of it to keep, in CSS pixels. The screenshots come from a 400 × 760 window; a tour card shows 400 × 560, so a chat view keeps the header (0–38) and the bottom 522 px, which is what a shorter window shows when the chat is scrolled down, and a panel keeps its top 480 px and the message box. `node scripts/frame-pictures.mjs steps welcome` redoes only those. Look at every card after a change: a band can cut a row in half |
| `readme/hero.png` | A drawn banner (2400 × 1240) with two screenshots pasted in: `20-wide-editor-tab` scaled to 1200 × 800 at (1140, 150), and the agent map (`34-agent-map-nested-dark`, its top 570 px and bottom 80 px) scaled to 400 × 650 at (990, 530), both with 12 px corners and the small one's shadow over the big one. Paste new screenshots into the same boxes; the banner itself has no source file |
| `readme/install.png`, `guide.png` | Drawn banners |
| `docs/images/features/*.png` (the [feature gallery](FEATURES.md)) | UI test screenshots taken with a 0.55 s wait before each shot (so no panel is caught mid-fade), cropped to the part that shows the feature and framed like the tour's cards (720 px wide, 1600 for an editor tab such as `compare-side-by-side` and `plan-document`, 24 px corners, shadow, 40 px margin, 256 colours). `docs/images/features/sources.json` says which screenshot each picture comes from and which slice of its height (`from`, `to`) is kept. `node scripts/frame-pictures.mjs --features name …` frames them (a picture keeps its current width; `--out=dir` writes elsewhere to compare), then reduce each to 256 colours (for example Pillow's `quantize(256)`). Some screenshots from a plain `npm run test:ui` catch a panel mid-fade (`07-mcp-panel-dark`, `49-bookmarks-panel`, `23-usage-per-reply-dark`): keep the old picture for those unless the screenshot is clean. A new feature gets a cell in `FEATURES.md` with a picture |
| The v0.28 cells of the feature gallery | The UI suites in `test/ui/suites/`: `secrets.mjs` (`s-*`), `guard.mjs` (`g-*`), `workflow.mjs` (`w-*`) and `sessions.mjs` (`r-*`), framed the same way; `sources.json` names the screenshot and slice of each. `popups.mjs` (`p-*`) checks popups in a short panel and feeds no picture |
| The v0.29 cells of the feature gallery (`status-states`, `waiting-strip`, `waiting-details`, `waiting-history`) | `test/ui/suites/waiting.mjs` (`w-0*`: `w-02-running-command-dark`, `w-03-waiting-strip-dark`, `w-04-details-dark`, `w-06-history-waiting-dark`), framed the same way; `sources.json` has the slices |
| `changes-card`, `changes-undo-all` in the feature gallery (since v0.30) | `test/ui/suites/changes.mjs` (`c-*`: `c-03-partly-kept-dark`, `c-05-undo-confirm-dark`), framed the same way; `sources.json` has the slices. `85-changes-card` and `86-changes-undo-all` from `run.mjs` no longer feed a picture |
| The v0.31 cells of the feature gallery (`dictation-recording`, `dictation-addon`, `dictation-model`, `dictation-settings`) | `test/ui/suites/dictation.mjs` (`d-*`: `d-06-recording-loud`, `d-02-offer-card-400`, `d-03-model-card`, `d-09-settings-local`), framed the same way; `sources.json` has the slices. The suite also takes the states the gallery does not show (downloading, stopped by itself, microphone denied, your own key, narrow, light theme, reduce motion) |
| `ai-coauthor-sheet`, `ai-coauthor-pr-card` in the feature gallery | `test/ui/suites/gitAttribution.mjs` (`ga-*`: `ga-02-sheet-400-dark`, `ga-04-chat-card-400-dark`; every board also at 300 px and in the light theme), framed the same way; `sources.json` has the slices |
| `agent-setup`, `agent-setup-result`, `agent-setup-manage` in the feature gallery | `test/ui/suites/agentSetup.mjs` (`as-*`: `as-b-setup-400-dark`, `as-g-result`, `as-h-manage`), framed the same way; `sources.json` has the slices. The suite also takes the welcome line, the `/` menu row, details, progress, the request form and 300 px light and dark |
| `readme/agent-smith.png` | Crops of `70-roamer-standing`, `75-roamer-strolling`, `71-roamer-carried` and `72-roamer-falling` |
| `commands.png`, `excited.png`, `sad.png` in `docs/images/` | UI test screenshots as they are (`04-slash-popup-dark`, `03b-excited-dark`, `03c-sad-dark`) |
| `moods.png` | `18-moods-buddy` from the UI tests, which is `test/ui/gallery.html`. Take it again until no mood is caught mid-move |
| `chat-right.png` | A real VS Code window (`npm run test:integration` or by hand). It still shows a version from before the rename to OpenHub, and the guide's caption says so |
| `architecture.png`, `message-flow.png` | `npm run diagrams`, from `docs/diagrams/*.html` |

Two more pages help when looking at a change: `test/ui/gallery.html?set=moves` (served by the UI test server, or opened from a local web server at the repository root) shows Agent Smith walking, carried and floating down, `test/ui/moves.html` shows each of his moves at its key moment (`18c-moves-buddy` in the UI tests, which is `docs/images/features/avatar-moves.png`), and `node test/ui/stream-bench.mjs` prints how evenly streamed text appears (`BENCH_AVATAR=on` with him on the message box, `BENCH_AVATAR=moves` with him playing his moves all through the stream). Its numbers come from software rendering, so compare two builds on the same machine. For v0.21.0 the text of a stream that arrives a paragraph at a time ran about 0.25 seconds behind what had arrived (0.3 to 0.4 seconds before).

## Visual Studio Marketplace

This is what makes the extension show up when someone searches in the Extensions view of VS Code. It is set up once.

**Status:** done. OpenHub is listed as [rohit-chandra.openhub](https://marketplace.visualstudio.com/items?itemName=rohit-chandra.openhub) since v0.20.2 (13 December 2026), published by the Release workflow with Trusted Publishing. The steps below are kept for reference.

### 1. Create the publisher

1. Open <https://marketplace.visualstudio.com/manage> and sign in with a Microsoft account.
2. Choose **Create publisher**.
3. **ID:** `rohit-chandra`. It must be exactly the `publisher` in `package.json`, and it cannot be changed later. If that ID is taken, pick another and change `publisher` in `package.json` to match (the extension's id, `publisher.openhub`, changes with it).
4. **Name:** what people see in the Marketplace, for example your name. Create.

### 2. Let the release workflow publish (Trusted Publishing)

Trusted Publishing lets GitHub Actions prove to the Marketplace which repository and workflow a run comes from, so no token is stored anywhere. It replaces Azure DevOps personal access tokens, which stop working for this on 1 December 2026.

1. On the publisher page, open **Trusted Publishing** and expand **Create**.
2. Fill in:

   | Field | Value |
   |---|---|
   | Policy name | `Release workflow` |
   | Repository owner | `rohit-chandra` |
   | Repository | `openhub` |
   | Workflow | `release.yml` |
   | Environment | leave empty |

3. In the GitHub repository: **Settings → Secrets and variables → Actions → Variables → New repository variable**, name `MARKETPLACE_TRUSTED_PUBLISHING`, value `true`.

From the next release on, the `publish` job runs `vsce publish --oidc`.

### 3. The first version

Let a version be released (above). If the Marketplace refuses the first upload from the workflow because the extension does not exist yet, upload it once by hand: on the publisher page choose **New extension → Visual Studio Code** and drop in the `.vsix` from the GitHub release. Later versions go through the workflow.

A new listing is usually searchable within a few minutes; the Marketplace scans every upload first.

To publish a release that already exists to a store you set up afterwards: **Actions → Release → Run workflow**, and tick **Publish again**. Versions that are already in a store are skipped.

## Open VSX (Cursor, VSCodium, Devin Desktop, Antigravity IDE, Gitpod)

Editors that are not Microsoft's own search Open VSX instead of the Marketplace.

**Status:** not set up yet. The `OVSX_PAT` secret is empty, so the Release workflow skips Open VSX; until it is added, Cursor, VSCodium, Devin Desktop (formerly Windsurf) and Antigravity IDE users install the `.vsix`.

1. Sign in at <https://open-vsx.org> with GitHub, and sign the publisher agreement (it asks for an Eclipse account).
2. Create an access token under **Settings → Access Tokens**.
3. Create the namespace once: `npx ovsx create-namespace rohit-chandra -p <token>`.
4. Add the token to the GitHub repository as the secret `OVSX_PAT`.

## How many people use it

The extension has no telemetry, on purpose, so there is no count of active users and no usage tracking. What exists are the stores' own numbers:

| Where | What it shows |
|---|---|
| Marketplace publisher page → the extension → **Reports** | Installs and downloads per day, page views, the conversion from views to installs, uninstalls, ratings and reviews. Export to Excel from there |
| The extension's Marketplace page | The total install count, public |
| <https://open-vsx.org/extension/rohit-chandra/openhub> | Downloads on Open VSX |
| GitHub → **Insights → Traffic** | Visitors and clones of the repository over the last 14 days |
| `npm run stats` | Marketplace installs, Open VSX downloads, `.vsix` downloads per GitHub release and stars, in one place |

Installs count machines that installed it, not people who use it every day. The other signals are the issues people open from `/feedback` and the ratings they leave.

If you ever want real usage numbers, the honest way is opt-in telemetry that respects VS Code's `telemetry.telemetryLevel` setting, said plainly in the README. It would end the "no telemetry" promise, so it is not built.

## Watching the other chat extensions

The **Upstream changelogs** workflow (`.github/workflows/upstream-changelogs.yml`) runs every Monday and Thursday. It collects what changed in nine chat extensions and AI editors since its last run, so features worth bringing to OpenHub and OpenHub Voice don't slip by. When there is news it opens one issue, labelled `upstream-changelog`, with the new features as a checklist. A run without news opens nothing. It commits nothing and releases nothing.

| Extension | Where its changes come from |
|---|---|
| Claude Code (`anthropic.claude-code`) | [`CHANGELOG.md`](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md) in anthropics/claude-code, which the CLI and the VS Code extension share. Items about the IDE extension come first; other features and the fixes are folded away |
| Codex (`openai.chatgpt`) | The [releases of openai/codex](https://github.com/openai/codex/releases), their *New Features* section only. The extension runs this CLI and publishes no changelog of its own; the [Codex changelog](https://developers.openai.com/codex/changelog) page is linked for the app and the extension |
| GitHub Copilot Chat (`GitHub.copilot-chat`) | The Stable [VS Code release notes](https://code.visualstudio.com/updates) in microsoft/vscode-docs, the AI-related sections (agents, chat, MCP, models…) as a list of linked headings. Copilot Chat ships inside VS Code now, and its own `CHANGELOG.md` stopped in March 2026 |
| OpenCode | [`CHANGELOG.md`](https://github.com/anomalyco/opencode/blob/dev/CHANGELOG.md) in anomalyco/opencode (OpenCode 2). Highlights and *Core* improvements are listed, since Core is the server API the opencode engine talks to; Desktop, TUI and Web items are counted |
| Cline (`saoudrizwan.claude-dev`) | [`CHANGELOG.md`](https://github.com/cline/cline/blob/main/CHANGELOG.md) in cline/cline (Keep a Changelog: *Added* and *Changed* listed, *Fixed* counted) |
| Kilo Code (`kilocode.Kilo-Code`) | [`packages/kilo-vscode/CHANGELOG.md`](https://github.com/Kilo-Org/kilocode/blob/main/packages/kilo-vscode/CHANGELOG.md) in Kilo-Org/kilocode (changesets; patch items that read like a fix are counted as fixes, dependency bumps are dropped) |
| Antigravity | The app's [changelog](https://antigravity.google/docs/changelog) (read as `changelog.md`, versioned releases only), and [`CHANGELOG.md`](https://github.com/google-antigravity/antigravity-cli/blob/main/CHANGELOG.md) in google-antigravity/antigravity-cli |
| Cursor | The [changelog's RSS feed](https://cursor.com/changelog/rss.xml). Posts have no version numbers, so each is known by its date, and its headings are the items |
| Devin Desktop (formerly Windsurf) | [docs.devin.ai/desktop/changelog](https://docs.devin.ai/desktop/changelog) (read as `changelog.md`). Windsurf became Devin Desktop on 2 June 2026, and windsurf.com/changelog redirects there |

The three Claude Code, Codex and Copilot Chat sections come first. The others follow under *Other chat tools*, each folded into its own section. For the editors (Antigravity app, Cursor, Devin Desktop), items about chat and agents are listed and the rest is folded under "not about chat". Long items are cut at about 300 characters, and every list is cut shorter if the issue would pass GitHub's size limit. The issue also shows each VS Code extension's current Marketplace version next to the one at the last check.

All sources were picked for being in active development (December 2026). Roo Code (archived May 2026) and Continue (no longer maintained) are left out on purpose. To add or drop a source, edit `OTHER_SOURCES` in `scripts/upstream-changelogs.mjs` and the table above; each source needs a parser with a unit test in `test/unit/upstreamOtherSources.test.ts`, and the web-only ones a saved sample in `test/fixtures/upstream/`.

Right after opening the issue, the workflow's **review** job has Claude review it with the feature-scout skill (`.claude/skills/feature-scout/SKILL.md`). The skill's rule is that every review starts from the code as it is today: Claude first reads the current `main` (rules, recent changelog, `docs/FEATURES.md`, OpenHub Voice's README and changelog, commands, settings and open pull requests), and only then judges the digest. It posts one comment that names the commit it reviewed, then up to seven top picks ranked across all sources, each with which app it is for (OpenHub, OpenHub Voice or both), the engines it applies to, which tools already ship it, effort (S/M/L) and whether it needs UI mocks first. Then come the other good fits, items that only need an engine mapping change, and what OpenHub already has or should skip. The same idea from several tools is merged into one pick and ranks higher. Claude changes no files and ticks no boxes. That job can only read the repository and comment on that issue, and it is skipped when `CLAUDE_CODE_OAUTH_TOKEN` is not set (see *The Claude agent* below). It runs here, not from an "issue opened" trigger in `claude.yml`, because an issue opened with a workflow's own token starts no other workflow.

How to use it: read Claude's comment, tick the items OpenHub should get, then open a feature request for each one or ask Claude to start on one. To get the review again (for example after changing the skill), comment `@claude use the feature-scout skill` on the issue. To change how items are judged, edit the skill file. Close the issue when you're done with it.

Each issue ends with a hidden `<!-- upstream-state: … -->` comment that records the newest version seen from each source. The next run reads it from the newest `upstream-changelog` issue, open or closed, and starts from there. The first run, with no such issue, covers the last five Claude Code versions, two Codex releases and one VS Code release; a source added later starts the same way, with its last few releases (see `FIRST_RUN` in the script). To start again from scratch, remove the label from the old issues. If a source can't be read, the issue says which one, and the next run picks that source up from where it was.

To run it now: **Actions → Upstream changelogs → Run workflow**. To pause it, disable the workflow there. Locally: `git clone --depth 1 --filter=blob:none --sparse https://github.com/microsoft/vscode-docs ../vscode-docs && git -C ../vscode-docs sparse-checkout set release-notes`, then `node scripts/upstream-changelogs.mjs --vscode-docs ../vscode-docs --out out`, and read `out/body.md`.

## The Claude agent

`.github/workflows/claude.yml` runs Claude Code in GitHub Actions on this repository.

| What you do | What happens |
|---|---|
| Add the label `claude-fix` to an issue | Claude reads the issue, reproduces the problem with a test where it can, fixes it on a branch named `claude/issue-<number>-…`, runs lint, type checks and unit tests, and comments with what it found. A pull request is opened that says `Fixes #<number>` |
| Open a bug report yourself (owner or collaborator) | The same, straight away, without the label |
| Write `@claude …` in a comment on an issue or pull request | Claude answers or makes the change you asked for |

Nothing is merged automatically. You review the pull request, CI runs on it, and you merge.

### Why issues from other people wait for the label

An issue is text from the internet, and the agent can push branches to this repository and uses your Claude subscription. If every new issue started the agent, anyone could try to steer it with a crafted issue, or simply use up your plan. So the action only starts for people with write access, and an issue from anyone else waits until you have read it and added the label. `triage.yml` posts a short welcome on those issues so the reporter knows what to expect. Please do not add `allowed_non_write_users` to the workflow.

Only your comments are passed to the agent as context (`include_comments_by_actor`), not comments from other people.

### Set-up, once

1. Install the Claude GitHub App on this repository: <https://github.com/apps/claude>.
2. On your computer, run `claude setup-token` and sign in. It prints a long-lived token for your Claude subscription.
3. Add it to the repository: **Settings → Secrets and variables → Actions → New repository secret**, name `CLAUDE_CODE_OAUTH_TOKEN`.
4. **Settings → Actions → General → Workflow permissions**: tick **Allow GitHub Actions to create and approve pull requests**, so the workflow can open the pull request for Claude's branch. Without it, Claude's comment on the issue still has a link that opens the pull request with one click.

Running `/install-github-app` inside Claude Code in a clone of the repository does steps 1 to 3 for you. To use an API key instead of a subscription, add the secret `ANTHROPIC_API_KEY` and change `claude_code_oauth_token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}` to `anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}` in both jobs.

Until the secret exists the workflow changes nothing; it says so in its log and in one comment on the issue.

`CLAUDE.md` in the repository root is what the agent reads first: the commands, the layout and the rules that are easy to break. Keep it short and current.

### Private vulnerability reports

`SECURITY.md` sends security reports to GitHub's private reporting form. Turn it on under **Settings → Code security → Private vulnerability reporting**.

## Known gaps in the tests

- On CI the end-to-end tests run a failed test once more on Windows and macOS before failing the job (`retry` in `vitest.e2e.config.mts`), because those runners are slow and uneven and the tests time real CLIs. Linux and local runs get no second try. A test that needed one is still listed in the job's log: if the same test keeps needing it, look for the race instead of raising the retry.
- `test/e2e/planForms.test.ts`, "shows a plan from plan mode, sends comments back, and approves the edited version", is skipped on Windows: in CI a permission request that Claude Code raised during plan mode never resolved, even with the test approving every request of the session. The same flow passes on Linux and macOS, and the controller-level plan test passes on Windows. To look into it, log each `permission.asked` request's title and detail in that test and run it on a Windows runner.
- **v0.28.0, not run in a real VS Code**: the debugger chip (`debugSnapshot` is unit-tested with a fake debug adapter), **Fix with OpenHub** in the Testing view's menu and the terminal test card (shell integration events), the card after a VS Code reload (the controller is tested with a fresh controller standing in for the reload), and where file links open (`ViewColumn` placement). Check these by hand in an Extension Development Host before relying on them.
- **The Copilot / VS Code models path is not run end to end** for the v0.28.0 features: the secret check and `openhub_request` (the same code as Direct BYOK, which is tested), protected files and the command guard on its MCP tools, and its request count in the spend tracker. Copilot needs a real VS Code with a signed-in Copilot.
- **Windows and macOS were not run locally** for v0.28.0: the vault bridge's named pipe on Windows, the shell used by goal checks, and the command guard's PowerShell and `cmd` patterns are covered by unit tests and CI only.
- `test/e2e/guard.test.ts`, "runs commands without GITHUB_TOKEN, and keeps the key its config names": on the Windows runners Codex's read-only sandbox runs no command at all (the tool ends with "exit code ?"), so there the test checks only OpenHub's own report of removed and kept variables, not the command's output.
- **v0.31.0 dictation is tested against a pretend add-on** (`test/helpers/fakeVoice.ts` for the controller, host messages in `test/ui/suites/dictation.mjs` for the webview). v0.31.1 adds one test inside a real VS Code (`test/integration`, with the stand-in add-on `test/fixtures/lazy-voice`, which starts only when its command runs): OpenHub finds an add-on that has not started. That gap is how v0.31.0 shipped unable to see an installed add-on. Not run: the real OpenHub Voice add-on and a real microphone, the commands crossing to the UI side in a WSL or SSH window, `workbench.extensions.installExtension` and `extensions.onDidChange` without a reload, VS Code's `Ctrl+Shift+Space` keybinding (the webview's own key handling is tested), and the microphone settings links on Windows and macOS. Check these by hand with the add-on before relying on them. OpenHub Voice (v0.1.1) is built in `voice/` and released as a separate Marketplace item; its real microphone capture has not been verified on Windows, macOS or WSL either.
- The integration tests (`test/integration`) run opencode with `snapshot: false`. On a fresh workspace opencode installs about 1,000 package files into `.opencode/node_modules` in the background, and a snapshot taken while that runs made `/greet` wait 60–90 s on the Ubuntu runners (it passed 8 of 8 with snapshots off and failed 8 of 8 with them on). opencode's snapshots and rewind are tested by the e2e suites instead.
