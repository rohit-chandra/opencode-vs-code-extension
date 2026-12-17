/**
 * The view state and webview actions of four workflow features: the monthly spend and budget,
 * the debugger as context, failing tests, and goal mode. They share one `ViewState` field and
 * one message type so they stay in one place. Pure.
 */
import type { GoalRun } from './goal';
import type { BudgetSettings, BudgetWarning, MonthSpend } from './spend';

export interface WorkflowState {
  budget: BudgetSettings;
  /** This month's spend, with the budget; filled when the usage panel or a warning needs it. */
  spend: MonthSpend | undefined;
  /** The budget warning shown under the latest reply, until dismissed. */
  budgetCard: BudgetWarning | undefined;
  /** The debugger is paused here ("refund.ts", 42); undefined when no debug session is paused. */
  debug: { file: string; line: number } | undefined;
  /** The latest failing test run in a terminal, offered in the + menu ("Failed tests"). */
  lastTests: { label: string; at: number } | undefined;
  /** The card after a failing test run in the terminal, until it is used or dismissed. */
  testCard: { id: string; headline: string; runner: string } | undefined;
  /** The goal of the open session: running, or how it ended until dismissed. */
  goal: GoalRun | undefined;
  /** What `/goal` offers as the check command (from package.json), and the default limits. */
  goalDefaults: { check: string; maxRounds: number; maxCost: number };
}

export const NO_WORKFLOW: WorkflowState = {
  budget: { monthly: 0, warnAt: [70, 85], countSubscriptions: false, askAtLimit: true, perProvider: {} },
  spend: undefined,
  budgetCard: undefined,
  debug: undefined,
  lastTests: undefined,
  testCard: undefined,
  goal: undefined,
  goalDefaults: { check: '', maxRounds: 5, maxCost: 2 },
};

export type WorkflowAction =
  /** The Month tab wants this month's numbers. */
  | { kind: 'spendRefresh' }
  | { kind: 'budgetSave'; monthly: number; warnAt: number[]; countSubscriptions: boolean; askAtLimit: boolean }
  /** "edit" next to the per-provider limits: opens the setting. */
  | { kind: 'budgetProviders' }
  | { kind: 'budgetDismiss' }
  | { kind: 'spendExport' }
  /** + menu: the paused debugger, or the latest failing test run, as a chip. */
  | { kind: 'addDebug' }
  | { kind: 'addTests' }
  | { kind: 'testCardFix' }
  | { kind: 'testCardDismiss' }
  /** The goal popup opened: read the project's check command again. */
  | { kind: 'goalPrepare' }
  | { kind: 'goalStart'; text: string; check: string; maxRounds: number; maxCost: number }
  | { kind: 'goalStop' }
  | { kind: 'goalDismiss' };
