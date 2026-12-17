import { describe, expect, it } from 'vitest';
import { approvalMessage, lineLabel, looksLikePlan, planLines, planText, quoteLines, revisionMessage } from '../../src/shared/plan';

const PLAN = '# Plan\n\n1. Add toCents()\n2. Change vatFor()\n3. Migrate the table\n';

describe('plan documents', () => {
  it('splits a plan into lines and quotes the ones a comment is about', () => {
    expect(planLines('a\r\nb\n\n')).toEqual(['a', 'b']);
    expect(quoteLines(PLAN, 4)).toBe('2. Change vatFor()');
    expect(quoteLines(PLAN, 3, 5)).toBe('1. Add toCents()\n2. Change vatFor()\n3. Migrate the table');
    expect(lineLabel({ line: 4 })).toBe('line 4');
    expect(lineLabel({ line: 4, endLine: 6 })).toBe('lines 4-6');
  });

  it('asks the agent to revise, quoting each commented line with its comment, in line order', () => {
    const message = revisionMessage({
      text: PLAN,
      comments: [
        { id: 'b', line: 5, quote: '3. Migrate the table', text: 'No migration in this change.' },
        { id: 'a', line: 4, endLine: 5, quote: '2. Change vatFor()\n3. Migrate the table', text: ' Keep the old names. ' },
      ],
    });
    expect(message).toBe(
      'Please revise the plan. My comments on it:\n\nLines 4-5:\n> 2. Change vatFor()\n> 3. Migrate the table\nKeep the old names.\n\nLine 5:\n> 3. Migrate the table\nNo migration in this change.\n\nShow me the revised plan when it is ready. Do not start building yet.',
    );
  });

  it('carries the user own version of the plan with comments and with the approval', () => {
    const edited = '# Plan\n1. Only this';
    expect(revisionMessage({ text: PLAN, edited, comments: [] })).toContain(`I also edited the plan. Start from my version:\n\n${edited}`);
    expect(approvalMessage({ text: PLAN })).toBe('The plan is approved. Build it now.');
    expect(approvalMessage({ text: PLAN, edited })).toBe(`The plan is approved, with my edits. Build it as written here:\n\n${edited}`);
    expect(planText({ text: PLAN, edited })).toBe(edited);
    expect(planText({ text: PLAN })).toBe(PLAN);
  });

  it('takes an answer of a plan agent for a plan only when it lists steps', () => {
    expect(looksLikePlan(PLAN)).toBe(true);
    expect(looksLikePlan('- read the code\n- change it')).toBe(true);
    expect(looksLikePlan('The middleware lives in src/auth.ts.')).toBe(false);
    expect(looksLikePlan('1. only one step')).toBe(false);
  });
});
