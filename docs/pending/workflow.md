# Pending docs: spend tracker, debugger context, test failures, goal mode (branch `feat/workflow`)

For the lead to fold into GUIDE, ARCHITECTURE, README and FEATURES. Screenshots: `test-results/ui/w-*.png` (see the list at the end).

---

## GUIDE: new sections (after "More context: terminal, GitHub and PDF")

### Monthly spend and a budget

`/usage` (or **Usage and cost** in the `/` menu) opens on **Month**: what this month has cost, by provider, and when it resets. **Session** and **All time** show what the panel showed before.

- **Billed to your API keys** is the big number: Direct BYOK, Claude Code or Codex signed in with an API key, and opencode providers connected with a key (or OpenCode Zen credits). With a budget set, a bar shows how much of it is used, with marks where it warns (70% and 85% unless you change them), and **At this pace: about $62 by 31 Dec** projects the month from its days so far.
- **API keys · billed** lists each provider with the engine it went through and its share.
- **Subscriptions · not billed per use** lists what your plans covered: your Claude account (Claude Code), your ChatGPT account (Codex), GitHub Copilot through opencode and other sign-ins, as what the same tokens would have cost at list prices ("≈ $88 value"). Copilot / VS Code models show the number of requests. VS Code does not let extensions read your Copilot plan's monthly allowance, so there is no "of 300".
- **Set budget…**: the monthly amount in dollars, the percentages to warn at, whether subscription value counts too (off by default: that money is already paid), and whether to ask before each send once the budget is used up. Per-provider limits are set in `opencodeHub.budget.perProvider` ("edit" opens it).
- **Export CSV**: every month kept (this one and the twelve before it), one row per month, engine, provider, model and billing kind, with tokens and dollars.

When a reply takes the month past a warning level, a card appears under it: "86% of this month's $50 budget used ($43.10). At this pace you pass it around 24 Dec." with **Open usage**, **Change budget** and **Dismiss**. Each level warns once a month; while the chat is hidden, a VS Code notification says the same. Past 100% (or a provider's own limit) the chat asks "You're over this month's $50 budget. Send anyway?" before each message, unless you turned that off. With no budget set, nothing warns or asks: the totals are still there.

All of this is an estimate from token counts and list prices (see *Where the dollars come from*); your provider's bill is the final word. It is kept on this computer only.

### The debugger as context

While a debug session is paused (a breakpoint, an exception, or Pause), `+` offers **Debug session · Paused at refund.ts:42**. It adds one chip, "Paused · refund.ts:42 · TypeError · 6 variables", that carries:

- where it stopped and why (breakpoint, exception, step), and the thread;
- the call stack, top 8 frames (the frame you picked in the Call Stack view counts as the top);
- the local variables of that frame, objects opened one level, long values cut at 200 characters, at most about 60 in all (globals are left out);
- the exception, when it stopped on one;
- the 20 or so source lines around the paused line, with the line marked.

It is plain text, so every engine reads it. When nothing is paused the item is greyed out and says "Start debugging and pause first". Variables can hold private data from your program: check the chip before you send.

### Failing tests

Two ways in:

- **Testing view**: right-click a test (or several) and choose **Fix with OpenHub**. VS Code does not let extensions read the Testing view's failure messages, so OpenHub adds what it can: the test's name, its suites, file and line, and the output of the last failing test run in a terminal from the last 30 minutes, when there is one. The chip reads "Test: applies VAT · refund.test.ts:31".
- **Terminal**: when a test command (vitest, jest, mocha, pytest, go test, cargo test, dotnet test, npm/pnpm/yarn/bun test, gradle test, mvn test) fails in VS Code's terminal and the chat is open, a card says "2 tests failed in the terminal run" (the count comes from the runner's summary; "Tests failed" when it cannot be read) with **Fix with OpenHub** and **Dismiss**. `+` → **Failed tests** adds the same run later. It needs the terminal's shell integration, like **Terminal output**.

Either way the message box gets "Fix these failing tests, then rerun them." and is not sent until you press Enter. Copilot / VS Code models and Direct BYOK cannot run commands, so for them it says "…then tell me what to rerun." and the card says you rerun the tests yourself. `opencodeHub.tests.offerFix` turns the terminal card off.

### Goal mode

Type `/goal` and what should be done ("/goal Make the refund tests pass"), or pick **Goal…** in the `/` menu. A popup asks for the command that passes when the goal is reached (`npm test` when package.json has a test script) and the limits: 5 rounds or $2 unless you change them. **Start** (or Enter) sends your text as round 1.

After each reply OpenHub runs the command itself, in the session's folder (its worktree for a worktree session), with the shell VS Code's terminal uses. The first time in a session it asks before running it, like a `!` command would be run by you. If the command passes, the goal is reached: "Goal reached in 3 rounds · 4m 12s · $0.38". If it fails, OpenHub sends the next round through the chat like any message: "Round 2: `npm test` still fails (exit code 1). Output: … Fix it, then stop." with the last 80 lines of output.

The card under the reply shows each round (✗ 7 failing, ✗ 2 failing, ⟳ fixing…), the time and the cost, with **Stop goal** and **Steer…**; the message box shows "Goal: until npm test passes · max 5 rounds · $2 ×" while it runs. The goal ends when the check passes, after the last round, once the cost since the goal started reaches the limit, when you stop it (Stop goal, `×` on the chip, or stopping the reply), when a reply fails, or when you open another session. A message you send while it runs steers it: it becomes the next round, and the check runs after its reply as usual.

Engines: opencode, Claude Code and Codex. Copilot / VS Code models and Direct BYOK cannot edit files or run commands, so `/goal` is greyed out there with the reason. Cost comes from the usage ledger for the session; an engine whose replies carry no cost has only the round limit, and the card says so. Goals live in the window's memory: a reload ends them.

---

## GUIDE: Settings table additions

| Setting | Default | Purpose |
|---|---|---|
| `opencodeHub.budget.monthly` | `0` | Monthly budget in USD for what is billed to API keys; `0` = no budget, no warnings |
| `opencodeHub.budget.warnAt` | `[70, 85]` | Percentages that show a warning card once a month (100% always warns) |
| `opencodeHub.budget.countSubscriptions` | `false` | Count subscription value (list prices) toward the budget too |
| `opencodeHub.budget.askAtLimit` | `true` | Over the budget or a provider's limit, ask before each send |
| `opencodeHub.budget.perProvider` | `{}` | Optional monthly limits by provider id, e.g. `{ "anthropic": 30 }` |
| `opencodeHub.tests.offerFix` | `true` | Card in the chat after a failing test run in the terminal |
| `opencodeHub.goal.check` | `""` | Check command `/goal` offers; empty: `npm test` when package.json has a test script |

## Commands

- `opencodeHub.fixTest` "OpenHub: Fix with OpenHub", in the Testing view's item context menu (`testing/item/context`, trusted workspaces only); hidden from the command palette (it needs a test).
- `/goal <what should be done>`: built-in slash command. Typed and sent as a message (from Send later, say) it starts with the default check and limits; in the message box it opens the popup.

## Engine support (matches `Engines.dc.html`)

| Feature | opencode | Claude Code | Codex | Copilot / VS Code | Direct BYOK |
|---|---|---|---|---|---|
| Spend tracker | Yes: cost opencode reports; provider billed or subscription by its sign-in | Yes: subscription shown as value, billed with an API key | Yes: estimated from list prices; subscription or API key | Yes: requests and cost (credits) | Yes: API cost |
| Debugger context | Yes | Yes | Yes | Yes | Yes |
| Test failures | Yes, agent reruns | Yes, agent reruns | Yes, agent reruns | Partly: gets the failure; you rerun | Partly: gets the failure; you rerun |
| Goal mode | Yes | Yes | Yes | No: cannot edit files or run commands | No: cannot edit files or run commands |

## README

- *New lately* row: "Monthly spend and budget, debugger and failing tests as context, `/goal` to work until a check passes."
- Feature list: the four features above in a line each.

## ARCHITECTURE: new section "Spend, debugger, tests and goals"

`Workflow` (`src/ui/workflow.ts`, owned by the controller as `controller.workflow`) holds four features that share one `ViewState` field (`workflow`, `WorkflowState` in `src/shared/workflow.ts`) and one webview message (`{ type: 'workflow', action }`). Everything it sends to a model goes through the controller's normal send path (`trySend`) or becomes an attachment of the user's next message, so it passes the same checks as typed text.

- **Months in the ledger.** `UsageLedger` keeps `months`: `yyyy-mm` → `` `${billing}|${modelKey}` `` → usage tuple plus reply count, and each reply's record in a session now ends with its month and billing kind, so a reply recorded again (history reload, a growing stream) is taken off where it was counted. `billingOf(engine, providerId)` decides the kind (`billingKind` in `src/shared/spend.ts`); the controller's `Workflow` replaces it with one that remembers each provider's `ProviderInfo.signIn` and the CLI engines' `AuthStatus.billing`, so a reply of a session in the background is billed right too. A ledger saved before months existed is migrated on load (`migrateMonths`): replies had no date, so each session's replies count toward the month the session was last used; sessions already pruned cannot be placed. 13 months are kept. `monthSpend` (pure) adds a month up by provider, against `BudgetSettings`, with the pace projection; `newWarnings`/`warnedLevels` decide what to tell, once per level per month (saved under `budget.warned` in the folder's state); `overBudget` is the question `Workflow.budgetGate` asks in `trySend` before a message goes out. The warning waits for the reply in progress to end (`turnEnded`); with the chat hidden, `ControllerHost.budgetAlert` shows a VS Code notification with "Open usage". `spendCsv` writes the export, saved through `ControllerHost.saveText` (which now offers a CSV filter).
- **Debugger.** `src/extension.ts` follows `debug.onDidChangeActiveStackItem` and a debug adapter tracker (the `stopped` event's `reason`) and tells `Workflow.setDebug` where it is paused, for the + menu. `ControllerHost.debugSnapshot` reads the active stack item through `session.customRequest` with `collectDebugSnapshot` (`src/core/debugContext.ts`, no `vscode`: `stackTrace`, `scopes`, `variables`, `exceptionInfo`, and the source file), and `debugContext` writes the chip's text and label. Unit-tested with a fake adapter.
- **Tests.** `src/shared/testRuns.ts`: `testRunner` tells a test command from its command line, `failedCount`/`failedFile` read the runners' summaries, `testRunContext`/`testItemsContext` write the chips. `onDidEndTerminalShellExecution` hands each finished terminal command to `Workflow.terminalRunEnded`; a failing test run is kept as the + menu's "Failed tests" and shows a card when the chat is visible. `opencodeHub.fixTest` reads the `TestItem`s (label, parents, uri, range).
- **Goals.** `GoalRun` (`src/shared/goal.ts`) per session, in memory. `startGoal` asks once per session before the check runs (`ControllerHost.confirm`), then sends the text through `trySend`. `ChatController.handOver` calls `noteSend` after every message, so a message the user sends while a goal runs becomes the next round. The `session.status` idle that ends a turn of the open session calls `turnEnded`: a stopped or failed reply ends the goal; otherwise `runCheck` runs the command with `runShell` (the `!` runner, log in `.openhub/shell/`) in `folderOf` (the worktree, or the project folder), then `afterCheck` decides: reached, a limit (rounds, or cost from `ledger.sessionCost` since the goal started; no cost data means rounds only), or the next round (`roundMessage`). Opening another session ends a running goal (`viewChanged`, from `set`).

## CLAUDE.md

No rule changed.

## Screenshots (test-results/ui)

- `w-1-usage-month.png` — board 1 (Spend)
- `w-1-usage-alltime.png` — the All time tab (what the panel showed before)
- `w-1b-budget-warning.png` — board 1b (SpendWarn): warning card and Set budget popup
- `w-5-debug-menu.png`, `w-5-debug-chip.png` — board 5 (Debugger)
- `w-6-tests-card.png`, `w-6-tests-chip.png`, `w-6-tests-card-copilot.png` — board 6 (Tests)
- `w-4-goal-running.png`, `w-4-goal-reached.png` — board 4 (Goal)
- `w-4b-goal-setup.png`, `w-4b-goal-copilot.png` — board 4b (GoalSetup left and right)
